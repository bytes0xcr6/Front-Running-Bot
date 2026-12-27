// Trading right BEHIND a transaction that its sender asked to have announced
// (MEV-Share, see mevshare.mjs), and bidding for that place.
//
// The sender's transaction runs first, at the price it would have had anyway;
// the bot then closes the gap it leaves between pools, and most of what the
// bot pays the block's builder for the place is paid back to the sender. A
// bundle is built here in one way only: the announced transaction first, then
// the bot's. Nothing is ever placed before it, and the MEV-Share node would
// refuse it if it were.
//
// What the bot knows decides how it trades:
//
//  - The hint gave the swap's amounts. The bot works out the pools as the
//    transaction will leave them and the trade that closes the gap, and tells
//    the contract never to borrow more than that.
//
//  - The hint only named the pool. Nobody knows which way the price will go:
//    the contract is given every cycle through that pool, both ways round,
//    and sizes the trade itself when it runs.
//
// Either way the contract's `backrun` reads the pools again when it runs and
// reverts unless the trade pays for its gas. A builder leaves out a bundle
// that reverts: guessing wrong, or arriving behind a rival, costs nothing.
import { keccak256, toHex } from "viem";
import { cycleDepth } from "./cycles.mjs";
import { backrunData } from "./executor.mjs";
import { cyclesBehind, readHint } from "./mevshare.mjs";
import { LOOK_GAS_PER_POOL } from "./send.mjs";

/** Where bundles go when the chain's settings name no other MEV-Share node: Flashbots' own. */
export const MEVSHARE_RELAY = "https://relay.flashbots.net";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hex = (n) => "0x" + n.toString(16);
const keyOf = (cycle) => cycle.map((hop) => hop.pool.address + (hop.zeroForOne ? "0" : "1")).join("");

/**
 * What to try behind an announced transaction, or null if there is nothing to.
 *
 * @param bot    a Bot that follows the chain (its book of pools is what the plan is made from)
 * @param event  the hint as the stream gave it: { hash, logs, txs }
 * @param options maxPaths: how many cycles the contract is given to choose from;
 *                blindDepth: with a hint that names only the pool, the most to borrow, as a
 *                part of the cycle's depth (the contract's own sizing takes a V3 pool for
 *                one curve, and would follow it off a cliff)
 * @returns { id, sight, base, cycles, maxIn, key } and, when the amounts were announced,
 *          what the bot expects: { profit, profitUsd, amountIn }
 */
export async function planBackrun(bot, event, { maxPaths = 6, blindDepth = 0.1 } = {}) {
  const hint = readHint(event);
  // A hint for a bundle of several transactions is not followed: it was never measured.
  if (hint.swaps.length === 0 || hint.txs > 1) return null;
  const { book, chain } = bot;
  const strangers = [...new Set(hint.swaps.map((swap) => swap.pool))].filter((pool) => !book.pools.has(pool));
  if (strangers.length > 0) {
    try {
      await bot.learn(strangers);
    } catch {
      return null; // the node did not say what they are
    }
  }
  // What a pool with a hook does to a trade is only known by rehearsing it, and there is nothing to
  // rehearse on: the state the trade would meet does not exist yet. Such pools are left out.
  const plain = (cycle) => cycle.every(({ pool }) => !pool.hooked);
  if (hint.swaps.some((swap) => swap.amounts)) {
    // Cycles that start with the wrapped coin first: the builder can be paid a share of what they make.
    let found = (await bot.whatIf(event.logs, { bases: [chain.native] })).filter(({ cycle }) => plain(cycle));
    if (found.length === 0) found = (await bot.whatIf(event.logs)).filter(({ cycle }) => plain(cycle));
    if (found.length === 0) return null;
    const best = found[0];
    const chosen = found.filter((candidate) => candidate.base === best.base).slice(0, maxPaths);
    return {
      id: hint.id,
      sight: "amounts",
      base: best.base,
      cycles: chosen.map((candidate) => candidate.cycle),
      maxIn: chosen.map((candidate) => candidate.amountIn),
      key: best.key,
      amountIn: best.amountIn,
      profit: best.profit,
      profitUsd: best.profitUsd,
    };
  }
  // Only the pool is known. Without a share of the profit to offer there is no telling what to bid.
  const cycles = cyclesBehind(book, hint, [chain.native])
    .filter(plain)
    .map((cycle) => ({ cycle, depth: cycleDepth(cycle) }))
    .filter(({ depth }) => depth >= 1 && Number.isFinite(depth))
    .sort((a, b) => b.depth - a.depth)
    .slice(0, maxPaths);
  if (cycles.length === 0) return null;
  return {
    id: hint.id,
    sight: "pool",
    base: chain.native,
    cycles: cycles.map(({ cycle }) => cycle),
    maxIn: cycles.map(({ depth }) => BigInt(Math.floor(depth * blindDepth))),
    key: keyOf(cycles[0].cycle),
  };
}

