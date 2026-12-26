// Reads from the chain what a pool is: its tokens, its fee and its current
// state. One multicall for many pools.
import { concatHex, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, keccak256, parseAbi } from "viem";
import { setV3State } from "./book.mjs";
import { TOPIC } from "./events.mjs";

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
export async function describePools(rpc, addresses, multicall = MULTICALL, v4 = null) {
  const described = new Map();
  // A Uniswap V4 pool is named by its id (32 bytes), not by an address.
  const ids = addresses.filter((address) => address.length === 66);
  if (ids.length > 0) {
    addresses = addresses.filter((address) => address.length !== 66);
    for (const [id, meta] of await describeV4(rpc, ids, multicall, v4)) described.set(id, meta);
  }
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

// ---- Uniswap V4 ----
//
// Every V4 pool lives inside one contract, the PoolManager, which has no
// function to read a pool: it lets anyone read its storage instead
// (`extsload`), and Uniswap's StateLibrary says where each thing is kept.

const EXTSLOAD = "0x1e2eaeaf"; // extsload(bytes32)
const POOL_KEYS = "0x86b6be7d"; // poolKeys(bytes25), on the PositionManager
const POOLS_SLOT = 6n; // where the PoolManager keeps its pools
const LIQUIDITY_OFFSET = 3n;
const TICKS_OFFSET = 4n;
const TICK_BITMAP_OFFSET = 5n;
const SWAP_HOOKS = 0xc0n; // hook address bits: it is called before (bit 7) or after (bit 6) each swap
const HOOK_CHANGES_AMOUNTS = 0xcn; // and it may change what the swap pays (bits 3 and 2)
const FEE_UNITS = 1_000_000n;
const STATE_BATCH = 60; // pools per request, two reads each

const hex32 = (value) => "0x" + BigInt.asUintN(256, BigInt(value)).toString(16).padStart(64, "0");
const KEY_TYPES = [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }];

/** A V4 pool's id: the hash of what it is made of, { currency0, currency1, fee, spacing, hooks }. */
export const v4PoolId = (key) =>
  keccak256(encodeAbiParameters(KEY_TYPES, [key.currency0, key.currency1, Number(key.fee), key.spacing, key.hooks]));

/** Where the PoolManager keeps the pool with this id. */
export const v4StateSlot = (id) => BigInt(keccak256(concatHex([id, hex32(POOLS_SLOT)])));

const slotOf = (key, mapping) => keccak256(concatHex([hex32(key), hex32(mapping)]));
const extsload = (pool, slot) => ({ target: pool.manager, allowFailure: true, callData: EXTSLOAD + hex32(slot).slice(2) });

/**
 * What a V4 pool charges each way, given what its first storage word says: the
 * pool's own fee plus the protocol's, which can differ by direction.
 */
export function v4Fees(slot0) {
  const protocol = (slot0 >> 184n) & 0xffffffn;
  const own = (slot0 >> 208n) & 0xffffffn;
  const total = (part) => part + own - (part * own) / FEE_UNITS;
  return { fee: total(protocol & 0xfffn), feeBack: total(protocol >> 12n) };
}

/**
 * Describes V4 pools by id. `v4` is { manager, positions, native, keys }: the
 * chain's PoolManager, its PositionManager (which remembers what each pool it
 * has served is made of), the wrapped native token, and the pools already
 * known from their Initialize event (a Map from id).
 *
 * A pool is left out (null) when its hook can change what a swap pays, or when
 * its fee is decided swap by swap: neither can be priced from here. A pool
 * whose hook only watches the swaps is traded, marked `hooked`.
 * Pools that trade the native coin itself are entered under its wrapped
 * token, marked `native`: the contract wraps and unwraps on the way.
 */
