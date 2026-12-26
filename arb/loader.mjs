// Reads from the chain what a pool is: its tokens, its fee and its current
// state. One multicall for many pools.
import { decodeFunctionResult, encodeFunctionData, parseAbi } from "viem";
import { setV3State } from "./book.mjs";

const MULTICALL = "0xcA11bde05977b3631167028862bE2a173976CA11";
const multicallAbi = parseAbi([
  "struct Call { address target; bool allowFailure; bytes callData; }",
  "struct Result { bool success; bytes returnData; }",
  "function aggregate3(Call[] calls) view returns (Result[])",
  "function getBlockNumber() view returns (uint256)",
]);

// Function selectors, called raw so that forks with slightly different return
// types still decode.
const SELECTOR = {
  token0: "0x0dfe1681",
  token1: "0xd21220a7",
  factory: "0xc45a0155",
  fee: "0xddca3f43",
  tickSpacing: "0xd0c93a7c",
  stable: "0x22be3de1",
  getReserves: "0x0902f1ac",
  slot0: "0x3850c7bd",
  liquidity: "0x1a686502",
};
const FIELDS = Object.keys(SELECTOR);
const BATCH = 40;

const word = (data, i) => (data.length >= 2 + (i + 1) * 64 ? BigInt("0x" + data.slice(2 + i * 64, 66 + i * 64)) : null);
const address = (data) => (data.length >= 66 ? "0x" + data.slice(26, 66) : null);

/**
 * Describes each address: a Map from address to what Book.add expects, or to
 * null when the address is not a pool we can trade (unknown kind, a stable
 * curve, a dynamic-fee design we cannot price).
 */
export async function describePools(rpc, addresses, multicall = MULTICALL) {
  const described = new Map();
  // Small batches: some public nodes cap the size of a reply.
  for (let at = 0; at < addresses.length; at += BATCH) {
    const batch = addresses.slice(at, at + BATCH);
    const calls = batch.flatMap((target) => FIELDS.map((field) => ({ target, allowFailure: true, callData: SELECTOR[field] })));
    const { block, results } = await aggregate(rpc, multicall, calls, FIELDS.length);
    batch.forEach((pool, i) => {
      const got = {};
      FIELDS.forEach((field, j) => {
        const result = results[i * FIELDS.length + j];
        got[field] = result.success && result.returnData.length >= 66 ? result.returnData : null;
      });
      described.set(pool, describe(got, block));
    });
  }
  return described;
}

function describe(got, block) {
  if (!got.token0 || !got.token1) return null;
  const meta = {
    token0: address(got.token0),
    token1: address(got.token1),
    factory: got.factory ? address(got.factory) : null,
    block,
  };
  if (meta.token0 === meta.token1) return null;

  if (got.slot0 && got.liquidity && got.tickSpacing) {
    if (!got.fee) return null; // V3-like without a fixed fee() (Algebra): cannot price it
    meta.v3 = true;
    meta.fee = word(got.fee, 0);
    meta.spacing = Number(BigInt.asIntN(24, word(got.tickSpacing, 0)));
    if (meta.spacing <= 0 || meta.fee >= 1_000_000n) return null;
    setV3State(meta, word(got.slot0, 0), Number(BigInt.asIntN(24, word(got.slot0, 1))), word(got.liquidity, 0));
    return meta;
  }
  if (got.getReserves && word(got.getReserves, 1) !== null) {
    if (got.stable && word(got.stable, 0) === 1n) return null; // Solidly stable curve: not constant product
    meta.v3 = false;
    meta.fee = null; // learned from the pair's own swaps
    meta.reserve0 = word(got.getReserves, 0);
    meta.reserve1 = word(got.getReserves, 1);
    meta.float0 = Number(meta.reserve0);
    meta.float1 = Number(meta.reserve1);
    return meta;
  }
  return null;
}

// ---- Ticks of V3 style pools ----

const TICK_BITMAP = "0x5339c296"; // tickBitmap(int16)
const TICKS = "0xf30dba93"; // ticks(int24): liquidityGross, liquidityNet, ...
const REACH_TICKS = 300; // how far each side of the price to read: 300 ticks are about 3% in price
const MIN_REACH = 3; // and never fewer than this many tick spacings
const TICK_CALLS = 150; // calls per request, to stay under the reply size public nodes allow

const int = (value) => BigInt.asUintN(256, BigInt(value)).toString(16).padStart(64, "0");

const TOO_MUCH_GAS = /out of gas|gas limit|exceeds provider limit|gas exceeds/i;
const FAILED = { success: false, returnData: "0x" };

/**
 * Many reads in one request. Returns { block, results }, one result per call.
 * Some chains give a request little gas (Monad), and one contract that burns
 * all it is given can sink the whole request: when the node says the request
 * ran out of gas it is asked again in two halves, down to `unit` calls (those
 * that belong together), which then count as failed.
 */
