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
    const calls = [
      { target: multicall, allowFailure: false, callData: encodeFunctionData({ abi: multicallAbi, functionName: "getBlockNumber" }) },
      ...batch.flatMap((target) => FIELDS.map((field) => ({ target, allowFailure: true, callData: SELECTOR[field] }))),
    ];
    const raw = await rpc("eth_call", [
      { to: multicall, data: encodeFunctionData({ abi: multicallAbi, functionName: "aggregate3", args: [calls] }) },
      "latest",
    ]);
    const results = decodeFunctionResult({ abi: multicallAbi, functionName: "aggregate3", data: raw });
    const block = Number(BigInt(results[0].returnData));
    batch.forEach((pool, i) => {
      const got = {};
      FIELDS.forEach((field, j) => {
        const result = results[1 + i * FIELDS.length + j];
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
const WORDS_EACH_SIDE = 1; // bitmap words read around the current price (256 tick spacings each)
const TICK_CALLS = 150; // calls per request, to stay under the reply size public nodes allow

const int = (value) => BigInt.asUintN(256, BigInt(value)).toString(16).padStart(64, "0");

async function aggregate(rpc, multicall, calls) {
  const all = [{ target: multicall, allowFailure: false, callData: encodeFunctionData({ abi: multicallAbi, functionName: "getBlockNumber" }) }, ...calls];
  const raw = await rpc("eth_call", [{ to: multicall, data: encodeFunctionData({ abi: multicallAbi, functionName: "aggregate3", args: [all] }) }, "latest"]);
  const results = decodeFunctionResult({ abi: multicallAbi, functionName: "aggregate3", data: raw });
  return { block: Number(BigInt(results[0].returnData)), results: results.slice(1) };
}

/**
 * Reads where each pool's liquidity changes around its current price, and
 * stores it as `pool.ticks`, which lets math.mjs follow a swap across those
 * points instead of stopping at the first one:
 *
 *   { list: sorted ticks, at: Map tick -> { gross, net }, first, last: the
 *     tick-spacing intervals covered, word: where the window is centred,
 *     block, readUntil: the blocks between which it was read }
 *
 * A pool that does not answer like a Uniswap V3 pool is marked `noTicks`.
 */
export async function loadTicks(rpc, pools, multicall = MULTICALL) {
  const windows = pools.map((pool) => {
    const word = Math.floor(Math.floor(pool.tick / pool.spacing) / 256);
    return { pool, word, words: Array.from({ length: 2 * WORDS_EACH_SIDE + 1 }, (_, i) => word - WORDS_EACH_SIDE + i) };
  });
  // First the bitmaps: which ticks are in use.
  const bitmaps = await aggregate(
    rpc,
    multicall,
    windows.flatMap(({ pool, words }) => words.map((w) => ({ target: pool.address, allowFailure: true, callData: TICK_BITMAP + int(w) }))),
  );
  const wanted = []; // [window, tick]
  windows.forEach((window, i) => {
    window.found = [];
    window.words.forEach((w, j) => {
      const result = bitmaps.results[i * window.words.length + j];
      if (!result.success || result.returnData.length < 66) return (window.failed = true);
      const bits = BigInt(result.returnData.slice(0, 66));
      for (let bit = 0; bit < 256; bit++) {
        if ((bits >> BigInt(bit)) & 1n) window.found.push((w * 256 + bit) * window.pool.spacing);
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
    const { pool, word: centre, words } = window;
    if (window.failed) {
      pool.noTicks = true;
      continue;
    }
    // A position that changed while we were reading may or may not be included: do not trust this reading.
    if (pool.positionsBlock > bitmaps.block) continue;
    pool.ticks = {
      list: window.found, // ascending: words and bits were read in order
      at: window.at ?? new Map(),
      first: words[0] * 256,
      last: words.at(-1) * 256 + 255,
      word: centre,
      block: bitmaps.block,
      readUntil,
    };
  }
}
