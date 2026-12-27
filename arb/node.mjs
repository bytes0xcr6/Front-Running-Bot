// Connection to a chain's node: JSON-RPC over HTTP for questions, and a
// stream of pool events grouped by block (WebSocket, or polling without one).

/** The node addresses in a setting: one, several in a list, or several separated by commas. */
export const endpoints = (setting) => [setting].flat().flatMap((url) => String(url).split(",")).map((url) => url.trim()).filter(Boolean);

// How public nodes say "slow down", or "no more for today" (a free plan's allowance is spent).
const BUSY = /too many|rate limit|limit exceeded|usage limit|quota|capacity|free plan/i;

/**
 * JSON-RPC over HTTP. Given several nodes, it uses the first and moves on to
 * the next one when a node is unreachable or says it is being asked too much
 * (free public nodes do, sooner or later). With no node left to try it waits
 * and tries again. A refusal by the node (a revert, a bad request) is never
 * retried.
 */
export function httpRpc(urls, { retries = 3, timeoutMs = 15_000 } = {}) {
  const nodes = endpoints(urls);
  let id = 0;
  let current = 0; // the node in use
  return async function rpc(method, params = []) {
    let waits = 0;
    for (let failures = 1; ; failures++) {
      const node = current;
      let trouble;
      try {
        const response = await fetch(nodes[node], {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (response.status === 429 || response.status >= 500) throw new Error("HTTP " + response.status);
        const reply = await response.json();
        if (!reply.error) return reply.result;
        if (!BUSY.test(reply.error.message ?? "")) {
          const error = new Error(`${method}: ${reply.error.message}`);
          error.code = reply.error.code;
          error.data = reply.error.data;
          throw Object.assign(error, { final: true });
        }
        trouble = reply.error.message;
      } catch (error) {
        if (error.final) throw error;
        trouble = error.message;
      }
      if (current === node) current = (node + 1) % nodes.length; // unless another call already moved on
      if (failures % nodes.length !== 0) continue; // another node is still untried
      if (waits >= retries) throw new Error(`${method}: ${trouble}`);
      await sleep(250 * 2 ** waits++);
    }
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hex = (n) => "0x" + n.toString(16);

/** Logs of a block range, fetched in chunks the node accepts. */
export async function fetchLogs(rpc, topics, fromBlock, toBlock, chunk = 100) {
  const logs = [];
  // Some nodes take only a few kinds of event per request, and say so in their own words
  // (BSC's public ones: "exceed max addresses or topics"; Arc's: "requested range too large").
  // When a request is refused, ask again for fewer kinds at a time and put the answers in order.
  let perCall = topicsPerCall.get(rpc) ?? topics.length;
  for (let from = fromBlock; from <= toBlock; from += chunk) {
    const to = Math.min(toBlock, from + chunk - 1);
    let refusal;
    for (let trying = perCall; ; trying = Math.ceil(trying / 2)) {
      try {
        const found = [];
        for (let at = 0; at === 0 || at < topics.length; at += Math.max(1, trying)) {
          found.push(...(await rpc("eth_getLogs", [{ fromBlock: hex(from), toBlock: hex(to), topics: [topics.slice(at, at + trying)] }])));
        }
        if (trying < topics.length) found.sort((a, b) => Number(a.blockNumber) - Number(b.blockNumber) || Number(a.logIndex) - Number(b.logIndex));
        logs.push(...found);
        if (trying !== perCall) topicsPerCall.set(rpc, (perCall = trying)); // what this node takes, for the next time
        break;
      } catch (error) {
        // Only a node's own "no" is worth asking again in smaller pieces; one kind at a time is the end.
        if (!error.final) throw error;
        refusal ??= error;
        if (trying <= 1) throw refusal;
      }
    }
  }
  return logs;
}
const topicsPerCall = new WeakMap(); // per connection: how many kinds of event its node takes at once

/** Splits logs into one list per block, oldest block first. */
export function groupByBlock(logs) {
  const blocks = new Map();
  for (const log of logs) {
    const number = Number(log.blockNumber);
    const list = blocks.get(number);
    if (list) list.push(log);
    else blocks.set(number, [log]);
  }
  return [...blocks.entries()].sort((a, b) => a[0] - b[0]);
}

/**
 * Calls onBlock(number, logs, seenAt) with the pool events of new blocks, in
 * order. `seenAt` is when the first of those events arrived (Date.now()).
 *
 * With a WebSocket URL the node pushes the events. They arrive in bursts, and
 * a block's events can come in several bursts a few milliseconds apart, so
 * each burst is handed over as soon as `settleMs` pass without another event:
 * onBlock can be called more than once for the same block. Waiting for the
 * whole block would cost tens of milliseconds on every block. Without a
 * WebSocket URL, the node is polled. It is also polled, every `quietMs`, while
 * the WebSocket delivers nothing: public nodes sometimes stay connected and
 * stop sending events.
 *
 * Returns a function that stops the stream.
 */
export function watchBlocks({ ws, rpc, topics, onBlock, onStatus = () => {}, settleMs = 40, pollMs = 500, quietMs = 3000, logChunk = 100 }) {
  let stopped = false;
  let lastBlock = 0; // newest block handed over, whole or in part
  let wholeUntil = 0; // newest block handed over whole, by polling: its events must not be taken again from the WebSocket
  let queue = Promise.resolve();
  const deliver = (number, logs, seenAt = Date.now()) => {
    lastBlock = Math.max(lastBlock, number);
    queue = queue.then(() => onBlock(number, logs, seenAt)).catch((error) => onStatus("error in block " + number + ": " + error.message));
  };

  /** Fetches the blocks between the last one seen and the node's head. */
  const catchUp = async () => {
    const head = Number(await rpc("eth_blockNumber"));
    if (lastBlock === 0) lastBlock = head;
    if (head <= lastBlock) return;
    const from = Math.max(lastBlock + 1, head - 5 * logChunk); // after a long gap, skip to recent blocks
    const blocks = groupByBlock(await fetchLogs(rpc, topics, from, head, logChunk));
    for (const [number, logs] of blocks) deliver(number, logs);
    lastBlock = wholeUntil = Math.max(lastBlock, head);
    return blocks.length;
  };

  if (!ws) {
    (async () => {
      while (!stopped) {
        try {
          await catchUp();
        } catch (error) {
          onStatus("poll failed: " + error.message);
        }
        await sleep(pollMs);
      }
    })();
    return () => (stopped = true);
  }

  let socket;
  let attempt = 0;
  let silence;
  let lastEvent = Date.now();
  let missed = 0; // polls in a row that found events the WebSocket had not sent
  let busy = false;
  const whenQuiet = setInterval(async () => {
    if (busy || Date.now() - lastEvent < quietMs) return;
    busy = true;
    try {
      // On a quiet chain this finds nothing. Finding events twice running means the WebSocket lost them.
      if ((await catchUp()) > 0 && ++missed === 2) onStatus("the WebSocket is not sending events: polling the node meanwhile");
    } catch (error) {
      onStatus("poll failed: " + error.message);
    }
    busy = false;
  }, quietMs);
  const connect = () => {
    if (stopped) return;
    let pending = null; // { number, logs, seenAt }: the burst still arriving
    let timer;
    const flush = () => {
      clearTimeout(timer);
      if (pending) deliver(pending.number, pending.logs, pending.seenAt);
      pending = null;
    };
    socket = new WebSocket(ws);
    const hadTraffic = () => {
      clearTimeout(silence);
      silence = setTimeout(() => socket.close(), 30_000); // a node that goes quiet is a dead connection
    };
    socket.onopen = () => {
      socket.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_subscribe", params: ["logs", { topics: [topics] }] }));
      hadTraffic();
      // Events missed while disconnected.
      if (lastBlock > 0) catchUp().catch((error) => onStatus("catch-up failed: " + error.message));
    };
    socket.onmessage = ({ data }) => {
      hadTraffic();
      const message = JSON.parse(data);
      if (message.id === 1) {
        if (message.error) {
          onStatus("subscription refused: " + message.error.message);
          // A busy node takes it a moment later: ask again on a new connection, after the usual wait.
          // Any other refusal stands, and the chain is followed by polling.
          if (BUSY.test(message.error.message ?? "")) socket.close();
        } else {
          attempt = 0;
          onStatus("connected");
        }
        return;
      }
      const log = message.params?.result;
      if (!log?.topics) return;
      if (log.removed) return; // undone by a reorganisation: the events that replace it follow
      const number = Number(log.blockNumber);
      lastEvent = Date.now();
      if (missed >= 2) onStatus("the WebSocket is sending events again");
      missed = 0;
      if (pending && number !== pending.number) flush();
      if (number < lastBlock || number <= wholeUntil) return; // already handed over
      pending ??= { number, logs: [], seenAt: Date.now() };
      pending.logs.push(log);
      clearTimeout(timer);
      timer = setTimeout(flush, settleMs);
    };
    socket.onerror = () => {};
    socket.onclose = () => {
      clearTimeout(silence);
      flush();
      if (stopped) return;
      const wait = Math.min(30_000, 500 * 2 ** attempt++);
      onStatus(`disconnected, retrying in ${wait} ms`);
      setTimeout(connect, wait);
    };
  };
  connect();
  return () => {
    stopped = true;
    clearTimeout(silence);
    clearInterval(whenQuiet);
    socket?.close();
  };
}
