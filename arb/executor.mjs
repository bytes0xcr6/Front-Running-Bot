// Talks to the ArbExecutor contract: builds the call, simulates it, sends it.
import { readFileSync } from "node:fs";
import { concatHex, decodeAbiParameters, decodeErrorResult, decodeFunctionResult, encodeFunctionData, numberToHex, padHex } from "viem";

export const artifact = JSON.parse(readFileSync(new URL("./ArbExecutor.json", import.meta.url), "utf8"));

/** The 44 bytes per hop that ArbExecutor.execute expects. */
export function encodePath(cycle) {
  return concatHex(
    cycle.flatMap(({ pool, zeroForOne }) => [
      pool.address,
      zeroForOne ? pool.token0 : pool.token1,
      numberToHex((zeroForOne ? 1 : 0) | (pool.v3 ? 2 : 0), { size: 1 }),
      numberToHex(pool.v3 ? 0n : pool.fee, { size: 3 }),
    ]),
  );
}

export const executeData = (cycle, amountIn, minProfit) =>
  encodeFunctionData({ abi: artifact.abi, functionName: "execute", args: [encodePath(cycle), amountIn, minProfit] });

/**
 * The contract's code as it would be once deployed with this owner. Lets the
 * bot rehearse trades on a node before any contract exists (dry run).
 */
export function codeFor(owner) {
  const address = padHex(owner, { size: 32 }).slice(2).toLowerCase();
  let code = artifact.deployedBytecode.slice(2);
  for (const offset of artifact.ownerOffsets) {
    code = code.slice(0, offset * 2) + address + code.slice(offset * 2 + 64);
  }
  return "0x" + code;
}

const ERROR_STRING = "0x08c379a0"; // Error(string), what require() reverts with

const revertReason = (error) => {
  const data = error?.data ?? error?.cause?.data ?? error?.cause?.cause?.data;
  if (typeof data === "string" && data.length >= 10) {
    try {
      if (data.startsWith(ERROR_STRING)) return decodeAbiParameters([{ type: "string" }], "0x" + data.slice(10))[0].slice(0, 80);
      return decodeErrorResult({ abi: artifact.abi, data }).errorName;
    } catch {}
  }
  return (error?.shortMessage ?? error?.message ?? String(error)).split("\n")[0].slice(0, 160);
};

/**
 * Runs the trade on the node without sending it. Returns { profit, gas } with
 * the exact profit the contract would make right now, or { error }.
 *
 * `rpc(method, params)` is a JSON-RPC caller. With `pretend`, the node is told
 * to act as if the contract were deployed at `executor` (state override).
 * `block` rehearses against an earlier block instead of the newest one.
 */
export async function rehearse(rpc, { executor, from, pretend }, cycle, amountIn, { withGas = true, block = "latest" } = {}) {
  const call = { from, to: executor, data: executeData(cycle, amountIn, 0n) };
  const override = pretend ? [{ [executor]: { code: codeFor(from) } }] : [];
  try {
    const [result, gas] = await Promise.all([
      rpc("eth_call", [call, block, ...override]),
      withGas ? rpc("eth_estimateGas", [call, block, ...override]).catch(() => null) : null,
    ]);
    const profit = decodeFunctionResult({ abi: artifact.abi, functionName: "execute", data: result });
    return { profit, gas: gas ? BigInt(gas) : null };
  } catch (error) {
    return { error: revertReason(error) };
  }
}
