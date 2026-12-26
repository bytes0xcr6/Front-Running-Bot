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