async function describeV4(rpc, ids, multicall, v4) {
  const described = new Map(ids.map((id) => [id, null]));
  if (!v4?.manager) return described;
  const manager = v4.manager.toLowerCase();
  const keys = new Map();
  const asked = [];
  for (const id of ids) {
    const key = v4.keys?.get(id);
    if (key && v4PoolId(key) === id) keys.set(id, key);
    else asked.push(id);
  }
  if (v4.positions) {
    for (let at = 0; at < asked.length; at += TICK_CALLS) {
      const batch = asked.slice(at, at + TICK_CALLS);
      // The PositionManager knows a pool by the first 25 bytes of its id.
      const calls = batch.map((id) => ({ target: v4.positions, allowFailure: true, callData: POOL_KEYS + id.slice(2, 52).padEnd(64, "0") }));
      const { results } = await aggregate(rpc, multicall, calls);
      batch.forEach((id, i) => {
        const data = results[i].success ? results[i].returnData : "";
        if (data.length < 2 + 5 * 64) return;
        const key = keyOf(address(data), "0x" + data.slice(90, 130), word(data, 2), word(data, 3), "0x" + data.slice(282, 322));
        if (v4PoolId(key) === id) keys.set(id, key);
      });
    }
  }
  for (const id of asked) {
    if (!keys.has(id)) {
      const key = await keyFromLogs(rpc, v4, manager, id);
      if (key) keys.set(id, key);
    }
  }
  const known = [...keys.keys()];
  for (let at = 0; at < known.length; at += STATE_BATCH) {
    const batch = known.slice(at, at + STATE_BATCH).map((id) => ({ id, manager, stateSlot: v4StateSlot(id) }));
    const calls = batch.flatMap((pool) => [extsload(pool, pool.stateSlot), extsload(pool, pool.stateSlot + LIQUIDITY_OFFSET)]);
    const { block, results } = await aggregate(rpc, multicall, calls, 2);
    batch.forEach(({ id, stateSlot }, i) => {
      const [slot0, liquidity] = [results[2 * i], results[2 * i + 1]].map((r) => (r.success ? word(r.returnData, 0) : null));
      if (slot0 === null || liquidity === null) return;
      described.set(id, describeV4Pool(keys.get(id), manager, stateSlot, slot0, liquidity, block, v4.native));
    });
  }
  return described;
}

const keyOf = (currency0, currency1, fee, spacing, hooks) => ({ currency0, currency1, fee, spacing: Number(BigInt.asIntN(24, spacing)), hooks });
const NATIVE = "0x0000000000000000000000000000000000000000";

function describeV4Pool(key, manager, stateSlot, slot0, liquidity, block, native) {
  const sqrtPrice = slot0 & ((1n << 160n) - 1n);
  const hooks = BigInt(key.hooks);
  if (sqrtPrice === 0n || key.spacing <= 0 || key.fee >= FEE_UNITS) return null; // not created, or a fee decided swap by swap
  if (hooks & HOOK_CHANGES_AMOUNTS) return null;
  const isNative = key.currency0 === NATIVE;
  if (isNative && !native) return null;
  const meta = {
    token0: isNative ? native.toLowerCase() : key.currency0,
    token1: key.currency1,
    factory: manager,
    block,
    v3: true, // priced and followed exactly like a V3 pool
    v4: true,
    manager,
    hooks: key.hooks,
    keyFee: key.fee,
    spacing: key.spacing,
    native: isNative,
    hooked: (hooks & SWAP_HOOKS) !== 0n,
    stateSlot,
  };
  if (meta.token0 === meta.token1) return null; // the native coin against its own wrapped token
  const { fee, feeBack } = v4Fees(slot0);
  if (fee >= FEE_UNITS || feeBack >= FEE_UNITS) return null;
  meta.fee = fee;
  meta.feeBack = feeBack === fee ? undefined : feeBack;
  setV3State(meta, sqrtPrice, Number(BigInt.asIntN(24, slot0 >> 160n)), liquidity);
  return meta;
}

/**
 * What a pool is made of, from the event of its creation. Only nodes that
 * search their whole history at once can answer; one that has refused three
 * times is not asked again.
 */
