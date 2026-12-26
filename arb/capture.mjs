// Records what the bot saw on a chain (pools and events, block by block) and
// plays it back later without any network. Used to measure the bot's speed
// and to test it against real market data.
import { readFileSync, writeFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { Book, usable } from "./book.mjs";
import { Engine } from "./engine.mjs";

// JSON has no big integers: they are written as digits followed by "n".
const write = (value) => JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v + "n" : v));
const read = (text) => JSON.parse(text, (_, v) => (typeof v === "string" && /^-?\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v));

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

export function loadCapture(path) {
  const data = read(gunzipSync(readFileSync(path)).toString());
  for (const [address, meta] of Object.entries(data.pools)) data.pools[address] = meta && read(meta);
  return data;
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
