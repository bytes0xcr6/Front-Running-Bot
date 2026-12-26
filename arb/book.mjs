// The bot's picture of every pool it has seen: who trades what, and at which
// price. Built only from the pools' own events, so it needs no polling.
import { decode } from "./events.mjs";
import { v2ImpliedFee, v3Bounds } from "./math.mjs";

const pairKey = (a, b) => (a < b ? a + b : b + a);

export class Book {
  pools = new Map(); // address -> pool
  byPair = new Map(); // both tokens -> pools trading them
  byToken = new Map(); // token -> pools trading it
  unknown = new Set(); // addresses seen in events whose details we still need

  /**
   * Registers what a pool is. `meta` comes from the chain: { token0, token1,
   * factory } plus, for V3 style, { fee, spacing }, and optionally the current
   * state. A pool that cannot be traded safely is recorded as ignored.
   */
  add(address, meta) {
    this.unknown.delete(address);
    const waiting = this.pools.get(address);
    if (!meta) {
      this.pools.set(address, { address, ignored: true });
      return null;
    }
    const pool = { address, ignored: false, strikes: 0, ...meta };
    this.pools.set(address, pool);
    // Events that arrived before we knew the pool. They teach a V2 pair's fee,
    // and the ones newer than the state we read from the chain still apply.
    const fresh = { ...meta };
    let newest = 0;
    for (const event of waiting?.early ?? []) {
      this.#update(pool, event);
      newest = Math.max(newest, event.block);
    }
    if (meta.block >= newest) {
      if (pool.v3) setV3State(pool, fresh.sqrtPrice, fresh.tick, fresh.liquidity);
      else Object.assign(pool, { reserve0: fresh.reserve0, reserve1: fresh.reserve1, float0: fresh.float0, float1: fresh.float1 });
    }
    for (const [index, key] of [
      [this.byPair, pairKey(pool.token0, pool.token1)],
      [this.byToken, pool.token0],
      [this.byToken, pool.token1],
    ]) {
      const list = index.get(key);
      if (list) list.push(pool);
      else index.set(key, [pool]);
    }
    return pool;
  }

  pair(a, b) {
    return this.byPair.get(pairKey(a, b)) ?? [];
  }

  /**
   * Applies one event. Returns the pool if its price changed and it is ready
   * to trade, otherwise null.
   */
  apply(log) {
    const event = decode(log);
    if (!event) return null;
    event.index = Number(log.logIndex);
    event.block = Number(log.blockNumber);
    let pool = this.pools.get(log.address);
    if (!pool) {
      // First time we see this address: remember the event until we know the pool.
      this.unknown.add(log.address);
      pool = { address: log.address, early: [] };
      this.pools.set(log.address, pool);
    }
    if (pool.early) {
      if (pool.early.length < 64) pool.early.push(event);
      return null;
    }
    if (pool.ignored) return null;
    return this.#update(pool, event) && usable(pool) ? pool : null;
  }

  #update(pool, event) {
    switch (event.kind) {
      case "sync":
        if (pool.v3) return false;
        pool.reserve0 = event.reserve0;
        pool.reserve1 = event.reserve1;
        pool.float0 = Number(event.reserve0);
        pool.float1 = Number(event.reserve1);
        pool.syncIndex = event.index;
        return true;

      case "v2swap": {
        // A V2 pair emits Sync and then Swap. Together they tell the reserves
        // before the swap, and so the highest fee the pair can be charging.
        if (pool.v3 || pool.syncIndex !== event.index - 1) return false;
        const oneWay = event.in0 > 0n !== event.in1 > 0n;
        if (!oneWay) return false;
        const before0 = pool.reserve0 - event.in0 + event.out0;
        const before1 = pool.reserve1 - event.in1 + event.out1;
        const fee =
          event.in0 > 0n
            ? v2ImpliedFee(event.in0, event.out1, before0, before1)
            : v2ImpliedFee(event.in1, event.out0, before1, before0);
        if (fee === null || (pool.fee != null && fee >= pool.fee)) return false; // the Sync already reported the price
        pool.fee = fee; // a new or lower fee changes what the pair is worth to us
        return true;
      }

      case "v3swap":
        if (!pool.v3) return false;
        pool.sqrtPrice = event.sqrtPrice;
        pool.liquidity = event.liquidity;
        pool.tick = event.tick;
        setV3Floats(pool);
        return true;

      case "mint":
      case "burn":
        if (!pool.v3 || pool.tick === undefined) return false;
        if (event.lower > pool.tick || pool.tick >= event.upper) return false;
        pool.liquidity += event.kind === "mint" ? event.amount : -event.amount;
        if (pool.liquidity < 0n) pool.liquidity = 0n;
        setV3Floats(pool);
        return true;
    }
    return false;
  }
}

function setV3Floats(pool) {
  const sqrt = Number(pool.sqrtPrice) / 2 ** 96;
  const liquidity = Number(pool.liquidity);
  pool.float0 = liquidity / sqrt;
  pool.float1 = liquidity * sqrt;
  pool.bounds = v3Bounds(pool);
}

/** Sets a V3 pool's state read from the chain (slot0 and liquidity). */
export function setV3State(pool, sqrtPrice, tick, liquidity) {
  pool.sqrtPrice = sqrtPrice;
  pool.tick = tick;
  pool.liquidity = liquidity;
  setV3Floats(pool);
}

/** True when we know enough about the pool to price a swap through it. */
export function usable(pool) {
  if (pool.ignored || pool.early || pool.banned) return false;
  if (pool.v3) return pool.liquidity > 0n && pool.sqrtPrice > 0n;
  return pool.fee != null && pool.reserve0 > 0n && pool.reserve1 > 0n;
}
