// Sandwich attack detector for PancakeSwap (V2 and V3) on BNB Smart Chain.
// Read-only: it has no wallet, asks for no private key and never sends a
// transaction.
const { V2_SWAP, V3_SWAP, findCandidates, confirm } = require("./detector.js");

const WSS = process.env.WSS || "wss://bsc-rpc.publicnode.com";

const PANCAKE_FACTORIES = new Set([
  "0xca143ce32fe78f1f7019d7d551a6402fc5350c73", // V2
  "0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865", // V3
]);

// Function selectors read with eth_call.
const FACTORY = "0xc45a0155";
const TOKEN0 = "0x0dfe1681";
const TOKEN1 = "0xd21220a7";
const SYMBOL = "0x95d89b41";
const DECIMALS = "0x313ce567";

const SETTLE_MS = 150; // a block is complete once its logs stop for this long
const RPC_TIMEOUT_MS = 10_000;
const SILENCE_MS = 30_000; // BSC has several blocks a second: silence is a dead link
const REPORT_MS = 60_000;

const stats = { blocks: 0, swaps: 0, sandwiches: 0, requests: 0 };

// --- Node connection -------------------------------------------------------

let socket;
let nextId = 1;
const waiting = new Map(); // request id -> { resolve, reject, timer }

function rpc(method, params) {
  return new Promise((resolve, reject) => {
    if (socket?.readyState !== WebSocket.OPEN) {
      return reject(new Error("not connected"));
    }
    const id = nextId++;
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error(`${method} timed out`));
    }, RPC_TIMEOUT_MS);
    waiting.set(id, { resolve, reject, timer });
    stats.requests++;
    socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  });
}

function onMessage(message) {
  if (message.method === "eth_subscription") return onLog(message.params.result);
  const request = waiting.get(message.id);
  if (!request) return;
  waiting.delete(message.id);
  clearTimeout(request.timer);
  if (message.error) request.reject(new Error(message.error.message));
  else request.resolve(message.result);
}

function connect(attempt = 0) {
  const ws = new WebSocket(WSS);
  socket = ws;
  let silence;
  let closed = false;
  const heard = () => {
    clearTimeout(silence);
    silence = setTimeout(() => lost("no data"), SILENCE_MS);
  };
  const lost = (reason) => {
    if (closed) return;
    closed = true;
    clearTimeout(silence);
    ws.close();
    for (const { reject, timer } of waiting.values()) {
      clearTimeout(timer);
      reject(new Error("connection lost"));
    }
    waiting.clear();
    const wait = Math.min(30, 2 ** attempt);
    console.log(`Connection lost (${reason}). Reconnecting in ${wait}s...`);
    setTimeout(() => connect(attempt + 1), wait * 1000);
  };
  heard();
  ws.onmessage = ({ data }) => {
    if (closed) return;
    heard();
    onMessage(JSON.parse(data));
  };
  ws.onerror = (event) => lost(event.message || "error");
  ws.onclose = ({ code }) => lost(`code ${code}`);
  ws.onopen = async () => {
    try {
      // The node sends only swaps, so there is nothing to poll or filter here.
      await rpc("eth_subscribe", ["logs", { topics: [[V2_SWAP, V3_SWAP]] }]);
      attempt = 0;
      console.log("Connected. Watching PancakeSwap for sandwich attacks...");
    } catch (error) {
      lost(error.message);
    }
  };
}

// --- Blocks ----------------------------------------------------------------

const blocks = new Map(); // block number -> { logs, timer }

function onLog(log) {
  const number = Number(log.blockNumber);
  let block = blocks.get(number);
  if (log.removed) {
    // The chain dropped this block and will send its replacement.
    if (block) block.logs = block.logs.filter((l) => l.blockHash !== log.blockHash);
    return;
  }
  if (!block) blocks.set(number, (block = { logs: [] }));
  block.logs.push(log);
  clearTimeout(block.timer);
  block.timer = setTimeout(() => {
    blocks.delete(number);
    analyse(number, block.logs).catch((error) =>
      console.log(`Block ${number}: not checked (${error.message})`)
    );
  }, SETTLE_MS);
}

