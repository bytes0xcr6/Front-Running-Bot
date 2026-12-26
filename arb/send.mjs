// Sends a rehearsed trade to the chain and reports how it ended.
import { executeData } from "./executor.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param wallet    viem wallet client of the operator
 * @param rpc       JSON-RPC caller used to look for the receipt
 * @param executor  address of the ArbExecutor contract
 * @param trade     a trade confirmed by Bot (cycle, amountIn, gas, netUsd)
 * @param options   gasPrice (wei), nativeUsd (price of the gas coin), tipShare
 *                  (part of the expected profit offered as priority fee),
 *                  waitMs between looks for the receipt, tries
 * @returns { hash, ok, block, gasUsed }; ok is false when the transaction was
 *          included but reverted (somebody took the trade first), and
 *          undefined if it was not seen in a block in time.
 */
export async function sendTrade({ wallet, rpc, executor }, trade, { gasPrice, nativeUsd, tipShare = 0.3, waitMs = 500, tries = 60 }) {
  const gas = ((trade.gas ?? 400_000n) * 13n) / 10n; // some room over the rehearsal
  // Offer part of the expected profit as a tip, to be ordered ahead of rivals.
  const tipWei = BigInt(Math.max(0, Math.floor(((trade.netUsd * tipShare) / nativeUsd) * 1e18)));
  const tip = tipWei / gas;
  const hash = await wallet.sendTransaction({
    chain: wallet.chain ?? null,
    to: executor,
    // No minimum profit: once sent, the gas is spent either way, so any gain is better than a revert.
    data: executeData(trade.cycle, trade.amountIn, 0n),
    gas,
    maxPriorityFeePerGas: tip,
    maxFeePerGas: gasPrice * 2n + tip,
  });
  for (let i = 0; i < tries; i++) {
    const receipt = await rpc("eth_getTransactionReceipt", [hash]);
    if (receipt) return { hash, ok: receipt.status === "0x1", block: Number(receipt.blockNumber), gasUsed: BigInt(receipt.gasUsed) };
    await sleep(waitMs);
  }
  return { hash };
}
