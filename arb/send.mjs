// Sends a trade to the chain and reports how it ended.
//
// Two ways, depending on what the chain offers (chains.mjs):
//
//  - Straight to the node or the sequencer, as the contract's `attempt`: when the
//    transaction runs, the contract reads the pools again and trades only if they
//    still pay. Arriving after a rival costs a look, not a failed trade.
//
//  - As a private bundle to the block builders (`relays`), where they exist. A
//    builder only includes a bundle that does not revert, so the trade goes as the
//    plain `execute`, which reverts unless it pays: a trade that lost the race is
//    never included and costs nothing at all.
//
// Either way the transaction is signed here and takes one request to send: the
// operator's transaction count is kept locally instead of asked for every time.
import { keccak256, toHex } from "viem";
import { attemptData, executeData } from "./executor.mjs";

// What `attempt` spends looking at one pool before it trades (measured: 20,000 to 27,000 on real pools).
export const LOOK_GAS_PER_POOL = 30_000n;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hex = (n) => "0x" + n.toString(16);

/**
 * Who sends and where.
 *
 * @param account   viem local account of the operator (it signs; the key never leaves this process)
 * @param rpc       JSON-RPC caller of the node the bot reads from
 * @param executor  address of the ArbExecutor contract
 * @param sendRpc   JSON-RPC caller to send through, if not `rpc` (a sequencer's own endpoint, say)
 * @param relays    block builders to send private bundles to: [{ url, style }], style "flashbots"
 *                  (Ethereum: Flashbots, Titan, BuilderNet) or "bsc" (48Club, BlockRazor, JetBldr)
 * @param identity  account that signs the requests to the relays (builders use it for rate limits
 *                  and refunds). Any key will do; it needs no funds. Defaults to the operator.
 * @param mevshare  MEV-Share nodes to send backruns to (backrun.mjs); default: Flashbots'
 * @param post      (url, body, headers) => parsed JSON reply; replaceable in tests
 */
export function operatorOf({ account, rpc, executor, sendRpc = rpc, relays = [], identity = account, mevshare, post = postJson }) {
  return { account, rpc, executor, sendRpc, relays, identity, mevshare, post, chainId: null, nonce: null };
}

async function postJson(url, body, headers) {
  const reply = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body, signal: AbortSignal.timeout(5000) });
  return reply.json();
}

/** The request a builder expects for one signed transaction aimed at one block. */
export async function bundleRequest(relay, raw, targetBlock, identity) {
  const params =
    relay.style === "bsc"
      ? { txs: [raw], maxBlockNumber: targetBlock } // good until that block; left out if it would revert
      : { txs: [raw], blockNumber: hex(targetBlock) };
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_sendBundle", params: [params] });
  const headers = {};
  // Builders of the Flashbots family want each request signed (by any key: it is an identity, not a payment).
  if (relay.style !== "bsc") headers["X-Flashbots-Signature"] = `${identity.address}:${await identity.signMessage({ message: keccak256(toHex(body)) })}`;
  return { body, headers };
}

/**
 * @param operator  from operatorOf()
 * @param trade     a trade found by Bot (cycle, amountIn, netUsd, and gas if it was rehearsed)
 * @param options   gasPrice (wei), nativeUsd (price of the gas coin), tipShare (part of the expected
 *                  profit offered as priority fee), minProfit (in the trade's first token: below
 *                  this the contract does not trade), gasGuess (when the trade was not rehearsed),
 *                  block (the block the trade was found on: bundles aim at the ones after it),
 *                  blocksAhead (how many blocks a bundle is offered for), waitMs between looks
 *                  for the receipt, tries
 * @returns { hash, ok, late, missed, block, gasUsed, feeWei, relays }.
 *          ok: the trade was made.
 *          late: the contract looked, found the gap gone and stopped (cheap).
 *          missed: no builder included the bundle; it cost nothing.
 *          None of them and ok === false: the trade was tried and reverted (it cost its gas).
 *          ok is undefined if the transaction was not seen in a block in time.
 */
