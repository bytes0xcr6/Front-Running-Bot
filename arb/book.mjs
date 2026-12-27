// The bot's picture of every pool it has seen: who trades what, and at which
// price. Built only from the pools' own events, so it needs no polling.
import { decode } from "./events.mjs";
import { lastAtOrBelow, v2ImpliedFee, v3ImpliedFee } from "./math.mjs";

const NONE = [];
const STRAY = 10_000n; // input on the side that pays out is ignored when it is this many times smaller

// Every pool is given the same fields in the same order, whatever its kind, so
// that the engine reads them all equally fast (it looks at millions of cycles).
const blank = () => ({
  address: undefined, ignored: false, strikes: 0, banned: undefined, v3: undefined,
  token0: undefined, token1: undefined, factory: undefined, block: undefined, fee: undefined, spacing: undefined,
  reserve0: undefined, reserve1: undefined, float0: undefined, float1: undefined, syncIndex: undefined,
  sqrtPrice: undefined, tick: undefined, liquidity: undefined, asOfBlock: undefined, asOfIndex: undefined,
  ticks: undefined, wantsTicks: undefined, noTicks: undefined, ticksAskedAt: undefined, positionsBlock: undefined,
  widen: undefined, wantsWider: undefined,
  feeMoves: undefined, feeReadAt: undefined, proven: false,
  v4: undefined, manager: undefined, hooks: undefined, keyFee: undefined, feeBack: undefined, native: undefined, hooked: undefined, stateSlot: undefined,
  infinity: undefined, vault: undefined, parameters: undefined, algebra: undefined, grid: undefined,
  keep: undefined, keepOfFee: undefined, room0: undefined, room1: undefined, roomSqrtPrice: undefined, roomLiquidity: undefined, roomTick: undefined,
});

/** Every pool the bot has seen, by address, by pair and by token, kept current from the pools' own events. */
export class Book {
  pools = new Map(); // address -> pool
  byPair = new Map(); // token -> other token -> pools trading the two (both ways round)
  byToken = new Map(); // token -> pools trading it
  unknown = new Set(); // addresses seen in events whose details we still need