async function aggregate(rpc, multicall, calls, unit = 1) {
  const all = [{ target: multicall, allowFailure: false, callData: encodeFunctionData({ abi: multicallAbi, functionName: "getBlockNumber" }) }, ...calls];
  let raw;
  try {
    raw = await rpc("eth_call", [{ to: multicall, data: encodeFunctionData({ abi: multicallAbi, functionName: "aggregate3", args: [all] }) }, "latest"]);
  } catch (error) {
    if (!TOO_MUCH_GAS.test(error.message)) throw error;
    if (calls.length <= unit) return { block: Number(await rpc("eth_blockNumber")), results: calls.map(() => FAILED) };
    const half = Math.ceil(calls.length / unit / 2) * unit;
    const first = await aggregate(rpc, multicall, calls.slice(0, half), unit);
    const second = await aggregate(rpc, multicall, calls.slice(half), unit);
    return { block: Math.min(first.block, second.block), results: [...first.results, ...second.results] };
  }
  const results = decodeFunctionResult({ abi: multicallAbi, functionName: "aggregate3", data: raw });
  return { block: Number(BigInt(results[0].returnData)), results: results.slice(1) };
}

/**
 * Reads where each pool's liquidity changes around its current price, and
 * stores it as `pool.ticks`, which lets math.mjs follow a swap across those
 * points instead of stopping at the first one:
 *
 *   { list: sorted ticks, at: Map tick -> { gross, net }, first, last: the
 *     range of ticks known, counted in tick spacings, centre, reach: where the window is
 *     centred and how far it was meant to reach each side, block, readUntil:
 *     the blocks between which it was read }
 *
 * A pool that does not answer like a Uniswap V3 pool is marked `noTicks`.
 */
export async function loadTicks(rpc, pools, multicall = MULTICALL) {
  const windows = pools.map((pool) => {
    // The pool keeps one bit per interval, in words of 256: read the words that cover the reach.
    const centre = Math.floor(pool.tick / pool.spacing);
    const reach = Math.max(MIN_REACH, Math.ceil(REACH_TICKS / pool.spacing));
    const [first, last] = [centre - reach, centre + reach + 1];
    const from = Math.floor(first / 256);
    const to = Math.floor(last / 256);
    return { pool, centre, reach, first, last, words: Array.from({ length: to - from + 1 }, (_, i) => from + i) };
  });
  // First the bitmaps: which ticks are in use.
  const bitmaps = await aggregate(
    rpc,
    multicall,
    windows.flatMap(({ pool, words }) => words.map((w) => ({ target: pool.address, allowFailure: true, callData: TICK_BITMAP + int(w) }))),
  );
  const wanted = []; // [window, tick]
  let next = 0; // position of the next answer
  windows.forEach((window) => {
    window.found = [];
    window.words.forEach((w) => {
      const result = bitmaps.results[next++];
      if (!result.success || result.returnData.length < 66) return (window.failed = true);
      const bits = BigInt(result.returnData.slice(0, 66));
      for (let bit = 0; bit < 256; bit++) {
        const index = w * 256 + bit;
        if (index >= window.first && index <= window.last && (bits >> BigInt(bit)) & 1n) window.found.push(index * window.pool.spacing);
      }
    });
    if (!window.failed) for (const tick of window.found) wanted.push([window, tick]);
  });
  // Then what happens to the liquidity at each of them.
  let readUntil = bitmaps.block;
  for (let from = 0; from < wanted.length; from += TICK_CALLS) {
    const batch = wanted.slice(from, from + TICK_CALLS);
    const { block, results } = await aggregate(
      rpc,
      multicall,
      batch.map(([{ pool }, tick]) => ({ target: pool.address, allowFailure: true, callData: TICKS + int(tick) })),
    );
    readUntil = Math.max(readUntil, block);
    batch.forEach(([window, tick], i) => {
      const data = results[i].success ? results[i].returnData : "";
      if (data.length < 130) return (window.failed = true);
      (window.at ??= new Map()).set(tick, { gross: word(data, 0), net: BigInt.asIntN(128, word(data, 1)) });
    });
  }
  for (const window of windows) {
    const { pool, centre, reach, first, last } = window;
    if (window.failed) {
      pool.noTicks = true;
      continue;
    }
    // A position that changed while we were reading may or may not be included: do not trust this reading.
    if (pool.positionsBlock > bitmaps.block) continue;
    pool.ticks = {
      list: window.found, // ascending: words and bits were read in order
      at: window.at ?? new Map(),
      first,
      last,
      centre,
      reach,
      block: bitmaps.block,
      readUntil,
    };
  }
}

// ---- Fees of V3 style pools ----

const FEE = "0xddca3f43"; // fee()

/**
 * Reads the current fee of these V3 style pools. On Uniswap V3 a pool's fee
 * never changes, but on others (Aerodrome Slipstream) it moves with the
 * market, from one block to the next. Returns [pool, fee] for each pool whose
 * fee is not the one we had, and notes on every pool when it was read. The
 * answer must be as of `atLeastBlock` or later.
 */
export async function readFees(rpc, pools, multicall = MULTICALL, atLeastBlock = 0) {
  const changes = [];
  for (let from = 0; from < pools.length; from += TICK_CALLS) {
    const batch = pools.slice(from, from + TICK_CALLS);
    const calls = batch.map((pool) => ({ target: pool.address, allowFailure: true, callData: FEE }));
    // A node that is a block behind would answer with yesterday's fee: give it a moment to catch up.
    let answer = await aggregate(rpc, multicall, calls);
    for (let tries = 1; answer.block < atLeastBlock && tries < 5; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      answer = await aggregate(rpc, multicall, calls);
    }
    const { results } = answer;
    const now = Date.now();
    batch.forEach((pool, i) => {
      const fee = results[i].success ? word(results[i].returnData, 0) : null;
      if (fee === null) return;
      pool.feeReadAt = now;
      if (fee !== pool.fee) changes.push([pool, fee]);
    });
  }
  return changes;
}
