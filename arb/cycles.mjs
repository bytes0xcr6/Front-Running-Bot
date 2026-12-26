// Finds arbitrage cycles (A -> B -> A, or A -> B -> C -> A) and how much to
// put through them.
import { usable } from "./book.mjs";
import { swapOut, FEE_UNITS } from "./math.mjs";

const other = (pool, token) => (pool.token0 === token ? pool.token1 : pool.token0);
const hop = (pool, tokenIn) => ({ pool, zeroForOne: pool.token0 === tokenIn });

/**
 * Every cycle of two or three swaps that starts and ends in `base` and goes
 * through `pool`. A cycle is a list of { pool, zeroForOne }.
 */
export function cyclesThrough(book, pool, base, out = []) {
  const { token0, token1 } = pool;
  if (token0 === base || token1 === base) {
    const mid = other(pool, base);
    // base -> mid -> base, with `pool` as either leg
    for (const q of book.pair(base, mid)) {
      if (q === pool || !usable(q)) continue;
      out.push([hop(pool, base), hop(q, mid)], [hop(q, base), hop(pool, mid)]);
    }
    // base -> mid -> far -> base, with `pool` as the first or the last leg
    for (const q of book.byToken.get(mid) ?? []) {
      if (q === pool || !usable(q)) continue;
      const far = other(q, mid);
      if (far === base) continue;
      for (const r of book.pair(far, base)) {
        if (r === pool || r === q || !usable(r)) continue;
        out.push([hop(pool, base), hop(q, mid), hop(r, far)], [hop(r, base), hop(q, far), hop(pool, mid)]);
      }
    }
  } else {
    // base -> token0 -> token1 -> base and the reverse, with `pool` in the middle
    for (const p of book.pair(base, token0)) {
      if (!usable(p)) continue;
      for (const r of book.pair(token1, base)) {
        if (!usable(r)) continue;
        out.push([hop(p, base), hop(pool, token0), hop(r, token1)], [hop(r, base), hop(pool, token1), hop(p, token0)]);
      }
    }
  }
  return out;
}

/**
 * Treats every pool as a constant-product pool (exactly true for V2, and for
 * V3 inside its current interval) and returns the input that maximises the
 * profit of the whole cycle, in floating point. Zero if the cycle loses.
 *
 * A chain of such pools behaves like one: out(x) = N x / (D + M x).
 */
export function bestInputEstimate(cycle) {
  let n = 1;
  let m = 0;
  const d = 1;
  for (const { pool, zeroForOne } of cycle) {
    const reserveIn = zeroForOne ? pool.float0 : pool.float1;
    const reserveOut = zeroForOne ? pool.float1 : pool.float0;
    const keep = 1 - Number(pool.fee) / Number(FEE_UNITS);
    m += (keep * n) / reserveIn;
    n = (n * keep * reserveOut) / reserveIn;
  }
  if (!(n > d)) return 0;
  return (Math.sqrt(n * d) - d) / m;
}

/** Exact output of pushing `amountIn` through the cycle, or null. */
export function simulate(cycle, amountIn) {
  let amount = amountIn;
  for (const { pool, zeroForOne } of cycle) {
    amount = swapOut(pool, zeroForOne, amount);
    if (amount === null || amount === 0n) return null;
  }
  return amount;
}

/**
 * The best trade for a cycle with exact math: { amountIn, profit } or null.
 * Starts from the estimate and, if a V3 pool would be pushed out of its
 * current interval, shrinks the trade until it fits.
 */
export function bestTrade(cycle) {
  const estimate = bestInputEstimate(cycle);
  if (!(estimate >= 1) || !Number.isFinite(estimate)) return null;
  let amountIn = BigInt(Math.floor(estimate));
  let out = simulate(cycle, amountIn);
  if (out === null) {
    // Too big for some pool: halve until it fits, then climb back as far as it goes.
    let tooBig = amountIn;
    for (let i = 0; i < 40 && out === null; i++) {
      amountIn /= 2n;
      if (amountIn === 0n) return null;
      out = simulate(cycle, amountIn);
      if (out === null) tooBig = amountIn;
    }
    if (out === null) return null;
    for (let i = 0; i < 12; i++) {
      const middle = (amountIn + tooBig) / 2n;
      const tried = simulate(cycle, middle);
      if (tried === null) tooBig = middle;
      else [amountIn, out] = [middle, tried];
    }
  }
  const profit = out - amountIn;
  return profit > 0n ? { amountIn, profit } : null;
}