/**
 * The transaction for a plan: what to call the contract with, and what to offer for the place.
 *
 * A cycle that starts with the wrapped coin pays the builder inside the contract: `share`
 * of what the trade really makes above its gas. Any other is paid for with the operator's
 * own coin, sent along with the call and passed on to the builder only if the trade is
 * made: `share` of the profit the bot expects, which it only knows when the amounts were
 * announced. (The profit itself goes to the owner in the cycle's token, as always.)
 *
 * @param engine   the bot's engine (prices, gas price)
 * @param share    part of the profit above the gas to offer for the place (0 to 1). Most of
 *                 it is paid back to the sender of the announced transaction.
 * @returns { data, gas, value, minProfit, tipShare, expected } or null when the plan cannot
 *          be bid for. `value` is the coin to send with the call (wei). `expected` is in
 *          dollars: { gainUsd, gasUsd, tipUsd, keepUsd } (null without amounts).
 */
export function backrunCall(plan, engine, { share = 0.7 } = {}) {
  const pools = plan.cycles.reduce((count, cycle) => count + cycle.length, 0);
  const tradeGas = Math.max(...plan.cycles.map((cycle) => engine.gasGuess(cycle)));
  // Looking at every pool of every cycle, the trade itself, and paying the builder.
  const expectedGas = BigInt(Number(LOOK_GAS_PER_POOL) * pools + tradeGas + 40_000);
  // No rehearsal to go by, and pools that do more work than the bot guesses (one recorded trade
  // used twice the guess): plenty of room. A bundle that fails is not included, so room costs nothing.
  const gas = expectedGas * 3n + 500_000n;
  // The next block's base fee can be an eighth higher than this one's.
  const gasWei = (expectedGas * engine.gasPrice * 9n) / 8n;
  const gasUsd = (Number(gasWei) * engine.nativeUsd) / 1e18;
  const known = plan.profitUsd !== undefined;
  const overGas = known ? Math.max(0, plan.profitUsd - gasUsd) : null;
  const expected = known ? { gainUsd: plan.profitUsd, gasUsd, tipUsd: overGas * share, keepUsd: overGas * (1 - share) } : null;
  if (plan.base === engine.chain.native) {
    // The wrapped coin is worth the coin: what the gas costs is the least the trade must make. The
    // contract holds the trade to what its transaction really uses, so the room above costs nothing.
    return { data: backrunData(plan.cycles, plan.maxIn, gasWei, share), gas, value: 0n, minProfit: gasWei, tipShare: share, expected };
  }
  if (!known || !(overGas > 0)) return null;
  const value = BigInt(Math.floor(((overGas * share) / engine.nativeUsd) * 1e18));
  // The trade must bring back, in its own token, what the gas and the builder's part cost in the
  // coin. The contract cannot price another token in the coin: here the gas counted is all the room
  // given, so that a trade that is made pays for itself however much of it it uses.
  const roomUsd = (Number((gas * engine.gasPrice * 9n) / 8n) * engine.nativeUsd) / 1e18;
  if (!(plan.profitUsd > roomUsd + overGas * share)) return null;
  const minProfit = engine.fromUsd(plan.base, roomUsd + overGas * share);
  if (minProfit === 0n) return null;
  return { data: backrunData(plan.cycles, plan.maxIn, minProfit, 0), gas, value, minProfit, tipShare: 0, expected };
}

/**
 * The bundle MEV-Share takes for a backrun: the announced transaction, named by its hint,
 * and then ours. There is no other way to build one here.
 *
 * @param id       the hint's hash (it stands for the transaction, which nobody outside has seen)
 * @param txs      our signed transactions, in order
 * @param block    the first block the bundle may go in
 * @param maxBlock the last
 */
export function backrunBundle(id, txs, block, maxBlock = block) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(id ?? "")) throw new Error("a backrun names the announced transaction by its hint");
  if (txs.length === 0 || txs.some((tx) => !/^0x[0-9a-fA-F]+$/.test(tx ?? ""))) throw new Error("a backrun needs our signed transaction");
  if (!(maxBlock >= block)) throw new Error("the last block of a bundle cannot come before its first");
  return {
    version: "v0.1",
    inclusion: { block: hex(block), maxBlock: hex(maxBlock) },
    body: [{ hash: id }, ...txs.map((tx) => ({ tx, canRevert: false }))],
  };
}

