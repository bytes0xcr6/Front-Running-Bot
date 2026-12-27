// Records what the bot saw on a chain (pools and events, block by block) and
// plays it back later without any network. Used to measure the bot's speed
// and to test it against real market data.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { Book, usable } from "./book.mjs";
import { Engine } from "./engine.mjs";
import { ALL_TOPICS } from "./events.mjs";
import { feesAt } from "./loader.mjs";
import { fetchLogs } from "./node.mjs";

// JSON has no big integers: they are written as digits followed by "n".
const write = (value) => JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v + "n" : v));
const read = (text) => JSON.parse(text, (_, v) => (typeof v === "string" && /^-?\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v));

/** A recording in the making: the pools as the chain described them and every block's events, in order. */
export class Capture {
  constructor(chain, gasPrice) {
    this.data = { chain, gasPrice, pools: {}, blocks: [] };
  }

  /** A pool as the chain described it (null if it is not one the bot trades). */
  pool(address, meta) {
    this.data.pools[address] = meta ? write(meta) : null;
  }

  block(number, logs) {
    this.data.blocks.push([number, logs.map((l) => [l.address, l.topics, l.data, Number(l.logIndex)])]);
  }

  save(path) {
    writeFileSync(path, gzipSync(write(this.data)));
  }
}

/** Reads a recording that `Capture.save` wrote. */
export function loadCapture(path) {
  const data = read(gunzipSync(readFileSync(path)).toString());
  for (const [address, meta] of Object.entries(data.pools)) data.pools[address] = meta && read(meta);
  return data;
}

/**
 * Where each recorded event sits in its block: Map "block:logIndex" ->
 * [transaction index, transaction hash]. A recording does not keep it, so it
 * is read from the node once and kept next to the recording.
 */
export async function eventPositions(path, capture, chain, rpc) {
  const positionsPath = path.replace(/\.json\.gz$/, "") + ".txs.json";
  if (existsSync(positionsPath)) return new Map(Object.entries(JSON.parse(readFileSync(positionsPath))));
  const positions = new Map();
  const first = capture.blocks[0][0];
  const last = capture.blocks.at(-1)[0];
  const step = chain.logChunk * 8;
  const ranges = [];
  for (let from = first; from <= last; from += step) ranges.push([from, Math.min(last, from + step - 1)]);
  let next = 0;
  const worker = async () => {
    while (next < ranges.length) {
      const [from, to] = ranges[next++];
      for (const log of await fetchLogs(rpc, ALL_TOPICS, from, to, chain.logChunk)) {
        positions.set(`${Number(log.blockNumber)}:${Number(log.logIndex)}`, [Number(log.transactionIndex), log.transactionHash]);
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  writeFileSync(positionsPath, JSON.stringify(Object.fromEntries(positions)));
  return positions;
}

/**
 * The fees that move. On some V3 style exchanges (Aerodrome Slipstream and its
 * kind) a pool's fee follows the market, from one block to the next, and a
 * recording only holds the fee each pool had when the bot first met it. This
 * finds the pools whose fee moved while recording and reads what it was at
 * the end of every block in which they traded: Map block -> [[address, fee]],
 * the block before the first holding where each started. Read from the node,
 * which must still hold those blocks, and kept next to the recording.
 */
export async function feeHistory(path, capture, chain, rpc) {
  const feesPath = path.replace(/\.json\.gz$/, "") + ".fees.json";
  const load = (text) => new Map(Object.entries(read(text)).map(([block, fees]) => [Number(block), fees]));
  if (existsSync(feesPath)) return load(readFileSync(feesPath, "utf8"));
  const first = capture.blocks[0][0];
  const last = capture.blocks.at(-1)[0];
  // Uniswap V4 and Infinity pools say their fee with every swap, and Algebra's is learned from them.
  const pools = Object.entries(capture.pools).filter(([, meta]) => meta?.v3 && !meta.v4 && !meta.algebra).map(([address]) => address);
  const [start, middle, end] = await Promise.all([first - 1, (first + last) >> 1, last].map((block) => feesAt(rpc, pools, block, chain.multicall)));
  const moved = new Set(pools.filter((address) => new Set([start, middle, end].map((fees) => fees.get(address)).filter((fee) => fee !== undefined)).size > 1));
  const history = new Map([[first - 1, [...moved].filter((address) => start.has(address)).map((address) => [address, start.get(address)])]]);
  const busy = capture.blocks.map(([number, logs]) => [number, [...new Set(logs.map((log) => log[0]).filter((address) => moved.has(address)))]]).filter(([, traded]) => traded.length);
  let next = 0;
  const worker = async () => {
    while (next < busy.length) {
      const [number, traded] = busy[next++];
      history.set(number, [...(await feesAt(rpc, traded, number, chain.multicall))]);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  writeFileSync(feesPath, write(Object.fromEntries(history)));
  return history;
}

/**
 * Feeds a capture to a fresh book and engine, the way the bot would have seen
 * it. Calls `onBlock(number, candidates, ms)` with what the engine proposed
 * for each block and how long deciding took. Returns { book, engine }.
 */
export function replay(capture, chain, { minNetUsd = 0.02, onBlock } = {}) {
  const book = new Book({ v4: chain.v4?.manager, infinity: chain.infinity?.manager });
  const engine = new Engine(book, chain, { minNetUsd });
  engine.gasPrice = BigInt(capture.gasPrice);
  for (const [number, logs] of capture.blocks) {
    const blockNumber = "0x" + number.toString(16);
    const started = performance.now();
    const changed = new Set();
    for (const [address, topics, data, logIndex] of logs) {
      const pool = book.apply({ address, topics, data, logIndex, blockNumber });
      if (pool) changed.add(pool);
    }
    for (const address of [...book.unknown]) {
      const pool = book.add(address, structuredClone(capture.pools[address] ?? null));
      if (pool && usable(pool)) changed.add(pool);
    }
    const candidates = engine.evaluate(changed);
    onBlock?.(number, candidates, performance.now() - started);
  }
  return { book, engine };
}
