// The bot's picture of every pool it has seen: who trades what, and at which
// price. Built only from the pools' own events, so it needs no polling.
import { decode } from "./events.mjs";
import { lastAtOrBelow, v2ImpliedFee } from "./math.mjs";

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
        // around the swap, and so the highest fee the pair can be charging.
        if (pool.v3 || pool.syncIndex !== event.index - 1) return false;
        const oneWay = event.in0 > 0n !== event.in1 > 0n;
        if (!oneWay) return false;
        const fee =
          event.in0 > 0n
            ? v2ImpliedFee(event.in0, event.out1, pool.reserve0, pool.reserve1, event.feeLeavesPool)
            : v2ImpliedFee(event.in1, event.out0, pool.reserve1, pool.reserve0, event.feeLeavesPool);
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
        pool.positionsBlock = event.block;
        if (pool.ticks) movePosition(pool, event);
        if (event.lower > pool.tick || pool.tick >= event.upper) return false;
        pool.liquidity += event.kind === "mint" ? event.amount : -event.amount;
        if (pool.liquidity < 0n) pool.liquidity = 0n;
        setV3Floats(pool);
        return true;
    }
    return false;
  }
}

/**
 * Keeps a pool's loaded ticks (see loader.mjs) in step with a position being
 * added or removed: liquidity starts counting at the position's lower tick
 * and stops at its upper tick.
 */
function movePosition(pool, event) {
  const { ticks, spacing } = pool;
  if (event.block <= ticks.block) return; // already part of what we loaded
  if (event.block <= ticks.readUntil) {
    pool.ticks = undefined; // changed while we were reading it: load it again when needed
    return;
  }
  const amount = event.kind === "mint" ? event.amount : -event.amount;
  for (const [tick, sign] of [[event.lower, 1n], [event.upper, -1n]]) {
    const interval = Math.floor(tick / spacing);
    if (interval < ticks.first || interval > ticks.last) continue;
    let entry = ticks.at.get(tick);
    const i = lastAtOrBelow(ticks.list, tick);
    if (!entry) {
      ticks.at.set(tick, (entry = { gross: 0n, net: 0n }));
      ticks.list.splice(i + 1, 0, tick);
    }
    entry.gross += amount;
    entry.net += sign * amount;
    if (entry.gross <= 0n) {
      ticks.at.delete(tick);
      ticks.list.splice(lastAtOrBelow(ticks.list, tick), 1);
    }
  }
}

function setV3Floats(pool) {
  const sqrt = Number(pool.sqrtPrice) / 2 ** 96;
  const liquidity = Number(pool.liquidity);
  pool.float0 = liquidity / sqrt;
  pool.float1 = liquidity * sqrt;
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