export async function sendTrade(operator, trade, { gasPrice, nativeUsd, tipShare = 0.3, minProfit = 0n, gasGuess = 400_000, block = 0, blocksAhead = 2, waitMs = 500, tries = 60 }) {
  const { account, rpc, executor } = operator;
  const inPrivate = operator.relays.length > 0;
  operator.chainId ??= Number(await rpc("eth_chainId"));
  operator.nonce ??= Number(await rpc("eth_getTransactionCount", [account.address, "pending"]));

  // The rehearsal measured the trade alone. Sent as `attempt`, the contract also reads every pool first.
  const look = inPrivate ? 0n : LOOK_GAS_PER_POOL * BigInt(trade.cycle.length);
  const expectedGas = (trade.gas ?? BigInt(gasGuess)) + look;
  const gas = trade.gas ? (expectedGas * 13n) / 10n + 30_000n : (expectedGas * 15n) / 10n; // some room over the rehearsal, more over a guess
  // Offer part of the expected profit as a tip, to be ordered ahead of rivals.
  const tipWei = BigInt(Math.max(0, Math.floor(((trade.netUsd * tipShare) / nativeUsd) * 1e18)));
  // The tip is paid per unit of gas used. Without a rehearsal the gas is a guess, so the tip is
  // spread over the whole limit: whatever the trade ends up using, it never pays more than agreed.
  const tip = tipWei / (trade.gas ? expectedGas : gas);
  const raw = await account.signTransaction({
    type: "eip1559",
    chainId: operator.chainId,
    nonce: operator.nonce,
    to: executor,
    // A builder must see it revert to leave it out; anywhere else, stopping quietly is cheaper.
    data: inPrivate ? executeData(trade.cycle, trade.amountIn, minProfit > 0n ? minProfit : 1n) : attemptData(trade.cycle, trade.amountIn, minProfit),
    gas,
    maxPriorityFeePerGas: tip,
    maxFeePerGas: gasPrice * 2n + tip,
  });
  const hash = keccak256(raw);

  let lastTarget = 0;
  let accepted;
  if (inPrivate) {
    // The same bundle for each of the next blocks, to every builder: whoever builds one of them can include it.
    lastTarget = block + blocksAhead;
    const requests = [];
    for (const relay of operator.relays) {
      const targets = relay.style === "bsc" ? [lastTarget] : Array.from({ length: blocksAhead }, (_, i) => block + 1 + i);
      for (const target of targets) {
        requests.push(
          bundleRequest(relay, raw, target, operator.identity)
            .then(({ body, headers }) => operator.post(relay.url, body, headers))
            .then((reply) => (reply?.error ? { url: relay.url, error: String(reply.error.message ?? reply.error).slice(0, 120) } : { url: relay.url }))
            .catch((error) => ({ url: relay.url, error: error.message.slice(0, 120) })),
        );
      }
    }
    const replies = await Promise.all(requests);
    accepted = [...new Set(replies.filter((r) => !r.error).map((r) => r.url))];
    if (accepted.length === 0) throw new Error("no builder accepted the bundle: " + replies.map((r) => r.error).join("; ").slice(0, 200));
  } else {
    try {
      await operator.sendRpc("eth_sendRawTransaction", [raw]);
      operator.nonce++;
    } catch (error) {
      operator.nonce = null; // whatever went wrong, count again next time
      throw error;
    }
  }

  for (let i = 0; i < tries; i++) {
    const receipt = await rpc("eth_getTransactionReceipt", [hash]);
    if (receipt) {
      if (inPrivate) operator.nonce++;
      // A trade moves tokens, and tokens log their transfers; a look that found nothing logs nothing.
      const done = receipt.status === "0x1";
      const traded = done && receipt.logs.length > 0;
      const gasUsed = BigInt(receipt.gasUsed);
      // What it cost in the end, tip included (a look that found nothing pays the tip on its gas too).
      const feeWei = gasUsed * BigInt(receipt.effectiveGasPrice ?? gasPrice + tip);
      return { hash, ok: traded, late: done && !traded, block: Number(receipt.blockNumber), gasUsed, feeWei, relays: accepted };
    }
    // The blocks the bundle was offered for have gone by without it: it was not included.
    if (inPrivate && Number(await rpc("eth_blockNumber")) > lastTarget) {
      if (await rpc("eth_getTransactionReceipt", [hash])) continue;
      return { hash, ok: false, missed: true, relays: accepted };
    }
    await sleep(waitMs);
  }
  if (inPrivate) return { hash, ok: false, missed: true, relays: accepted };
  operator.nonce = null; // it may yet be included, or never: count again next time
  return { hash };
}
