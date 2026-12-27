// Talks to the ArbExecutor contract: builds the call, simulates it, sends it.
import { readFileSync } from "node:fs";
import { concatHex, decodeAbiParameters, decodeErrorResult, decodeFunctionResult, encodeFunctionData, numberToHex, padHex } from "viem";

/** The compiled contract, its ABI and bytecode: written by `npm run build:contract`. */
export const artifact = JSON.parse(readFileSync(new URL("./ArbExecutor.json", import.meta.url), "utf8"));

/**
 * The path ArbExecutor.execute expects: 44 bytes per hop, and more for a
 * Uniswap V4 pool (23) or a PancakeSwap Infinity pool (72), which have no
 * address: they are named by their pool manager and by what they are made of.
 */
export function encodePath(cycle) {
  return concatHex(
    cycle.flatMap(({ pool, zeroForOne }) => {
      const tokenIn = zeroForOne ? pool.token0 : pool.token1;
      const direction = zeroForOne ? 1 : 0;
      if (pool.infinity) {
        // 72 more bytes for a PancakeSwap Infinity pool: its Vault, its hook and its parameters.
        return [
          pool.manager,
          tokenIn,
          numberToHex(direction | 4 | 32 | (pool.native ? 8 : 0), { size: 1 }),
          numberToHex(pool.keyFee, { size: 3 }),
          pool.vault,
          pool.hooks,
          pool.parameters,
        ];
      }
      if (pool.v4) {
        return [
          pool.manager,
          tokenIn, // the wrapped token when the pool holds the native coin itself (flag 8)
          numberToHex(direction | 4 | (pool.native ? 8 : 0), { size: 1 }),
          numberToHex(pool.keyFee, { size: 3 }),
          pool.hooks,
          numberToHex(pool.spacing, { size: 3 }),
        ];
      }
      return [
        pool.address,
        tokenIn,
        // Flag 16: an Algebra pool, whose state the contract reads under another name.
        numberToHex(direction | (pool.v3 ? 2 : 0) | (pool.algebra ? 16 : 0), { size: 1 }),
        // A V2 pair is traded with this fee. A V3 pool charges its own: there it only tells
        // the contract's `attempt` what to expect.
        numberToHex(pool.fee ?? 0n, { size: 3 }),
      ];
    }),
  );
}

/** Calldata for `execute`: trade exactly `amountIn` along the cycle and revert unless it brings back `minProfit` more. */
export const executeData = (cycle, amountIn, minProfit) =>
  encodeFunctionData({ abi: artifact.abi, functionName: "execute", args: [encodePath(cycle), amountIn, minProfit] });

/**
 * The same trade, decided by the contract when the transaction runs: it reads the pools
 * as they are then, borrows the best amount up to `maxIn`, and does nothing (cheaply, without
 * reverting) if they no longer offer `minProfit`.
 */
export const attemptData = (cycle, maxIn, minProfit) =>
  encodeFunctionData({ abi: artifact.abi, functionName: "attempt", args: [encodePath(cycle), maxIn, minProfit] });

/**
 * For a bundle placed right behind an announced transaction: the contract looks at every
 * cycle (all starting with the same token), trades the one that offers most, up to its
 * `maxIn`, and reverts if none offers `minProfit`, so that a builder leaves the bundle out.
 * `tipShare` (0 to 1) of what is gained above `minProfit` goes to the block's builder in the
 * chain's coin: only for cycles that start with the wrapped coin.
 */
export const backrunData = (cycles, maxIn, minProfit, tipShare = 0) =>
  encodeFunctionData({ abi: artifact.abi, functionName: "backrun", args: [cycles.map(encodePath), maxIn, minProfit, BigInt(Math.round(tipShare * 1_000_000))] });

/** What the contract would do with `attempt` right now: { amountIn, gain }, both in the first token. */
export async function outlook(rpc, { executor, from, pretend }, cycle, maxIn, block = "latest") {
  const data = encodeFunctionData({ abi: artifact.abi, functionName: "outlook", args: [encodePath(cycle), maxIn] });
  const override = pretend ? [{ [executor]: { code: codeFor(from) } }] : [];
  const tag = typeof block === "number" ? "0x" + block.toString(16) : block;
  const [amountIn, gain] = decodeFunctionResult({ abi: artifact.abi, functionName: "outlook", data: await rpc("eth_call", [{ from, to: executor, data }, tag, ...override]) });
  return { amountIn, gain };
}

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
// What Uniswap V4's PoolManager reverts with, by the first four bytes.
const V4_ERRORS = {
  "0x5212cba1": "CurrencyNotSettled", // a token did not arrive whole (it taxes transfers, say)
  "0x90bfb865": "HookRefused", // the pool's hook reverted (WrappedError)
  "0xa9e35b2f": "HookRefused",
  "0x1e048e1d": "InvalidHookResponse",
  "0x486aa307": "PoolNotInitialized",
  "0x7c9c6e8f": "PriceLimitAlreadyExceeded",
};

const revertReason = (error) => {
  const data = error?.data ?? error?.cause?.data ?? error?.cause?.cause?.data;
  if (typeof data === "string" && data.length >= 10) {
    try {
      if (data.startsWith(ERROR_STRING)) return { reverted: true, error: decodeAbiParameters([{ type: "string" }], "0x" + data.slice(10))[0].slice(0, 80) };
      if (V4_ERRORS[data.slice(0, 10)]) return { reverted: true, error: V4_ERRORS[data.slice(0, 10)] };
      const { errorName, args } = decodeErrorResult({ abi: artifact.abi, data });
      // Unprofitable says how much the trade had to end with and how much it had.
      return errorName === "Unprofitable" ? { reverted: true, error: errorName, needed: args[0], have: args[1] } : { reverted: true, error: errorName };
    } catch {}
  }
  const message = (error?.shortMessage ?? error?.message ?? String(error)).split("\n")[0].slice(0, 160);
  // Anything else that is not a revert is the node failing to run the call at all.
  return { reverted: /revert/i.test(message) || (typeof data === "string" && data.length >= 10), error: message };
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs the trade on the node without sending it. Returns { profit, gas } with
 * the exact profit the contract would make, or { error, reverted } (with
 * `needed` and `have` when the trade would simply not pay). `reverted` is
 * false when the node could not run the call at all.
 *
 * `rpc(method, params)` is a JSON-RPC caller. With `pretend`, the node is told
 * to act as if the contract were deployed at `executor` (state override).
 * `block` is the block to rehearse on: a number, or "latest". A node that
 * does not have that block yet is asked again a few times, `waitMs` apart.
 */
export async function rehearse(rpc, { executor, from, pretend }, cycle, amountIn, { withGas = true, block = "latest", tries = 4, waitMs = 40 } = {}) {
  const call = { from, to: executor, data: executeData(cycle, amountIn, 0n) };
  const override = pretend ? [{ [executor]: { code: codeFor(from) } }] : [];
  const tag = typeof block === "number" ? "0x" + block.toString(16) : block;
  for (let attempt = 1; ; attempt++) {
    try {
      const [result, gas] = await Promise.all([
        rpc("eth_call", [call, tag, ...override]),
        withGas ? rpc("eth_estimateGas", [call, tag, ...override]).catch(() => null) : null,
      ]);
      const profit = decodeFunctionResult({ abi: artifact.abi, functionName: "execute", data: result });
      return { profit, gas: gas ? BigInt(gas) : null };
    } catch (error) {
      const reason = revertReason(error);
      if (reason.reverted || tag === "latest" || attempt >= tries) return reason;
      await sleep(waitMs);
    }
  }
}
