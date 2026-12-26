// Sends a rehearsed trade to the chain and reports how it ended.
import { attemptData } from "./executor.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The trade goes out as the contract's `attempt`: when the transaction runs, the
 * contract reads the pools again and trades only if they still pay, for the best
 * amount they then allow. Arriving after a rival costs a look, not a failed trade.
 *
 * @param wallet    viem wallet client of the operator
 * @param rpc       JSON-RPC caller used to look for the receipt
 * @param executor  address of the ArbExecutor contract
 * @param trade     a trade found by Bot (cycle, amountIn, netUsd, and gas if it was rehearsed)
 * @param options   gasPrice (wei), nativeUsd (price of the gas coin), tipShare
 *                  (part of the expected profit offered as priority fee),
 *                  minProfit (in the trade's first token: below this the contract
 *                  does not trade), gasGuess (when the trade was not rehearsed),
 *                  waitMs between looks for the receipt, tries
 * @returns { hash, ok, late, block, gasUsed }. ok: the trade was made. late: the
 *          contract looked and found the gap gone (cheap). Neither: the trade was
 *          tried and reverted (it cost its gas). ok is undefined if the transaction
 *          was not seen in a block in time.
 */
export async function sendTrade({ wallet, rpc, executor }, trade, { gasPrice, nativeUsd, tipShare = 0.3, minProfit = 0n, gasGuess = 400_000, waitMs = 500, tries = 60 }) {
  const gas = trade.gas ? (trade.gas * 13n) / 10n : (BigInt(gasGuess) * 15n) / 10n; // some room over the rehearsal, more over a guess
  // Offer part of the expected profit as a tip, to be ordered ahead of rivals.
  const tipWei = BigInt(Math.max(0, Math.floor(((trade.netUsd * tipShare) / nativeUsd) * 1e18)));
  const tip = tipWei / gas;
  const hash = await wallet.sendTransaction({
    chain: wallet.chain ?? null,
    to: executor,
    data: attemptData(trade.cycle, trade.amountIn, minProfit),
    gas,
    maxPriorityFeePerGas: tip,
    maxFeePerGas: gasPrice * 2n + tip,
  });
  for (let i = 0; i < tries; i++) {
    const receipt = await rpc("eth_getTransactionReceipt", [hash]);
    if (receipt) {
      // A trade moves tokens, and tokens log their transfers; a look that found nothing logs nothing.
      const done = receipt.status === "0x1";
      const traded = done && receipt.logs.length > 0;
      return { hash, ok: traded, late: done && !traded, block: Number(receipt.blockNumber), gasUsed: BigInt(receipt.gasUsed) };
    }
    await sleep(waitMs);
  }
  return { hash };
}