/** True when a bundle has the announced transaction first and only ours behind it. */
export function isBehind(bundle) {
  const body = bundle?.body;
  return (
    Array.isArray(body) &&
    body.length >= 2 &&
    typeof body[0]?.hash === "string" &&
    body[0].tx === undefined &&
    body.slice(1).every((item) => typeof item?.tx === "string" && item.hash === undefined && item.canRevert === false)
  );
}

/** The request the MEV-Share node expects, signed by `identity` (any key: it names the sender, it pays nothing). */
export async function bundleRequest(bundle, identity) {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "mev_sendBundle", params: [bundle] });
  return { body, headers: { "X-Flashbots-Signature": `${identity.address}:${await identity.signMessage({ message: keccak256(toHex(body)) })}` } };
}

/**
 * Signs the plan's transaction and offers it as a bundle behind the announced one.
 *
 * @param operator  from operatorOf() (send.mjs); `operator.mevshare` lists the MEV-Share
 *                  nodes to send to (default: Flashbots')
 * @param plan      from planBackrun()
 * @param call      from backrunCall()
 * @param options   gasPrice (wei), block (the newest block the bot has seen: the bundle is
 *                  offered for the `blocksAhead` after it)
 * @returns { hash, bundle, lastTarget, relays }: our transaction's hash, the bundle as sent,
 *          the last block it is offered for, and the nodes that took it
 */
export async function offerBackrun(operator, plan, call, { gasPrice, block, blocksAhead = 2 }) {
  const { account, rpc, executor } = operator;
  operator.chainId ??= Number(await rpc("eth_chainId"));
  operator.nonce ??= Number(await rpc("eth_getTransactionCount", [account.address, "pending"]));
  const raw = await account.signTransaction({
    type: "eip1559",
    chainId: operator.chainId,
    nonce: operator.nonce,
    to: executor,
    data: call.data,
    value: call.value,
    gas: call.gas,
    // The builder is paid by the contract, out of the trade: the gas itself offers nothing more.
    maxPriorityFeePerGas: 0n,
    maxFeePerGas: gasPrice * 2n,
  });
  const lastTarget = block + blocksAhead;
  const bundle = backrunBundle(plan.id, [raw], block + 1, lastTarget);
  if (!isBehind(bundle)) throw new Error("refusing to send a bundle that is not a backrun");
  const { body, headers } = await bundleRequest(bundle, operator.identity);
  const replies = await Promise.all(
    (operator.mevshare ?? [MEVSHARE_RELAY]).map((url) =>
      operator
        .post(url, body, headers)
        .then((reply) => (reply?.error ? { url, error: String(reply.error.message ?? reply.error).slice(0, 120) } : { url }))
        .catch((error) => ({ url, error: error.message.slice(0, 120) })),
    ),
  );
  const relays = replies.filter((reply) => !reply.error).map((reply) => reply.url);
  if (relays.length === 0) throw new Error("the bundle was not taken: " + replies.map((reply) => reply.error).join("; ").slice(0, 200));
  return { hash: keccak256(raw), bundle, lastTarget, relays, gasPrice };
}

/**
 * Waits to see how an offered bundle ended.
 *
 * @returns the offer plus { ok, missed, block, index, gasUsed, feeWei }.
 *          ok: the trade was made, right behind the announced transaction.
 *          missed: the bundle was not included (the transaction went elsewhere, somebody
 *          bid more, or there was nothing to gain); it cost nothing.
 */
export async function awaitBackrun(operator, offer, { waitMs = 500, tries = 60 } = {}) {
  const { rpc } = operator;
  for (let i = 0; i < tries; i++) {
    const receipt = await rpc("eth_getTransactionReceipt", [offer.hash]);
    if (receipt) {
      operator.nonce = null; // count again: other bundles signed with this one's number are now void
      const gasUsed = BigInt(receipt.gasUsed);
      return { ...offer, ok: receipt.status === "0x1", block: Number(receipt.blockNumber), index: Number(receipt.transactionIndex), gasUsed, feeWei: gasUsed * BigInt(receipt.effectiveGasPrice ?? offer.gasPrice) };
    }
    // The blocks it was offered for have gone by without it.
    if (Number(await rpc("eth_blockNumber")) > offer.lastTarget && !(await rpc("eth_getTransactionReceipt", [offer.hash]))) break;
    await sleep(waitMs);
  }
  return { ...offer, ok: false, missed: true };
}

/** Offers the bundle and waits for its end: see offerBackrun and awaitBackrun. */
export async function sendBackrun(operator, plan, call, { waitMs, tries, ...options }) {
  return awaitBackrun(operator, await offerBackrun(operator, plan, call, options), { waitMs, tries });
}
