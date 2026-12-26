// Connection to a chain's node: JSON-RPC over HTTP for questions, and a
// stream of pool events grouped by block (WebSocket, or polling without one).

/** JSON-RPC over HTTP. Retries network trouble, never a refusal by the node. */
export function httpRpc(url, { retries = 3, timeoutMs = 15_000 } = {}) {
  let id = 0;
  return async function rpc(method, params = []) {
    for (let attempt = 0; ; attempt++) {
      let reply;
      try {
        const response = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (response.status === 429 || response.status >= 500) throw new Error("HTTP " + response.status);
        reply = await response.json();
      } catch (error) {
        if (attempt >= retries) throw new Error(`${method}: ${error.message}`);
        await sleep(250 * 2 ** attempt);
        continue;
      }
      if (reply.error) {
        // Public nodes report rate limits as ordinary errors: wait and try again.
        if (/too many|rate limit|limit exceeded|capacity/i.test(reply.error.message ?? "") && attempt < retries) {
          await sleep(500 * 2 ** attempt);
          continue;
        }
        const error = new Error(`${method}: ${reply.error.message}`);
        error.code = reply.error.code;
        error.data = reply.error.data;
        throw error;
      }
      return reply.result;
    }
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hex = (n) => "0x" + n.toString(16);

/** Logs of a block range, fetched in chunks the node accepts. */
export async function fetchLogs(rpc, topics, fromBlock, toBlock, chunk = 100) {
  const logs = [];
  for (let from = fromBlock; from <= toBlock; from += chunk) {
    const to = Math.min(toBlock, from + chunk - 1);
    logs.push(...(await rpc("eth_getLogs", [{ fromBlock: hex(from), toBlock: hex(to), topics: [topics] }])));
  }
  return logs;
}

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
 * Calls onBlock(number, logs) for every new block that has pool events, in
 * order. With a WebSocket URL the events are pushed by the node; a block is
 * handed over as soon as an event of a later block arrives or `settleMs`
 * pass without more events. Without one, the node is polled.
 *
 * Returns a function that stops the stream.
 */
export function watchBlocks({ ws, rpc, topics, onBlock, onStatus = () => {}, settleMs = 40, pollMs = 500, logChunk = 100 }) {
  let stopped = false;
  let lastBlock = 0; // newest block already handed over
  let queue = Promise.resolve();
  const deliver = (number, logs) => {
    if (number <= lastBlock) return;
    lastBlock = number;
    queue = queue.then(() => onBlock(number, logs)).catch((error) => onStatus("error in block " + number + ": " + error.message));
  };

  /** Fetches the blocks between the last one seen and the node's head. */
  const catchUp = async () => {
    const head = Number(await rpc("eth_blockNumber"));
    if (lastBlock === 0) lastBlock = head;
    if (head <= lastBlock) return;
    const from = Math.max(lastBlock + 1, head - 5 * logChunk); // after a long gap, skip to recent blocks
    for (const [number, logs] of groupByBlock(await fetchLogs(rpc, topics, from, head, logChunk))) deliver(number, logs);
    lastBlock = Math.max(lastBlock, head);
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
  const connect = () => {
    if (stopped) return;
    let pending = null; // { number, logs } of the block still arriving
    let timer;
    const flush = () => {
      clearTimeout(timer);
      if (pending) deliver(pending.number, pending.logs);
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
        if (message.error) onStatus("subscription refused: " + message.error.message);
        else {
          attempt = 0;
          onStatus("connected");
        }
        return;
      }
      const log = message.params?.result;
      if (!log?.topics) return;
      const number = Number(log.blockNumber);
      if (pending && number !== pending.number) flush();
      if (number <= lastBlock && !log.removed) return;
      pending ??= { number, logs: [] };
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
    socket?.close();
  };
}
