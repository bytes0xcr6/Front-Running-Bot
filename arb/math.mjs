// Exact pool math, in integers, mirroring what the pools compute on chain.
// Fees are in millionths (3000 = 0.3%).

/** A fee of 100%, in the unit fees are kept in. */
export const FEE_UNITS = 1_000_000n;
const Q96 = 1n << 96n;
const MAX_UINT256 = (1n << 256n) - 1n;

// ---- Uniswap V2 style: constant product ----

/** What a V2 style pair pays out for `amountIn`, rounded as the pair itself rounds. */
export function v2Out(amountIn, reserveIn, reserveOut, fee) {
  const lessFee = amountIn * (FEE_UNITS - fee);
  return (lessFee * reserveOut) / (reserveIn * FEE_UNITS + lessFee);
}

// Swaps smaller than this (in the token's smallest unit, on either side) say
// nothing reliable about the fee: pools round the fee down, to zero on dust.
const FEE_SAMPLE_MIN = 1_000_000n;
const FEE_MARGIN = 2n; // millionths added on top, to stay on the safe side of rounding

/**
 * The fee a V2 style pool must be charging, at most, given one of its swaps:
 * the pool would have rejected the swap if its fee were higher. Reserves are
 * the ones the pool reported right after the swap. Returns millionths, or
 * null when the swap is too small or too odd to tell.
 *
 * `feeLeavesPool` is for Solidly style pairs (Aerodrome, Velodrome), which
 * send the fee away instead of keeping it in the reserves.
 */
export function v2ImpliedFee(amountIn, amountOut, reserveInAfter, reserveOutAfter, feeLeavesPool = false) {
  if (amountIn < FEE_SAMPLE_MIN || amountOut < FEE_SAMPLE_MIN) return null;
  // The share of the input that must have counted towards the price, at least.
  const kept = feeLeavesPool
    ? (amountOut * reserveInAfter * FEE_UNITS) / (amountIn * (reserveOutAfter + amountOut))
    : reserveInAfter > amountIn
      ? (amountOut * (reserveInAfter - amountIn) * FEE_UNITS) / (amountIn * reserveOutAfter)
      : FEE_UNITS + 1n;
  if (kept > FEE_UNITS) return null; // more came out than a fee-less pool allows: not a plain swap
  const fee = FEE_UNITS - kept + FEE_MARGIN;
  return fee < FEE_UNITS ? fee : null;
}

// ---- Uniswap V3 style: concentrated liquidity ----

const mulDivUp = (a, b, d) => (a * b + d - 1n) / d;
const divUp = (a, d) => (a + d - 1n) / d;

const TICK_FACTORS = [
  0xfffcb933bd6fad37aa2d162d1a594001n, 0xfff97272373d413259a46990580e213an, 0xfff2e50f5f656932ef12357cf3c7fdccn,
  0xffe5caca7e10e4e61c3624eaa0941cd0n, 0xffcb9843d60f6159c9db58835c926644n, 0xff973b41fa98c081472e6896dfb254c0n,
  0xff2ea16466c96a3843ec78b326b52861n, 0xfe5dee046a99a2a811c461f1969c3053n, 0xfcbe86c7900a88aedcffc83b479aa3a4n,
  0xf987a7253ac413176f2b074cf7815e54n, 0xf3392b0822b70005940c7a398e4b70f3n, 0xe7159475a2c29b7443b29c7fa6e889d9n,
  0xd097f3bdfd2022b8845ad8f792aa5825n, 0xa9f746462d870fdf8a65dc1f90e061e5n, 0x70d869a156d2a1b890bb3df62baf32f7n,
  0x31be135f97d08fd981231505542fcfa6n, 0x9aa508b5b7a84e1c677de54f3e99bc9n, 0x5d6af8dedb81196699c329225ee604n,
  0x2216e584f5fa1ea926041bedfe98n, 0x48a170391f7dc42444e8fa2n,
];

/** TickMath.getSqrtRatioAtTick: sqrt(1.0001^tick) as a Q64.96 number. */
export function sqrtPriceAtTick(tick) {
  let abs = tick < 0 ? -tick : tick;
  let ratio = 1n << 128n;
  for (let i = 0; abs !== 0; i++, abs >>= 1) {
    if (abs & 1) ratio = (ratio * TICK_FACTORS[i]) >> 128n;
  }
  if (tick > 0) ratio = MAX_UINT256 / ratio;
  return (ratio >> 32n) + (ratio % (1n << 32n) === 0n ? 0n : 1n);
}

const amount0Delta = (lo, hi, liquidity, roundUp) =>
  roundUp
    ? divUp(mulDivUp(liquidity << 96n, hi - lo, hi), lo)
    : ((liquidity << 96n) * (hi - lo)) / hi / lo;

