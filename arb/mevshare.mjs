// MEV-Share (Flashbots, Ethereum): people who send their transactions through
// a private RPC can let searchers know a little about them before they are in
// a block, so that a searcher may trade right BEHIND them and bid for the
// place. Most of the bid is paid back to the person. Nobody is traded against:
// their transaction runs first, at the price it would have had anyway.
//
// This module only listens and measures. It reads the public stream of hints,
// and afterwards works out, from a recording of the chain, which hinted
// transactions opened a price gap this bot can close, how much it was worth,
// and who took it. Nothing is sent.
import { keccak256 } from "viem";
import { usable } from "./book.mjs";
import { cyclesThrough } from "./cycles.mjs";
import { TOPIC } from "./events.mjs";

/** Flashbots' public stream of MEV-Share hints for Ethereum. No key is needed to read it. */
export const STREAM = "https://mev-share.flashbots.net";

/**
 * The name a hint gives a transaction: the hash of its hash. The real hash is
 * only known once the transaction is in a block, and that is how the two are
 * matched.
 */
export const hintId = (txHash) => keccak256(txHash);

const SWAP_KIND = {
  [TOPIC.v2Swap]: "v2",
  [TOPIC.solidlySwap]: "v2",
  [TOPIC.v3Swap]: "v3",
  [TOPIC.pancakeV3Swap]: "v3",
  [TOPIC.v4Swap]: "v4",
};

/**
 * What a hint lets a searcher know. By default a swap is announced with the
 * pool and nothing else (no direction, no amounts); the sender may share more.
 * A Uniswap V4 pool is named by its id, which is the event's second topic.
 */
export function readHint(event) {
  const swaps = [];
  for (const log of event.logs ?? []) {
    const kind = SWAP_KIND[log.topics?.[0]];
    if (!kind) continue;
    const pool = kind === "v4" ? log.topics[1] : log.address;
    if (!pool) continue;
    swaps.push({ pool: pool.toLowerCase(), kind, from: log.address?.toLowerCase(), amounts: (log.data?.length ?? 0) > 2 });
  }
  const txs = event.txs ?? [];
  return {
    id: event.hash,
    stateBlock: event.stateBlock ? Number(event.stateBlock) : null,
    swaps,
    logs: (event.logs ?? []).length,
    txs: txs.length,
    calldata: txs.some((tx) => (tx.callData?.length ?? 0) > 10),
  };
}

/**
 * The trades worth trying right behind a hinted transaction: every cycle
 * through the pools it names, both ways round. The hint says neither which
 * way the price will move nor how far. The contract's `attempt` finds out
 * when it runs, right behind the transaction: it reads the pools as they are
 * then, sizes the trade itself, and does nothing where there is nothing to do.
 */
export function cyclesBehind(book, hint, bases) {
  const cycles = new Map();
  for (const swap of hint.swaps) {
    const pool = book.pools.get(swap.pool);
    if (!pool || !usable(pool)) continue;
    for (const base of bases) {
      for (const cycle of cyclesThrough(book, pool, base)) {
        cycles.set(cycle.map((hop) => hop.pool.address + (hop.zeroForOne ? ">" : "<")).join(""), cycle);
      }
    }
  }
  return [...cycles.values()];
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Reads the stream of hints (server-sent events) and calls `onHint` with each
 * one, as it arrives. Comes back when `signal` is aborted; reconnects by
 * itself until then.
 */
export async function listen(onHint, { url = STREAM, signal, onStatus } = {}) {
  let wait = 500;
  while (!signal?.aborted) {
    try {
      const response = await fetch(url, { headers: { accept: "text/event-stream" }, signal });
      if (!response.ok) throw new Error("HTTP " + response.status);
      onStatus?.("connected");
      wait = 500;
      const decoder = new TextDecoder();
      let pending = "";
      for await (const chunk of response.body) {
        pending += decoder.decode(chunk, { stream: true });
        let end;
        while ((end = pending.indexOf("\n")) >= 0) {
          const line = pending.slice(0, end).trimEnd();
          pending = pending.slice(end + 1);
          if (!line.startsWith("data:")) continue; // ":ping" and blank lines
          let event;
          try {
            event = JSON.parse(line.slice(5));
          } catch {
            continue;
          }
          if (event?.hash) onHint(event);
        }
      }
      throw new Error("the stream ended");
    } catch (error) {
      if (signal?.aborted) return;
      onStatus?.(`disconnected (${error.message}), retrying in ${wait} ms`);
      await sleep(wait);
      wait = Math.min(wait * 2, 15_000);
    }
  }
}

/**
 * Keeps the first sighting of every hint (the stream repeats a pending
 * transaction block after block) with the time it was first seen.
 */
export class Hints {
  constructor() {
    this.byId = new Map();
    this.seen = 0;
  }

  /** Returns the hint if it is new, or null if it was already known. */
  add(event, at = Date.now()) {
    this.seen++;
    const known = this.byId.get(event.hash);
    if (known) {
      known.times++;
      return null;
    }
    const hint = { ...readHint(event), at, times: 1 };
    this.byId.set(hint.id, hint);
    return hint;
  }
}