  /**
   * @param v4 the chain's Uniswap V4 PoolManager, if it has one. Its pools have no
   *        address of their own: the book knows each by its id (32 bytes), and
   *        only this contract's events are taken as theirs.
   * @param infinity the same for PancakeSwap Infinity: its pool manager.
   */
  constructor({ v4, infinity } = {}) {
    this.managers = new Set([v4, infinity].filter(Boolean).map((address) => address.toLowerCase()));
  }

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
    const pool = Object.assign(blank(), meta, { address, ignored: false, strikes: 0 });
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
      if (pool.v3) {
        setV3State(pool, fresh.sqrtPrice, fresh.tick, fresh.liquidity);
        // Read at the end of that block: positions added up to then are already counted.
        pool.asOfBlock = meta.block;
        pool.asOfIndex = Infinity;
      } else Object.assign(pool, { reserve0: fresh.reserve0, reserve1: fresh.reserve1, float0: fresh.float0, float1: fresh.float1 });
    }
    for (const token of [pool.token0, pool.token1]) {
      const list = this.byToken.get(token);
      if (list) list.push(pool);
      else this.byToken.set(token, [pool]);
    }
    // One list per pair, reachable from either token: looking a pair up is two lookups and builds no key.
    let shared = this.byPair.get(pool.token0)?.get(pool.token1);
    if (!shared) {
      shared = [];
      for (const [a, b] of [[pool.token0, pool.token1], [pool.token1, pool.token0]]) {
        if (!this.byPair.has(a)) this.byPair.set(a, new Map());
        this.byPair.get(a).set(b, shared);
      }
    }
    shared.push(pool);
    return pool;
  }

  /** The pools that trade these two tokens. Do not change the list. */
  pair(a, b) {
    return this.byPair.get(a)?.get(b) ?? NONE;
  }

  /**
   * Records a pool's new fee (some V3 style pools change theirs as the market moves).
   * A V4 pool can charge one fee selling token0 (`fee`) and another selling token1 (`feeBack`).
   */
  setFee(pool, fee, feeBack) {
    pool.fee = fee; // what is worked out from the fee is checked against it on every use (math.mjs)
    pool.feeBack = feeBack === fee ? undefined : feeBack;
    pool.keep = undefined;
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
    let address = log.address;
    if (event.id !== undefined) {
      if (!this.managers.has(address)) return null; // anybody can emit an event that looks like a pool manager's
      address = event.id;
    }
    let pool = this.pools.get(address);
    if (!pool) {
      // First time we see this address: remember the event until we know the pool.
      this.unknown.add(address);
      pool = { address, early: [] };
      this.pools.set(address, pool);
    }
    if (pool.early) {
      if (event.kind === "v4init") pool.key = event.key; // a V4 pool being created says what it is made of
      else if (pool.early.length < 64) pool.early.push(event);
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
        // A pair counts as input whatever it holds above its reserves, so a few
        // stray units of the token going out show up as input too. Take them off
        // what went out: the fee worked out is still one the pair cannot exceed.
        let { in0, in1, out0, out1 } = event;
        if (in0 > 0n && in1 > 0n) {
          if (in1 * STRAY < out1) [in1, out1] = [0n, out1 - in1];
          else if (in0 * STRAY < out0) [in0, out0] = [0n, out0 - in0];
          else return false; // paid in both tokens: says little about the fee
        }
        const fee =
          in0 > 0n
            ? v2ImpliedFee(in0, out1, pool.reserve0, pool.reserve1, event.feeLeavesPool)
            : v2ImpliedFee(in1, out0, pool.reserve1, pool.reserve0, event.feeLeavesPool);
        if (fee === null || (pool.fee != null && fee >= pool.fee)) return false; // the Sync already reported the price
        pool.fee = fee; // a new or lower fee changes what the pair is worth to us
        return true;
      }

      case "v3swap":
        if (!pool.v3) return false;
        // An Algebra pool sets its fee swap by swap and does not say which it charged: the
        // swap itself does, from where the price was to where it went.
        if (pool.algebra) this.#learnFee(pool, event);
        pool.sqrtPrice = event.sqrtPrice;
        pool.liquidity = event.liquidity;
        pool.tick = event.tick;
        pool.asOfBlock = event.block;
        pool.asOfIndex = event.index;
        setV3Floats(pool);
        // A V4 or Infinity swap says what it was charged, in the direction it went (the trader's own amount is negative).
        if (event.fee !== undefined && (event.amount0 < 0n || event.amount1 < 0n)) {
          const back = pool.feeBack ?? pool.fee;
          if (event.amount0 < 0n) this.setFee(pool, event.fee, back);
          else this.setFee(pool, pool.fee, event.fee);
        }
        return true;

      case "mint":
      case "burn":
        if (!pool.v3 || pool.tick === undefined) return false;
        pool.positionsBlock = event.block;
        if (pool.ticks) movePosition(pool, event);
        if (event.lower > pool.tick || pool.tick >= event.upper) return false;
        // The liquidity we hold may be newer than this event (read from the chain a block or
        // two ahead of the events, or while catching up): then it already counts it.
        if (event.block < pool.asOfBlock || (event.block === pool.asOfBlock && event.index <= pool.asOfIndex)) return true;
        pool.asOfBlock = event.block;
        pool.asOfIndex = event.index;
        pool.liquidity += event.kind === "mint" ? event.amount : -event.amount;
        if (pool.liquidity < 0n) pool.liquidity = 0n;
        setV3Floats(pool);
        return true;
    }
    return false;
  }

  /**
   * What an Algebra pool charged for this swap, worked out from the pool as it was just
   * before (see v3ImpliedFee), and kept as its fee in that direction until the next one.
   */
  #learnFee(pool, event) {
    // Only when what we hold is the pool right before this swap, and the swap stayed in one
    // stretch of liquidity (a swap that crosses ticks does not say how much it paid on each side).
    const follows = event.block > pool.asOfBlock || (event.block === pool.asOfBlock && event.index > pool.asOfIndex);
    if (!follows || pool.liquidity !== event.liquidity || !(pool.sqrtPrice > 0n)) return;
    const zeroForOne = event.amount0 > 0n;
    const fee = v3ImpliedFee(pool.sqrtPrice, event.sqrtPrice, pool.liquidity, zeroForOne ? event.amount0 : event.amount1, zeroForOne);
    if (fee === null) return;
    const [forth, back] = [pool.fee ?? fee, pool.feeBack ?? pool.fee ?? fee];
    if (zeroForOne) this.setFee(pool, fee, back);
    else this.setFee(pool, forth, fee);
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
  if (pool.v3) return pool.fee != null && pool.liquidity > 0n && pool.sqrtPrice > 0n;
  return pool.fee != null && pool.reserve0 > 0n && pool.reserve1 > 0n;
}
