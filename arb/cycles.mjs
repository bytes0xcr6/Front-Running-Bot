// Finds arbitrage cycles (A -> B -> A, or A -> B -> C -> A) and how much to
// put through them.
import { usable } from "./book.mjs";
import { feeKeep, swapOut, v3Room } from "./math.mjs";

const other = (pool, token) => (pool.token0 === token ? pool.token1 : pool.token0);

/**
 * Calls `visit(a, aZeroForOne, b, bZeroForOne, c, cZeroForOne)` for every
 * cycle of two or three swaps that starts and ends in `base` and goes through
 * `pool`: first through pool `a`, then `b`, then `c` (null when the cycle has
 * two swaps). Nothing is allocated per cycle, since nearly all of them are
 * dropped at a glance.
 */
export function eachCycle(book, pool, base, visit) {
  const { token0, token1 } = pool;
  if (token0 === base || token1 === base) {
    const mid = other(pool, base);
    const poolSells0 = token0 === base; // the direction of `pool` when the base goes in
    // base -> mid -> base, with `pool` as either leg
    for (const q of book.pair(base, mid)) {
      if (q === pool || !usable(q)) continue;
      const qSells0 = q.token0 === base;
      visit(pool, poolSells0, q, !qSells0, null, false);
      visit(q, qSells0, pool, !poolSells0, null, false);
    }
    // base -> mid -> far -> base, with `pool` as the first or the last leg
    for (const q of book.byToken.get(mid) ?? []) {
      if (q === pool || !usable(q)) continue;
      const far = other(q, mid);
      if (far === base) continue;
      const qSells0 = q.token0 === mid;
      for (const r of book.pair(far, base)) {
        if (r === pool || r === q || !usable(r)) continue;
        const rSells0 = r.token0 === far;
        visit(pool, poolSells0, q, qSells0, r, rSells0);
        visit(r, !rSells0, q, !qSells0, pool, !poolSells0);
      }
    }
  } else {
    // base -> token0 -> token1 -> base and the reverse, with `pool` in the middle
    for (const p of book.pair(base, token0)) {
      if (!usable(p)) continue;
      const pSells0 = p.token0 === base;
      for (const r of book.pair(token1, base)) {
        if (!usable(r)) continue;
        const rSells0 = r.token0 === token1;
        visit(p, pSells0, pool, true, r, rSells0);
        visit(r, !rSells0, pool, false, p, !pSells0);
      }
    }
  }
}

const hop = (pool, zeroForOne) => ({ pool, zeroForOne });

/**
 * Every cycle of two or three swaps that starts and ends in `base` and goes
 * through `pool`. A cycle is a list of { pool, zeroForOne }.
 */
export function cyclesThrough(book, pool, base, out = []) {
  eachCycle(book, pool, base, (a, aZeroForOne, b, bZeroForOne, c, cZeroForOne) => {
    out.push(c ? [hop(a, aZeroForOne), hop(b, bZeroForOne), hop(c, cZeroForOne)] : [hop(a, aZeroForOne), hop(b, bZeroForOne)]);
  });
  return out;
}

// A chain of constant-product pools behaves like one: out(x) = n x / (1 + m x).
// This is the chain being worked out; reused, so that nothing is allocated.
const chain = { n: 1, m: 0 };

function startChain() {
  chain.n = 1;
  chain.m = 0;
}

function extendChain(pool, zeroForOne) {
  const reserveIn = zeroForOne ? pool.float0 : pool.float1;
  const reserveOut = zeroForOne ? pool.float1 : pool.float0;
  const keep = feeKeep(pool);
  chain.m += (keep * chain.n) / reserveIn;
  chain.n = (chain.n * keep * reserveOut) / reserveIn;
}

/**
 * Treats every pool as a constant-product pool (exactly true for V2, and for
 * V3 inside its current interval) and returns the input that maximises the
 * profit of the whole cycle, in floating point. Zero if the cycle loses.
 */
export function bestInputEstimate(cycle) {
  startChain();
  for (const { pool, zeroForOne } of cycle) extendChain(pool, zeroForOne);
  if (!(chain.n > 1)) return 0;
  return (Math.sqrt(chain.n) - 1) / chain.m;
}

/**
 * How deep a cycle is, in its first token: the whole cycle seen as one pool holds this
 * much of it (for a single pool, its reserve of the token going in). Putting a tenth of
 * it through moves the cycle's price by about a fifth.
 */
export function cycleDepth(cycle) {
  startChain();
  for (const { pool, zeroForOne } of cycle) extendChain(pool, zeroForOne);
  return chain.m > 0 ? 1 / chain.m : 0;
}

// A cycle that returns less than this per unit put in, at the pools' current
// prices and after fees, cannot win. The margin is there because the glance
// below rounds differently from the estimate; it is a million times wider
// than that difference.
const ALMOST_EVEN = 1 - 1e-9;

/**
 * The same estimate for a cycle given swap by swap, as `eachCycle` hands it
 * out (`c` is null for two swaps): { input, atMost }, or null when the cycle
 * is not worth sizing, which is when `bestTrade` would give up before doing
 * any exact math. `input` is exactly what `bestInputEstimate` returns.
 *
 * `atMost` is a profit the exact math cannot reach as long as no pool of the
 * cycle has loaded ticks: the pools round every swap against the trader, so
 * the picture's best profit is a ceiling. The margins added to it cover the
 * rounding of the floating point itself (about 1e-15 of the amounts) many
 * times over.
 */
