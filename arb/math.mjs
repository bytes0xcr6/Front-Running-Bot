// Exact pool math, in integers, mirroring what the pools compute on chain.
// Fees are in millionths (3000 = 0.3%).

export const FEE_UNITS = 1_000_000n;
const Q96 = 1n << 96n;
const MAX_UINT256 = (1n << 256n) - 1n;

// ---- Uniswap V2 style: constant product ----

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
 * the ones before the swap. Returns millionths, or null when the swap is too
 * small or too odd to tell.
 */
export function v2ImpliedFee(amountIn, amountOut, reserveInBefore, reserveOutBefore) {
  if (amountIn < FEE_SAMPLE_MIN || amountOut < FEE_SAMPLE_MIN || amountOut >= reserveOutBefore) return null;
  const kept = (amountOut * reserveInBefore * FEE_UNITS) / (amountIn * (reserveOutBefore - amountOut));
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

/**
 * The prices at the two ends of the pool's current tick-spacing interval.
 * Liquidity can only change at those ends, so inside it the math is exact.
 */
export function v3Bounds(pool) {
  const lower = Math.floor(pool.tick / pool.spacing) * pool.spacing;
  return [sqrtPriceAtTick(lower), sqrtPriceAtTick(lower + pool.spacing)];
}

/**
 * Exact-input swap on a V3 style pool, as long as the price stays inside the
 * current tick-spacing interval. Returns { out, sqrtPrice } or null when the
 * swap would reach the end of the interval (we do not know the liquidity
 * beyond it, so we do not trade that far).
 */
export function v3Swap(pool, zeroForOne, amountIn) {
  const { sqrtPrice, liquidity } = pool;
  if (liquidity === 0n) return null;
  const [lower, upper] = pool.bounds ?? (pool.bounds = v3Bounds(pool));
  const lessFee = (amountIn * (FEE_UNITS - pool.fee)) / FEE_UNITS;
  if (zeroForOne) {
    if (sqrtPrice <= lower || lessFee >= amount0Delta(lower, sqrtPrice, liquidity, true)) return null;
    const numerator = liquidity << 96n;
    const product = lessFee * sqrtPrice;
    const next =
      product <= MAX_UINT256
        ? mulDivUp(numerator, sqrtPrice, numerator + product)
        : divUp(numerator, numerator / sqrtPrice + lessFee);
    return { out: amount1Delta(next, sqrtPrice, liquidity, false), sqrtPrice: next };
  }
  if (sqrtPrice >= upper || lessFee >= amount1Delta(sqrtPrice, upper, liquidity, true)) return null;
  const next = sqrtPrice + (lessFee << 96n) / liquidity;
  return { out: amount0Delta(sqrtPrice, next, liquidity, false), sqrtPrice: next };
}

// ---- Both kinds ----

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