async function analyse(number, logs) {
  stats.blocks++;
  stats.swaps += logs.length;
  await Promise.all(
    findCandidates(logs).map(async (candidate) => {
      const { front, back, victims } = candidate;
      const hashes = [...new Set([front, back, ...victims].map((swap) => swap.tx))];
      const [pool, ...txs] = await Promise.all([
        getPool(candidate.pool),
        ...hashes.map((hash) => rpc("eth_getTransactionByHash", [hash])),
      ]);
      if (!pool) return;
      const found = confirm(
        candidate,
        new Map(txs.filter(Boolean).map((tx) => [tx.hash, tx]))
      );
      if (!found) return;
      stats.sandwiches++;
      report(number, found, pool);
    })
  );
}

// --- Pools and tokens ------------------------------------------------------

const call = (to, data) => rpc("eth_call", [{ to, data }, "latest"]);
const toAddress = (result) => `0x${result.slice(-40)}`;

/** Remembers results by address; a failed request is forgotten, to try again. */
const cached = (load) => {
  const known = new Map();
  return (address) => {
    if (!known.has(address)) {
      const result = load(address);
      result.catch(() => known.delete(address));
      known.set(address, result);
    }
    return known.get(address);
  };
};

const getToken = cached(async (address) => {
  const [symbol, decimals] = await Promise.all([
    call(address, SYMBOL),
    call(address, DECIMALS),
  ]);
  // Anyone can name a token anything: keep only plain visible characters.
  const name = Buffer.from(symbol.slice(2), "hex").toString("latin1");
  const text = symbol.length > 130 ? name.slice(64) : name;
  return {
    symbol: text.replace(/[^\x21-\x7e]/g, "").slice(0, 16) || address,
    decimals: Number(decimals),
  };
});

/** The two tokens of a PancakeSwap pool, or null for any other exchange. */
const getPool = cached(async (address) => {
  const factory = await call(address, FACTORY).catch((error) => {
    if (/revert/i.test(error.message)) return "0x"; // no such function
    throw error;
  });
  if (!PANCAKE_FACTORIES.has(toAddress(factory))) return null;
  const tokens = await Promise.all([call(address, TOKEN0), call(address, TOKEN1)]);
  const [token0, token1] = await Promise.all(tokens.map((t) => getToken(toAddress(t))));
  return { token0, token1 };
});

// --- Output ----------------------------------------------------------------

const format = (amount, { symbol, decimals }) =>
  `${Number((Number(amount) / 10 ** decimals).toPrecision(6))} ${symbol}`;

function report(number, { front, back, victims, profit, attacker }, pool) {
  const [paid, bought] = front.buys1
    ? [pool.token0, pool.token1]
    : [pool.token1, pool.token0];
  const link = (swap) => `https://bscscan.com/tx/${swap.tx}`;
  console.log(
    [
      `\nSandwich in block ${number}, ${paid.symbol} -> ${bought.symbol}`,
      `  Attacker  ${attacker}`,
      `  Buys      ${format(front.amountIn, paid)}  ${link(front)}`,
      ...victims.map((v) => `  Victim    ${format(v.amountIn, paid)}  ${link(v)}`),
      `  Sells     ${format(back.amountOut, paid)}  ${link(back)}`,
      `  Profit    ${format(profit, paid)}, before gas and fees`,
    ].join("\n")
  );
}

connect();
setInterval(() => {
  console.log(
    `[${new Date().toISOString()}] ${stats.blocks} blocks, ${stats.swaps} swaps, ` +
      `${stats.sandwiches} sandwiches, ${stats.requests} requests`
  );
}, REPORT_MS);