export function outlook(a, aZeroForOne, b, bZeroForOne, c, cZeroForOne) {
  // A glance first, which settles nearly every cycle: what one unit comes back
  // as, the product of the pools' prices and fees.
  let reservesIn = (aZeroForOne ? a.float0 : a.float1) * (bZeroForOne ? b.float0 : b.float1);
  let reservesOut = (aZeroForOne ? a.float1 : a.float0) * (bZeroForOne ? b.float1 : b.float0) * feeKeep(a) * feeKeep(b);
  if (c !== null) {
    reservesIn *= cZeroForOne ? c.float0 : c.float1;
    reservesOut *= (cZeroForOne ? c.float1 : c.float0) * feeKeep(c);
  }
  if (reservesOut / reservesIn < ALMOST_EVEN) return null;

  startChain();
  extendChain(a, aZeroForOne);
  extendChain(b, bZeroForOne);
  if (c !== null) extendChain(c, cZeroForOne);
  if (!(chain.n > 1)) return null;
  const gain = Math.sqrt(chain.n) - 1;
  const input = gain / chain.m;
  if (!(input >= 1) || !Number.isFinite(input)) return null;
  // The picture's best profit is gain * input. See `outlook` for the margins.
  return { input, atMost: gain * input * (1 + 1e-6) + input * 1e-9 };
}

// Amounts worked out in floating point are trusted to a billionth, a million
// times more than they are off by.
const SLACK = 1 + 1e-9;

/**
 * Stands in for `bestTrade` on a cycle whose trade will be thrown away, when
 * all that matters is what else `bestTrade` does: mark the V3 pools the trade
 * did not fit in (`wantsTicks`). Only for cycles without loaded ticks. Returns
 * false when it cannot cheaply tell what would be marked: then `bestTrade`
 * itself must run.
 *
 * `bestTrade` first tries `input`, rounded down, and then only smaller
 * amounts. The constant-product picture never understates what reaches a
 * pool, so a pool with room for the picture's amount is never marked. If one
 * pool is in doubt, it alone can be marked, and if at all then by the first
 * try, since less reaches it afterwards: so that try is pushed up to it with
 * exact math. The pools after it only ever see what it had room for.
 */
export function markShallow(a, aZeroForOne, b, bZeroForOne, c, cZeroForOne, input) {
  const swaps = c === null ? 2 : 3;
  let amount = Math.floor(input);
  let inDoubt = -1;
  for (let i = 0; i < swaps; i++) {
    const pool = i === 0 ? a : i === 1 ? b : c;
    const zeroForOne = i === 0 ? aZeroForOne : i === 1 ? bZeroForOne : cZeroForOne;
    let lessFee = amount * feeKeep(pool);
    if (pool.v3) {
      const room = v3Room(pool, zeroForOne);
      if (!(lessFee * SLACK < room)) {
        if (inDoubt >= 0) return false; // two pools in doubt: which is marked depends on the amounts tried
        inDoubt = i;
        if (room < lessFee) lessFee = room;
      }
    }
    const reserveIn = zeroForOne ? pool.float0 : pool.float1;
    const reserveOut = zeroForOne ? pool.float1 : pool.float0;
    amount = (reserveOut * lessFee) / (reserveIn + lessFee);
  }
  let exact = BigInt(Math.floor(input));
  for (let i = 0; i <= inDoubt && exact !== null && exact !== 0n; i++) {
    exact = i === 0 ? swapOut(a, aZeroForOne, exact) : i === 1 ? swapOut(b, bZeroForOne, exact) : swapOut(c, cZeroForOne, exact);
  }
  return true;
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
 * Starts from the estimate. If a pool cannot take that much (we only know a
 * V3 pool up to a point), shrinks the trade until it fits. If the trade can
 * cross ticks, where the estimate stops being exact, searches around it.
 * `capped` says the trade stopped where our knowledge of a pool ends and was
 * still gaining: with more of that pool's ticks it would be bigger.
 */
export function bestTrade(cycle) {
  const estimate = bestInputEstimate(cycle);
  if (!(estimate >= 1) || !Number.isFinite(estimate)) return null;
  let amountIn = BigInt(Math.floor(estimate));
  let out = simulate(cycle, amountIn);
  let tooBig = null;
  if (out === null) {
    // Halve until it fits, then climb back as far as it goes.
    tooBig = amountIn;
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
  let profit = out - amountIn;
  if (cycle.some(({ pool }) => pool.ticks)) {
    // Profit rises and then falls as the trade grows: close in on the top.
    let low = 1n;
    let high = tooBig === null ? amountIn * 4n : amountIn;
    while (tooBig === null && simulate(cycle, high) === null) high = (high + amountIn) / 2n;
    const profitAt = (x) => {
      const got = simulate(cycle, x);
      if (got !== null && got - x > profit) [amountIn, profit] = [x, got - x];
      return got === null ? -x : got - x;
    };
    for (let i = 0; i < 28 && high - low > high >> 12n; i++) {
      const third = (high - low) / 3n;
      if (profitAt(low + third) < profitAt(high - third)) low += third;
      else high -= third;
    }
  }
  if (profit <= 0n) return null;
  // Right under the largest amount that fits: the top of the curve is further on.
  const capped = tooBig !== null && (tooBig - amountIn) * 50n < tooBig;
  return capped ? { amountIn, profit, capped } : { amountIn, profit };
}