async function keyFromLogs(rpc, v4, manager, id) {
  if (v4.logsRefused >= 3) return null;
  try {
    const logs = await rpc("eth_getLogs", [{ address: manager, topics: [TOPIC.v4Initialize, id], fromBlock: "0x0", toBlock: "latest" }]);
    v4.logsRefused = 0;
    const [log] = logs;
    if (!log) return null;
    const d = log.data;
    const key = keyOf("0x" + log.topics[2].slice(26), "0x" + log.topics[3].slice(26), word(d, 0), word(d, 1), "0x" + d.slice(154, 194));
    return v4PoolId(key) === id ? key : null;
  } catch {
    v4.logsRefused = (v4.logsRefused ?? 0) + 1;
    return null;
  }
}

// ---- Ticks of V3 style pools ----

const TICK_BITMAP = "0x5339c296"; // tickBitmap(int16)
const TICKS = "0xf30dba93"; // ticks(int24): liquidityGross, liquidityNet, ...
const REACH_TICKS = 300; // how far each side of the price to read: 300 ticks are about 3% in price
const MIN_REACH = 3; // and never fewer than this many tick spacings
export const MAX_WIDEN = 8; // a pool that a paying trade pushes past the window is read up to this many times further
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
    const reach = Math.max(MIN_REACH, Math.ceil((REACH_TICKS * (pool.widen ?? 1)) / pool.spacing));
    const [first, last] = [centre - reach, centre + reach + 1];
    const from = Math.floor(first / 256);
    const to = Math.floor(last / 256);
    return { pool, centre, reach, first, last, words: Array.from({ length: to - from + 1 }, (_, i) => from + i) };
  });
  // First the bitmaps: which ticks are in use.
  const bitmaps = await aggregate(
    rpc,
    multicall,
    windows.flatMap(({ pool, words }) =>
      words.map((w) =>
        pool.v4
          ? extsload(pool, slotOf(w, pool.stateSlot + TICK_BITMAP_OFFSET))
          : { target: pool.address, allowFailure: true, callData: TICK_BITMAP + int(w) },
      ),
    ),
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
      batch.map(([{ pool }, tick]) =>
        pool.v4 ? extsload(pool, slotOf(tick, pool.stateSlot + TICKS_OFFSET)) : { target: pool.address, allowFailure: true, callData: TICKS + int(tick) },
      ),
    );
    readUntil = Math.max(readUntil, block);
    batch.forEach(([window, tick], i) => {
      const data = results[i].success ? results[i].returnData : "";
      if (window.pool.v4) {
        // One word holds both: the net change in its upper half, the gross liquidity in its lower.
        if (data.length < 66) return (window.failed = true);
        const both = word(data, 0);
        (window.at ??= new Map()).set(tick, { gross: BigInt.asUintN(128, both), net: BigInt.asIntN(128, both >> 128n) });
        return;
      }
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
 * market, from one block to the next. Returns [pool, fee, feeBack] for each
 * pool whose fee is not the one we had (`feeBack` only for V4 pools, which can
 * charge differently each way), and notes on every pool when it was read. The
 * answer must be as of `atLeastBlock` or later.
 */
export async function readFees(rpc, pools, multicall = MULTICALL, atLeastBlock = 0) {
  const changes = [];
  for (let from = 0; from < pools.length; from += TICK_CALLS) {
    const batch = pools.slice(from, from + TICK_CALLS);
    const calls = batch.map((pool) => (pool.v4 ? extsload(pool, pool.stateSlot) : { target: pool.address, allowFailure: true, callData: FEE }));
    // A node that is a block behind would answer with yesterday's fee: give it a moment to catch up.
    let answer = await aggregate(rpc, multicall, calls);
    for (let tries = 1; answer.block < atLeastBlock && tries < 5; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      answer = await aggregate(rpc, multicall, calls);
    }
    const { results } = answer;
    const now = Date.now();
    batch.forEach((pool, i) => {
      const read = results[i].success ? word(results[i].returnData, 0) : null;
      if (read === null) return;
      pool.feeReadAt = now;
      if (pool.v4) {
        const { fee, feeBack } = v4Fees(read);
        if (fee !== pool.fee || feeBack !== (pool.feeBack ?? pool.fee)) changes.push([pool, fee, feeBack]);
      } else if (read !== pool.fee) changes.push([pool, read]);
    });
  }
  return changes;
}