const amount1Delta = (lo, hi, liquidity, roundUp) =>
  roundUp ? mulDivUp(liquidity, hi - lo, Q96) : (liquidity * (hi - lo)) / Q96;

// Square-root prices of the ticks swaps stop at, remembered: computing one takes ~20 multiplications.
/**
 * The fee a V3 style pool charged for one swap, in millionths, from the price it had
 * before and after and the liquidity it traded with (the swap must not have crossed a
 * tick). Moving the price from `before` to `after` takes an exact amount of the token
 * going in: whatever the trader paid on top of that was the fee. Never lower than the
 * fee really charged, and exact when the swap is large (rounding can add up to three
 * units to the difference). Null when the swap is too small or does not add up.
 */
export function v3ImpliedFee(before, after, liquidity, amountIn, zeroForOne) {
  if (amountIn < FEE_SAMPLE_MIN || liquidity <= 0n) return null;
  if (zeroForOne ? after >= before : after <= before) return null;
  const moved = zeroForOne ? amount0Delta(after, before, liquidity, true) : amount1Delta(before, after, liquidity, true);
  if (moved <= 0n || moved > amountIn) return null;
  const fee = ((amountIn - moved) * FEE_UNITS) / amountIn;
  return fee < MAX_IMPLIED_FEE ? fee : null;
}
const MAX_IMPLIED_FEE = 200_000n; // 20%: more than any pool charges, so the swap was not what it seemed

const sqrtPrices = new Map();
function sqrtPriceAt(tick) {
  let price = sqrtPrices.get(tick);
  if (price === undefined) {
    if (sqrtPrices.size > 200_000) sqrtPrices.clear();
    sqrtPrices.set(tick, (price = sqrtPriceAtTick(tick)));
  }
  return price;
}

/** Index of the last element of the sorted `list` that is <= value, or -1. */
export function lastAtOrBelow(list, value) {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (list[middle] <= value) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

const WORD = 256; // a pool keeps its initialised ticks in bitmap words of 256, and swaps also stop at word ends
const MAX_STEPS = 60;

/**
 * Exact-input swap on a V3 style pool, step by step like the pool itself
 * (Uniswap's SwapMath and its swap loop). Returns { out, sqrtPrice }, or null
 * when the swap would go further than what we know about the pool.
 *
 * What we know: always the current tick-spacing interval. If the pool's ticks
 * have been loaded (`pool.ticks`, see loader.mjs), every tick from
 * `ticks.first` to `ticks.last` (counted in tick spacings), so the swap may
 * cross ticks where liquidity changes. A swap that runs out of known ground
 * marks the pool with `wantsTicks`.
 */
export function v3Swap(pool, zeroForOne, amountIn) {
  const { spacing, ticks } = pool;
  const fee = zeroForOne || pool.feeBack === undefined ? pool.fee : pool.feeBack; // only V4 pools have two

  let { sqrtPrice, liquidity, tick } = pool;
  let remaining = amountIn;
  let out = 0n;
  for (let step = 0; step < MAX_STEPS; step++) {
    // Where this step stops at the latest: the next initialised tick, or the end of the bitmap word.
    const interval = Math.floor(tick / spacing);
    let next;
    let crossed = null;
    let blind = !ticks; // true when we do not know what lies beyond this step's stop
    if (!ticks) {
      next = (zeroForOne ? interval : interval + 1) * spacing; // the end of the only interval we know
    } else if (zeroForOne) {
      const edge = ticks.first * spacing; // the lowest tick we know about
      if (interval * spacing < edge) break;
      next = Math.floor(interval / WORD) * WORD * spacing;
      const i = lastAtOrBelow(ticks.list, interval * spacing);
      if (i >= 0 && ticks.list[i] >= next) crossed = ticks.at.get((next = ticks.list[i]));
      // A swap that ends before the edge is the same wherever the pool would have stopped.
      if (next < edge) [next, crossed, blind] = [edge, null, true];
    } else {
      const edge = ticks.last * spacing; // the highest tick we know about
      if ((interval + 1) * spacing > edge) break;
      next = (Math.floor((interval + 1) / WORD) * WORD + WORD - 1) * spacing;
      const i = lastAtOrBelow(ticks.list, (interval + 1) * spacing - 1) + 1;
      if (i < ticks.list.length && ticks.list[i] <= next) crossed = ticks.at.get((next = ticks.list[i]));
      if (next > edge) [next, crossed, blind] = [edge, null, true];
    }
    const target = sqrtPriceAt(next);
    const lessFee = (remaining * (FEE_UNITS - fee)) / FEE_UNITS;
    const toTarget = zeroForOne ? amount0Delta(target, sqrtPrice, liquidity, true) : amount1Delta(sqrtPrice, target, liquidity, true);

    if (lessFee < toTarget) {
      // The swap ends inside this step.
      if (zeroForOne) {
        const numerator = liquidity << 96n;
        const product = lessFee * sqrtPrice;
        const end =
          product <= MAX_UINT256
            ? mulDivUp(numerator, sqrtPrice, numerator + product)
            : divUp(numerator, numerator / sqrtPrice + lessFee);
        return { out: out + amount1Delta(end, sqrtPrice, liquidity, false), sqrtPrice: end };
      }
      const end = sqrtPrice + (lessFee << 96n) / liquidity;
      return { out: out + amount0Delta(sqrtPrice, end, liquidity, false), sqrtPrice: end };
    }

    // The swap reaches the stop and carries on beyond it, if we know what is there.
    if (blind) break;
    out += zeroForOne ? amount1Delta(target, sqrtPrice, liquidity, false) : amount0Delta(sqrtPrice, target, liquidity, false);
    remaining -= toTarget + mulDivUp(toTarget, fee, FEE_UNITS - fee);
    sqrtPrice = target;
    if (crossed) liquidity += zeroForOne ? -crossed.net : crossed.net;
    tick = zeroForOne ? next - 1 : next;
    if (remaining <= 0n) return { out, sqrtPrice };
  }
  pool.wantsTicks = true;
  return null;
}

/**
 * How much a V3 pool whose ticks are not loaded can take in one direction,
 * after its fee, before the swap leaves the one interval we know: `v3Swap`
 * gives up from this amount on. In floating point, and remembered on the
 * pool until its price, tick or liquidity changes.
 */
export function v3Room(pool, zeroForOne) {
  const { sqrtPrice, liquidity, tick } = pool;
  if (pool.roomSqrtPrice !== sqrtPrice || pool.roomLiquidity !== liquidity || pool.roomTick !== tick) {
    const start = Math.floor(tick / pool.spacing) * pool.spacing; // where the current interval starts
    pool.room0 = Number(amount0Delta(sqrtPriceAt(start), sqrtPrice, liquidity, true));
    pool.room1 = Number(amount1Delta(sqrtPrice, sqrtPriceAt(start + pool.spacing), liquidity, true));
    pool.roomSqrtPrice = sqrtPrice;
    pool.roomLiquidity = liquidity;
    pool.roomTick = tick;
  }
  return zeroForOne ? pool.room0 : pool.room1;
}

// ---- Both kinds ----

/**
 * The share of a swap's input that is left after the pool's fee, in floating
 * point (0.997 for a fee of 0.3%). Remembered on the pool for as long as its
 * fee stays the same: turning a big integer into a number is slow, and this
 * is asked millions of times per block.
 */
export function feeKeep(pool) {
  if (pool.keepOfFee !== pool.fee || pool.keep === undefined) {
    pool.keepOfFee = pool.fee;
    // With one fee each way (V4), the lower: an estimate must never fall short of the exact figure.
    const fee = pool.feeBack !== undefined && pool.feeBack < pool.fee ? pool.feeBack : pool.fee;
    pool.keep = 1 - Number(fee) / Number(FEE_UNITS);
  }
  return pool.keep;
}

/** Output of swapping `amountIn` through `pool`, or null if we cannot tell. */
export function swapOut(pool, zeroForOne, amountIn) {
  if (pool.v3) return v3Swap(pool, zeroForOne, amountIn)?.out ?? null;
  const [reserveIn, reserveOut] = zeroForOne ? [pool.reserve0, pool.reserve1] : [pool.reserve1, pool.reserve0];
  if (reserveIn === 0n || reserveOut === 0n) return null;
  return v2Out(amountIn, reserveIn, reserveOut, pool.fee);
}

/**
 * The pool as a plain constant-product pool, in floating point: how much it
 * holds of the token going in and of the token coming out. For V3 these are
 * the "virtual" reserves of the current interval. Good enough to rank and to
 * size; the exact functions above have the last word.
 */
export function floatReserves(pool, zeroForOne) {
  let r0, r1;
  if (pool.v3) {
    const sqrt = Number(pool.sqrtPrice) / 2 ** 96;
    const liquidity = Number(pool.liquidity);
    r0 = liquidity / sqrt;
    r1 = liquidity * sqrt;
  } else {
    r0 = Number(pool.reserve0);
    r1 = Number(pool.reserve1);
  }
  return zeroForOne ? [r0, r1] : [r1, r0];
}
