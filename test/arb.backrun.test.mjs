// Backruns through MEV-Share, from the hint to the block, on a local chain with a
// stand-in for the MEV-Share node and its builder (helpers/mevshare.mjs): somebody's
// private transaction is announced, the bot plans the trade that closes the gap it
// will leave, sends it as a bundle behind that transaction, and the builder places
// it there, pays itself what was offered and refunds most of it to the sender.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { decodeFunctionData, encodeFunctionData, keccak256, parseTransaction } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { backrunBundle, backrunCall, bundleRequest, isBehind, offerBackrun, awaitBackrun, planBackrun } from "../arb/backrun.mjs";
import { Bot } from "../arb/bot.mjs";
import { cyclesThrough } from "../arb/cycles.mjs";
import { sqrtPriceAtTick, swapOut, v3Room } from "../arb/math.mjs";
import { ALL_TOPICS, TOPIC } from "../arb/events.mjs";
import { artifact, backrunData } from "../arb/executor.mjs";
import { loadTicks } from "../arb/loader.mjs";
import { hintId, listen } from "../arb/mevshare.mjs";
import { operatorOf } from "../arb/send.mjs";
import { ABI, KEYS, logsByBlock, market, startChain, units } from "./helpers/chain.mjs";
import { mevShareNode, refusal } from "./helpers/mevshare.mjs";

const [OWNER, OPERATOR, BUILDER] = [1, 2, 3];
const GWEI = 1_000_000_000n;
const SHARE = 0.7; // of what a trade makes above its gas, offered for the place

let chain, m, node, bot, operator, executor, settings;
let W, X, S; // the wrapped coin, a token, and a stablecoin
let one, two, three, four, five; // pools: W/X V2, W/X V2, W/X V3, S/X V2, S/X V2
const user = privateKeyToAccount(generatePrivateKey()); // whoever sends their trades through the private RPC
const heard = [];
let hearing;
let seen = 0;

const balance = (token, holder) => chain.read(token, ABI.token, "balanceOf", [holder]);
const coins = async (address) => BigInt(await chain.rpc("eth_getBalance", [address, "latest"]));
const head = async () => Number(await chain.rpc("eth_blockNumber"));
const usd = (wei) => (Number(wei) / 1e18) * 2000;

/** Feeds the bot the blocks it has not seen, as the runner does. */
async function follow() {
  if ((await head()) <= seen) return;
  for (const logs of await logsByBlock(chain, ALL_TOPICS, seen + 1)) {
    seen = Number(logs[0].blockNumber);
    await bot.onLogs(logs);
  }
}

/** The hint the stream gives next. */
async function nextHint() {
  for (const deadline = Date.now() + 10_000; heard.length === 0; await new Promise((r) => setTimeout(r, 10))) {
    if (Date.now() > deadline) throw new Error("no hint arrived");
  }
  return heard.shift();
}

const sign = async (to, data) =>
  user.signTransaction({
    type: "eip1559",
    chainId: 31337,
    nonce: await chain.client.getTransactionCount({ address: user.address }),
    to,
    data,
    gas: 400_000n,
    maxFeePerGas: 2n * GWEI,
    maxPriorityFeePerGas: GWEI,
  });

/** The user's signed swap on a V2 pair, not sent anywhere. (The tokens are put in the pair beforehand.) */
async function v2SwapOf(pair, tokenIn, amount) {
  const token0 = (await chain.read(pair, ABI.pair, "token0")).toLowerCase();
  const [reserve0, reserve1] = await chain.read(pair, ABI.pair, "getReserves");
  const zeroForOne = token0 === tokenIn;
  const [reserveIn, reserveOut] = zeroForOne ? [reserve0, reserve1] : [reserve1, reserve0];
  const out = (amount * 997n * reserveOut) / (reserveIn * 1000n + amount * 997n);
  await chain.write(0, tokenIn, ABI.token, "mint", [pair, amount]);
  return sign(pair, encodeFunctionData({ abi: ABI.pair, functionName: "swap", args: [zeroForOne ? 0n : out, zeroForOne ? out : 0n, user.address, "0x"] }));
}

/** The user's signed swap on a V3 pool, through the helper that pays for it. */
async function v3SwapOf(pool, tokenIn, amount) {
  const token0 = (await chain.read(pool, ABI.pool, "token0")).toLowerCase();
  await chain.write(0, tokenIn, ABI.token, "mint", [m.helper, amount]);
  return sign(m.helper, encodeFunctionData({ abi: m.contracts.v3Helper.abi, functionName: "swap", args: [pool, token0 === tokenIn, amount] }));
}

/** From a hint to the block: plans, offers, lets the builder build, and waits for the outcome. */
async function backrun(event, { share = SHARE, rivals = async () => {} } = {}) {
  const plan = await planBackrun(bot, event);
  assert.ok(plan, "there is something to try behind it");
  const call = backrunCall(plan, bot.engine, { share });
  const owner = chain.addresses[OWNER];
  const had = { owner: await balance(plan.base, owner), operator: await coins(chain.addresses[OPERATOR]), user: await coins(user.address), builder: await coins(node.coinbase) };
  const offer = await offerBackrun(operator, plan, call, { gasPrice: bot.engine.gasPrice, block: await head() });
  await rivals(plan);
  const [built] = await node.build();
  const sent = await awaitBackrun(operator, offer, { waitMs: 10 });
  await follow();
  return {
    plan,
    call,
    offer,
    built,
    sent,
    ownerGained: (await balance(plan.base, owner)) - had.owner,
    operatorSpent: had.operator - (await coins(chain.addresses[OPERATOR])),
    userCoins: (await coins(user.address)) - had.user,
  };
}

/** A chain of its own with five pools, all level, the contract, the MEV-Share node, and the bot following it. */
async function world() {
  hearing = new AbortController();
  heard.length = 0;
  seen = 0;
  chain = await startChain({ fifo: true });
  m = await market(chain);
  W = await m.wrapped();
  X = await m.token("X");
  S = await m.token("S");
  executor = await m.executor();
  settings = {
    native: W,
    nativeUsdHint: 2000,
    blockSeconds: 1,
    bases: { [W]: { symbol: "WETH", decimals: 18, stable: false }, [S]: { symbol: "USD", decimals: 18, stable: true } },
  };
  bot = new Bot(chain.rpc, settings, { executor, from: chain.addresses[OPERATOR], pretend: false }, { multicall: m.multicall });
  bot.engine.gasPrice = GWEI;
  node = await mevShareNode(chain, { builder: BUILDER });
  operator = operatorOf({ account: chain.wallets[OPERATOR].account, rpc: chain.rpc, executor, identity: privateKeyToAccount(generatePrivateKey()), mevshare: [node.url] });
  await chain.rpc("anvil_setBalance", [user.address, "0x" + (10n ** 19n).toString(16)]);

  one = await m.v2Pair(W, X, units(100), units(100_000), 0);
  two = await m.v2Pair(W, X, units(100), units(100_000), 1);
  three = await m.v3Pool(W, X, units(1), units(1000));
  await m.v3Position(three, 120, 120, units(20_000)); // more liquidity close to the price: a trade of any size crosses its ends
  four = await m.v2Pair(S, X, units(200_000), units(100_000), 0);
  five = await m.v2Pair(S, X, units(200_000), units(100_000), 1);
  // One small trade on each pair, as the bot learns a pair's fee from its swaps.
  for (const [pair, token] of [[one, W], [two, W], [four, S], [five, S]]) await m.v2Swap(pair, token, units(0.01));
  await follow();

  listen((event) => heard.push(event), { url: node.url, signal: hearing.signal });
  for (const deadline = Date.now() + 5000; node.listeners === 0 && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 10));
}

async function end() {
  hearing?.abort();
  await node?.stop();
  chain?.stop();
}

before(world);
after(end);

describe("what an announced transaction would leave", () => {
  test("the bot works it out from the hint's events and its pools stay as the chain has them", async () => {
    const state = () =>
      [...bot.book.pools.values()].map((p) => [p.address, p.reserve0, p.reserve1, p.sqrtPrice, p.tick, p.liquidity, p.fee, p.asOfBlock, p.asOfIndex, p.syncIndex, p.float0, p.float1].join());
    const before = state();
    assert.deepEqual(await bot.whatIf([]), []);

    // A swap of 3 WETH into the second pair, as its events would read: first with the pair's Sync, then with the Swap alone.
    const [r0, r1] = await chain.read(two, ABI.pair, "getReserves");
    const wIs0 = (await chain.read(two, ABI.pair, "token0")).toLowerCase() === W;
    const [rW, rX] = wIs0 ? [r0, r1] : [r1, r0];
    const amount = units(3);
    const out = (amount * 997n * rX) / (rW * 1000n + amount * 997n);
    const word = (n) => n.toString(16).padStart(64, "0");
    const after = wIs0 ? [rW + amount, rX - out] : [rX - out, rW + amount];
    const sync = { address: two, topics: [TOPIC.v2Sync], data: "0x" + word(after[0]) + word(after[1]) };
    const amounts = wIs0 ? [amount, 0n, 0n, out] : [0n, amount, out, 0n];
    const swap = { address: two, topics: [TOPIC.v2Swap, "0x" + word(1n), "0x" + word(1n)], data: "0x" + amounts.map(word).join("") };

    const withSync = await bot.whatIf([sync, swap]);
    assert.equal(withSync.length, 1);
    assert.ok(withSync[0].cycle.some((hop) => hop.pool.address === two), "the trade goes through the pool that was moved");
    assert.ok(withSync[0].netUsd > 20, `selling 3 WETH into a pair of 100 leaves a gap worth $${withSync[0].netUsd.toFixed(2)}`);
    const alone = await bot.whatIf([swap]);
    assert.equal(alone[0].profit, withSync[0].profit, "the same trade from the Swap alone");
    assert.equal(alone[0].amountIn, withSync[0].amountIn);

    // A hint without amounts, an event of a contract the bot does not know, and one that is not a pool's: nothing.
    assert.deepEqual(await bot.whatIf([{ address: two, topics: swap.topics, data: "0x" }]), []);
    assert.deepEqual(await bot.whatIf([{ ...swap, address: "0x00000000000000000000000000000000000000aa" }]), []);
    assert.deepEqual(await bot.whatIf([{ address: W, topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"], data: "0x" + word(1n) }]), []);

    assert.deepEqual(state(), before, "not one pool was left changed");
    assert.equal(bot.book.unknown.size, 0, "and no contract was taken for a pool to learn");
  });

  test("liquidity the bot has not seen: the hint is believed for the interval the price ends in, and no further", async () => {
    const pool = bot.book.pools.get(three);
    if (!pool.ticks) await loadTicks(chain.rpc, [pool], m.multicall);
    assert.ok(pool.ticks.list.length > 0, "the bot knows the pool's ticks");
    // WETH is sold into the pool as far as 1.5%, past the end of the liquidity that lies close to the
    // price, and the swap stops one tick into an interval: on the way back, that interval takes little.
    const wIs0 = pool.token0 === W;
    const far = Math.floor((pool.tick + (wIs0 ? -150 : 150)) / pool.spacing) * pool.spacing;
    const tick = wIs0 ? far + pool.spacing - 2 : far + 1;
    const sqrtPrice = sqrtPriceAtTick(tick);
    // The liquidity the bot's own ticks give there.
    let known = pool.liquidity;
    for (const t of pool.ticks.list) {
      if (pool.tick < t && t <= tick) known += pool.ticks.at.get(t).net;
      else if (tick < t && t <= pool.tick) known -= pool.ticks.at.get(t).net;
    }
    assert.ok(known > 0n && known < pool.liquidity, "less than at the price, by the ticks crossed");
    const word = (n) => BigInt.asUintN(256, n).toString(16).padStart(64, "0");
    const swapEndingIn = (liquidity) => ({
      address: three,
      topics: [TOPIC.v3Swap, "0x" + word(1n), "0x" + word(1n)],
      data: "0x" + [wIs0 ? units(30) : -units(29_000), wIs0 ? -units(29_000) : units(30), sqrtPrice, liquidity, BigInt(tick)].map(word).join(""),
    });
    /** The most a plan puts into the moved pool, against what the interval the price ends in takes on the way back. */
    const reach = async (liquidity) => {
      const room = v3Room({ ...pool, sqrtPrice, tick, liquidity, roomSqrtPrice: undefined }, !wIs0);
      let most = 0;
      for (const candidate of await bot.whatIf([swapEndingIn(liquidity)])) {
        const at = candidate.cycle.findIndex((hop) => hop.pool.address === three);
        let amount = candidate.amountIn;
        for (const hop of candidate.cycle.slice(0, at)) amount = swapOut(hop.pool, hop.zeroForOne, amount);
        most = Math.max(most, Number(amount));
      }
      return { most, room };
    };
    // The liquidity its ticks give: the bot walks back across them, far past that interval.
    const seen = await reach(known);
    assert.ok(seen.most > seen.room * 2, `with the liquidity it expects, it trades across ticks: ${seen.most} into the pool, ${seen.room} in the interval`);
    // Another liquidity (somebody added or took some in front of the announced swap, as a sandwich
    // does): its ticks no longer tell what lies beyond the interval, and it stays inside it.
    for (const liquidity of [known * 2n, known * 3n]) {
      const unseen = await reach(liquidity);
      assert.ok(unseen.most > 0 && unseen.most <= unseen.room * 1.01, `it puts ${unseen.most} into that pool, and the interval takes ${unseen.room}`);
    }
    assert.equal(pool.ticks !== undefined, true, "the ticks it knows are kept: they were not wrong, only incomplete");
  });
});

describe("a bundle behind an announced transaction", () => {
  test("nothing to gain: the bundle reverts, is left out, and costs nothing", async () => {
    // A trade far too small to open a gap that pays for the gas, announced with its pool only.
    const { hash, event } = await node.protect(await v2SwapOf(two, W, units(0.02)));
    assert.equal((await nextHint()).hash, hintId(hash));
    const nonce = await chain.client.getTransactionCount({ address: chain.addresses[OPERATOR] });
    const run = await backrun(event);

    assert.equal(run.plan.sight, "pool");
    assert.equal(run.built.backrun, null);
    assert.deepEqual(run.built.left.map((bundle) => bundle.why), ["it reverts"]);
    assert.equal(run.built.user.receipt.status, "0x1", "the announced transaction goes in all the same");
    assert.equal(run.sent.missed, true);
    assert.equal(run.sent.ok, false);
    assert.equal(run.operatorSpent, 0n, "not a wei");
    assert.equal(await chain.client.getTransactionCount({ address: chain.addresses[OPERATOR] }), nonce, "the operator's transaction never was");
    assert.equal(run.ownerGained, 0n);
  });

  test("with the amounts announced: the bot sizes the trade, lands right behind, and the sender is refunded", async () => {
    // Somebody sells 30 WETH into the V3 pool, through ticks where its liquidity changes, and lets the hint say everything.
    const { hash, event } = await node.protect(await v3SwapOf(three, W, units(30)), { amounts: true });
    const hint = await nextHint();
    assert.equal(hint.hash, hintId(hash));
    const run = await backrun(hint);
    const { plan, built, sent } = run;

    assert.equal(plan.sight, "amounts");
    assert.equal(plan.base, W, "a cycle that starts with the wrapped coin, so the builder can be paid a share");
    assert.ok(plan.cycles[0].some((hop) => hop.pool.address === three));

    // The bundle: their transaction, named by its hint, and then ours. Nothing else.
    assert.deepEqual(Object.keys(sent.bundle), ["version", "inclusion", "body"]);
    assert.equal(sent.bundle.body.length, 2);
    assert.deepEqual(sent.bundle.body[0], { hash: hintId(hash) });
    assert.equal(sent.bundle.body[1].canRevert, false);
    assert.equal(keccak256(sent.bundle.body[1].tx), sent.hash);
    assert.equal(refusal(sent.bundle), null);

    // The block: theirs first, exactly as it would have gone alone, ours right behind.
    assert.equal(sent.ok, true);
    assert.equal(built.user.receipt.blockNumber, built.backrun.receipts[0].blockNumber);
    assert.deepEqual([Number(built.user.receipt.transactionIndex), sent.index], [0, 1]);
    const swapOf = (receipt) => receipt.logs.find((log) => log.topics[0] === TOPIC.v3Swap).data;
    assert.equal(swapOf(built.user.receipt), swapOf(built.user.alone), "the sender got the very price they would have had without us");
    assert.equal(swapOf(built.user.receipt), event.logs.find((log) => log.topics[0] === TOPIC.v3Swap).data, "which is what the hint said");

    // The money: what the trade made is split as agreed between the owner and the builder, and the sender gets most of the builder's part.
    const made = run.ownerGained + built.backrun.payment;
    assert.ok(made > (plan.profit * 95n) / 100n && made <= plan.profit, `the trade made ${made}, the bot expected ${plan.profit}`);
    const overGas = made - run.call.minProfit;
    const agreed = (overGas * 700_000n) / 1_000_000n;
    assert.equal(built.backrun.payment, agreed, "the builder is paid 70% of what was made above the gas");
    assert.equal(run.ownerGained, made - agreed);
    assert.equal(built.refund, (agreed * 9n) / 10n);
    const theirGas = BigInt(built.user.receipt.gasUsed) * BigInt(built.user.receipt.effectiveGasPrice);
    assert.equal(run.userCoins, built.refund - theirGas, "the sender ends with 90% of it, less their own gas");
    assert.equal(run.operatorSpent, sent.feeWei, "the operator pays the gas and nothing else");
    assert.ok(usd(made) > 20 && usd(built.refund) > 10, `made $${usd(made).toFixed(2)}, refunded $${usd(built.refund).toFixed(2)}`);
  });

  test("with only the pool announced: the contract finds the direction and the size by itself", async () => {
    // Somebody buys WETH with 8,000 X on the first pair. The hint says a swap will happen there, and no more.
    const { hash, event } = await node.protect(await v2SwapOf(one, X, units(8000)));
    assert.equal(event.logs.every((log) => log.data === "0x"), true);
    const hint = await nextHint();
    assert.equal(hint.hash, hintId(hash));
    const run = await backrun(hint);
    const { plan, built, sent } = run;

    assert.equal(plan.sight, "pool");
    assert.equal(plan.profit, undefined, "the bot does not know what it will make");
    assert.ok(plan.cycles.length >= 4, "every cycle through that pair, both ways round: " + plan.cycles.length);
    assert.equal(sent.bundle.body.length, 2, "all in one transaction");
    assert.equal(sent.ok, true);
    assert.deepEqual([Number(built.user.receipt.transactionIndex), sent.index], [0, 1]);
    const made = run.ownerGained + built.backrun.payment;
    assert.equal(built.backrun.payment, ((made - run.call.minProfit) * 700_000n) / 1_000_000n, "the builder's part is worked out from what the trade really made");
    assert.ok(usd(run.ownerGained) > 5, `the owner is paid $${usd(run.ownerGained).toFixed(2)}`);
    assert.equal(built.refund, (built.backrun.payment * 9n) / 10n);
  });

  test("a rival who offers more gets the place, and ours costs nothing", async () => {
    // A second searcher with a contract of its own, who offers 95% where we offer 70%.
    const rival = privateKeyToAccount(generatePrivateKey());
    await chain.rpc("anvil_setBalance", [rival.address, "0x" + (10n ** 19n).toString(16)]);
    const theirs = await chain.deploy(m.contracts.executor, [rival.address, rival.address]);
    const { event } = await node.protect(await v2SwapOf(two, W, units(4)), { amounts: true });
    await nextHint();
    const nonce = await chain.client.getTransactionCount({ address: chain.addresses[OPERATOR] });
    const run = await backrun(event, {
      rivals: async (plan) => {
        const raw = await rival.signTransaction({
          type: "eip1559", chainId: 31337, nonce: 0, to: theirs, gas: 1_500_000n, maxFeePerGas: 2n * GWEI, maxPriorityFeePerGas: 0n,
          data: backrunData(plan.cycles, plan.maxIn, 1n, 0.95),
        });
        const { body, headers } = await bundleRequest(backrunBundle(plan.id, [raw], (await head()) + 1), rival);
        const reply = await (await fetch(node.url, { method: "POST", body, headers })).json();
        assert.ok(reply.result.bundleHash);
      },
    });

    assert.equal(run.built.backrun.signer, rival.address);
    assert.deepEqual(run.built.left, [{ signer: operator.identity.address, why: "another bundle pays more" }]);
    assert.equal(run.sent.missed, true);
    assert.equal(run.operatorSpent, 0n);
    assert.equal(run.ownerGained, 0n);
    assert.equal(await chain.client.getTransactionCount({ address: chain.addresses[OPERATOR] }), nonce);
    assert.ok(run.built.refund > 0n, "the sender is refunded all the same, by whoever won");
  });

  test("a cycle that does not start with the wrapped coin pays the builder with the operator's coin, sent along", async () => {
    // A trade between the stablecoin and X: no route through the wrapped coin, so no share of the profit can be paid in the coin.
    const { event } = await node.protect(await v2SwapOf(four, S, units(12_000)), { amounts: true });
    await nextHint();
    const run = await backrun(event);
    const { plan, call, built, sent } = run;

    assert.equal(plan.base, S);
    assert.equal(call.tipShare, 0);
    assert.ok(call.value > 0n);
    assert.ok(Math.abs(usd(call.value) - call.expected.tipUsd) < 0.01, "70% of what the bot expects above the gas");
    assert.equal(sent.ok, true);
    assert.equal(built.backrun.payment, call.value, "the builder is paid exactly what was offered");
    assert.equal(run.operatorSpent, call.value + sent.feeWei, "which the operator pays, with the gas");
    assert.ok(run.ownerGained >= call.minProfit, "and the owner gets at least the gas and the tip back, in the stablecoin");
    assert.ok(Number(run.ownerGained) / 1e18 - usd(run.operatorSpent) > 1, "which leaves a profit");
  });

  test("the coin sent along comes back when the trade is not made", async () => {
    // The same again, but somebody else trades first in the block and the gap is not what the hint said.
    const { event } = await node.protect(await v2SwapOf(four, S, units(12_000)), { amounts: true });
    await nextHint();
    const plan = await planBackrun(bot, event);
    const call = backrunCall(plan, bot.engine, { share: SHARE });
    // Asked of the chain as it stands, before the announced transaction: there is no gap yet.
    const result = await chain.client.call({ account: chain.addresses[OPERATOR], to: executor, data: call.data, value: call.value, gas: call.gas }).then(() => "made", () => "reverted");
    assert.equal(result, "reverted", "and a call that reverts moves no coin");
    await node.build();
    await follow();
  });
});

describe("what cannot be done", () => {
  test("a bundle is only ever built with the announced transaction first, and the node takes no other", async () => {
    const id = "0x" + "ab".repeat(32);
    const ours = "0x02" + "cd".repeat(40);
    assert.throws(() => backrunBundle(undefined, [ours], 10), /names the announced transaction/);
    assert.throws(() => backrunBundle(id, [], 10), /needs our signed transaction/);
    assert.throws(() => backrunBundle(id, [ours], 10, 9), /cannot come before/);
    const good = backrunBundle(id, [ours], 10, 12);
    assert.deepEqual(good, { version: "v0.1", inclusion: { block: "0xa", maxBlock: "0xc" }, body: [{ hash: id }, { tx: ours, canRevert: false }] });
    assert.equal(isBehind(good), true);
    assert.equal(refusal(good), null);

    // What a front-run or a sandwich would look like. Neither passes the bot's own check, nor the node's.
    const inFront = { ...good, body: [{ tx: ours, canRevert: false }, { hash: id }] };
    const around = { ...good, body: [{ tx: ours, canRevert: false }, { hash: id }, { tx: ours, canRevert: false }] };
    const alone = { ...good, body: [{ hash: id }] };
    for (const bundle of [inFront, around, alone]) {
      assert.equal(isBehind(bundle), false);
      assert.equal(refusal(bundle), "invalid bundle body");
      const { body, headers } = await bundleRequest(bundle, operator.identity);
      const reply = await (await fetch(node.url, { method: "POST", body, headers })).json();
      assert.equal(reply.error.message, "invalid bundle body");
    }

    // A request that is not signed, or signed by another key than it names, is not taken either.
    const { body, headers } = await bundleRequest(good, operator.identity);
    const unsigned = await (await fetch(node.url, { method: "POST", body })).json();
    assert.equal(unsigned.error.message, "invalid signature");
    const forged = await (await fetch(node.url, { method: "POST", body, headers: { "X-Flashbots-Signature": chain.addresses[0] + ":" + headers["X-Flashbots-Signature"].split(":")[1] } })).json();
    assert.equal(forged.error.message, "invalid signature");
    assert.ok((await (await fetch(node.url, { method: "POST", body, headers })).json()).result.bundleHash);
    node.bundles.length = 0;
  });

  test("the contract's `backrun` is the operator's alone, and reverts where there is nothing or the terms are wrong", async () => {
    await follow();
    const call = (from, cycles, maxIn, minProfit, share) =>
      chain.client.call({ account: from, to: executor, data: backrunData(cycles, maxIn, minProfit, share), gas: 3_000_000n }).then(
        ({ data }) => BigInt(data),
        (error) => {
          const data = error.walk?.((e) => e.data)?.data;
          const name = typeof data === "string" && data.length >= 10 ? artifact.abi.find((item) => item.type === "error" && data.startsWith(selectorOf(item)))?.name : null;
          return name ?? "reverted";
        },
      );
    const viaW = cyclesThrough(bot.book, bot.book.pools.get(two), W);
    const viaX = cyclesThrough(bot.book, bot.book.pools.get(four), S);
    const lots = (cycles) => cycles.map(() => units(1));
    const operatorAddress = chain.addresses[OPERATOR];

    // The pools are level after the trades above, to within what a trade's gas costs: it reverts (and a builder would leave it out).
    assert.equal(await call(operatorAddress, viaW, lots(viaW), units(0.005), 0), "Unprofitable");
    // Somebody opens a gap in the open, and now it pays.
    await m.v2Swap(two, W, units(4));
    await m.v2Swap(four, S, units(9000));
    await follow();
    assert.ok((await call(operatorAddress, viaW, lots(viaW), 1n, 0.5)) > 0n);
    assert.ok((await call(chain.addresses[OWNER], viaW, lots(viaW), 1n, 0.5)) > 0n, "the owner may call it too");
    assert.equal(await call(chain.addresses[0], viaW, lots(viaW), 1n, 0.5), "NotOperator");
    assert.equal(await call(operatorAddress, viaW, lots(viaW), units(50), 0.5), "Unprofitable", "less than the least it must make");
    assert.equal(await call(operatorAddress, viaW, lots(viaW).slice(1), 1n, 0.5), "BadPath", "one limit for each cycle");
    assert.equal(await call(operatorAddress, [], [], 1n, 0.5), "BadPath");
    assert.equal(await call(operatorAddress, viaW, lots(viaW), 1n, 1.5), "BadPath", "more than all of it cannot be offered");
    assert.equal(await call(operatorAddress, [...viaW, ...viaX], lots([...viaW, ...viaX]), 1n, 0), "BadPath", "cycles that start with different tokens");
    // With a share, the trade must also cover what its own transaction costs at the price of gas it
    // pays, whatever the caller said the gas would be: asked at 0 and at 20 gwei, with "1 wei" as the least.
    const priced = (gasPrice, share) =>
      chain.client.call({ account: operatorAddress, to: executor, data: backrunData(viaW, lots(viaW), 1n, share), gas: 3_000_000n, gasPrice }).then(({ data }) => BigInt(data), () => "reverted");
    const gasUsed = await chain.client.estimateGas({ account: operatorAddress, to: executor, data: backrunData(viaW, lots(viaW), 1n, 0.5) });
    const [free, dear] = [await priced(0n, 0.5), await priced(20n * GWEI, 0.5)];
    assert.ok(typeof free === "bigint" && typeof dear === "bigint" && dear > free, "the owner keeps more when gas is dear: the builder's half is of what is left above the gas");
    const counted = ((dear - free) * 2n) / (20n * GWEI); // the gas the contract counted
    assert.ok(counted > (gasUsed * 6n) / 10n && counted < gasUsed + 100_000n, `it counted ${counted} gas, the transaction uses about ${gasUsed}`);
    // At a price of gas the gap cannot pay, it reverts, where without a share it would trade at a loss for whoever pays the gas.
    assert.equal(await priced(100_000n * GWEI, 0.5), "reverted");
    assert.ok(typeof (await priced(100_000n * GWEI, 0)) === "bigint", "no share, no such check: `minProfit` alone decides");

    // A share is paid in the coin, by unwrapping: a cycle in another token can pay none.
    assert.ok((await call(operatorAddress, viaX, viaX.map(() => units(2000)), 1n, 0)) > 0n);
    assert.equal(await call(operatorAddress, viaX, viaX.map(() => units(2000)), 1n, 0.5), "reverted");
  });
});

describe("the program itself, with MEVSHARE=1", () => {
  const RUNNER = fileURLToPath(new URL("../arb/run.mjs", import.meta.url));
  let folder, chainFile;

  before(async () => {
    // A world of its own, with every pool level: the only gaps are those the announced transactions open.
    await end();
    await world();
    folder = mkdtempSync(join(tmpdir(), "arb-backrun-"));
    chainFile = join(folder, "local.json");
    // A chain described in a file, with its MEV-Share node, as a user would add one of their own.
    writeFileSync(
      chainFile,
      JSON.stringify({
        name: "local", id: 31337, http: chain.url, ws: chain.url.replace("http", "ws"), logChunk: 1000, blockSeconds: 1, settleMs: 20,
        multicall: m.multicall, native: W, nativeUsdHint: 2000, bases: settings.bases,
        mevshare: { stream: node.url, relays: [node.url] },
      }),
    );
  });
  after(() => folder && rmSync(folder, { recursive: true, force: true }));

  /** Starts the runner and returns what it prints, a way to wait for a line, and a way to stop it. */
  function run(args, extra = {}) {
    const log = join(folder, `run-${Date.now()}.jsonl`);
    const env = { ...process.env, MEVSHARE: "1", ARB_LOG: log, ARB_MODEL: "0", MIN_NET_USD: "0.5", BACKFILL_SECONDS: "3600", ...extra };
    const child = spawn(process.execPath, [RUNNER, chainFile, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const until = async (pattern, ms = 20_000) => {
      for (const deadline = Date.now() + ms; Date.now() < deadline; await new Promise((r) => setTimeout(r, 25))) {
        const found = output.match(pattern);
        if (found) return found;
      }
      throw new Error(`the runner never printed ${pattern}. It printed:\n${output}`);
    };
    const stop = () => new Promise((resolve) => (child.once("exit", resolve), child.kill("SIGINT")));
    const events = () => readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    return { until, stop, events, printed: () => output };
  }

  /** The bundle the runner sends to the node, once it is there. */
  async function bundleFrom(runner) {
    for (const deadline = Date.now() + 10_000; node.bundles.length === 0; await new Promise((r) => setTimeout(r, 20))) {
      if (Date.now() > deadline) throw new Error("no bundle arrived:\n" + runner.printed());
    }
    return node.bundles[0];
  }

  test("dry run: says what it would offer behind an announced transaction, and sends nothing", async () => {
    const runner = run([]);
    try {
      await runner.until(/MEV-Share: listening/);
      await runner.until(/MEV-Share stream connected/);
      const { hash } = await node.protect(await v2SwapOf(four, S, units(12_000)), { amounts: true });
      const said = await runner.until(/hint (0x[0-9a-f]{8}) .*a gap of \$([\d.]+) \(gas \$[\d.]+\): 70% offered, \$([\d.]+), keeping \$([\d.]+)/);
      assert.equal(said[1], hintId(hash).slice(0, 10));
      assert.ok(Number(said[2]) > 20, "a gap of $" + said[2]);
      const [built] = await node.build();
      assert.equal(built.backrun, null);
      await runner.until(/announced 0x[0-9a-f]{8} is in #\d+, place 0, \d+ blocks after the plan; right behind it: nothing/);
    } finally {
      await runner.stop();
    }
    assert.equal(node.bundles.length + node.refused.length, 0, "not one request reached the node");
    const kinds = runner.events().map((e) => e.event);
    assert.ok(kinds.includes("backrun-plan") && kinds.includes("backrun-landed"), kinds.join());
    assert.ok(!kinds.includes("backrun-sent"));
    assert.match(runner.printed(), /MEV-Share: 1 hints, 1 gaps planned from announced amounts, 0 from a pool alone/);
  });

  test("--live: sends the bundle with the operator's key, lands right behind, and the owner is paid", async () => {
    const owner = chain.addresses[OWNER];
    const identity = generatePrivateKey(); // a key that holds nothing: it only names the sender to the node
    const runner = run(["--live"], { PRIVATE_KEY: KEYS[OPERATOR], EXECUTOR: executor, RELAY_KEY: identity, BACKRUN_SHARE: "0.6" });
    try {
      await runner.until(/MEV-Share: bundles behind announced transactions go to http:\/\/127\.0\.0\.1:\d+, offering 60% of what each makes above its gas\n/);
      await runner.until(/MEV-Share stream connected/);
      const had = await balance(W, owner);
      const { hash } = await node.protect(await v3SwapOf(three, X, units(20_000)), { amounts: true });
      await runner.until(/hint 0x[0-9a-f]{8} .*a gap of \$/);
      const { bundle, signer } = await bundleFrom(runner);
      assert.equal(signer, privateKeyToAccount(identity).address, "the request is signed by the key kept for that, not the operator's");
      assert.deepEqual(bundle.body[0], { hash: hintId(hash) });
      assert.equal(bundle.body.length, 2);
      const { functionName, args } = decodeFunctionData({ abi: artifact.abi, data: parseTransaction(bundle.body[1].tx).data });
      assert.equal(functionName, "backrun");
      assert.equal(args[3], 600_000n, "60% of what it makes above the gas, offered for the place");
      const [built] = await node.build();
      await runner.until(/bundle 0x[0-9a-f]{8}: SUCCEEDED in block \d+, place 1/);
      await runner.until(/announced 0x[0-9a-f]{8} is in #\d+, place 0, \d+ blocks after the plan; right behind it: ours/);
      assert.ok(built.backrun.payment > 0n && built.refund === (built.backrun.payment * 9n) / 10n);
      assert.ok((await balance(W, owner)) > had, "the owner was paid");
    } finally {
      await runner.stop();
    }
    const sent = runner.events().filter((e) => e.event === "backrun-sent");
    assert.equal(sent.length, 1);
    assert.equal(sent[0].ok, true);
    assert.match(runner.printed(), /1 bundles offered, 1 made/);
  });

  test("--live with BACKRUN_KEY and BACKRUN_EXECUTOR: the backruns have a key and a contract of their own", async () => {
    const owner = chain.addresses[OWNER];
    const key = generatePrivateKey();
    const second = privateKeyToAccount(key);
    await chain.rpc("anvil_setBalance", [second.address, "0x" + (10n ** 19n).toString(16)]);
    const own = (await chain.deploy(m.contracts.executor, [owner, second.address])).toLowerCase();
    const runner = run(["--live"], { PRIVATE_KEY: KEYS[OPERATOR], EXECUTOR: executor, BACKRUN_KEY: key, BACKRUN_EXECUTOR: own });
    try {
      await runner.until(/offering 70% of what each makes above its gas, with a key and a contract of their own/);
      await runner.until(/MEV-Share stream connected/);
      const had = await balance(W, owner);
      await node.protect(await v2SwapOf(one, W, units(5)), { amounts: true });
      const { bundle } = await bundleFrom(runner);
      assert.equal(parseTransaction(bundle.body[1].tx).to.toLowerCase(), own);
      const [built] = await node.build();
      await runner.until(/bundle 0x[0-9a-f]{8}: SUCCEEDED in block \d+, place 1/);
      assert.equal(built.backrun.receipts[0].from.toLowerCase(), second.address.toLowerCase());
      assert.equal(await chain.client.getTransactionCount({ address: second.address }), 1);
      assert.ok((await balance(W, owner)) > had, "the same owner was paid");
    } finally {
      await runner.stop();
    }
  });

  test("--live with an operator that cannot pay for the bundle: it is not offered, and the program says why", async () => {
    const owner = chain.addresses[OWNER];
    const key = generatePrivateKey(); // holds nothing
    const poor = privateKeyToAccount(key);
    const own = (await chain.deploy(m.contracts.executor, [owner, poor.address])).toLowerCase();
    const runner = run(["--live"], { PRIVATE_KEY: KEYS[OPERATOR], EXECUTOR: executor, BACKRUN_KEY: key, BACKRUN_EXECUTOR: own });
    try {
      await runner.until(/MEV-Share stream connected/);
      // A gap between the two pools of the stable token: the builder is paid with the operator's coin.
      await node.protect(await v2SwapOf(four, S, units(40_000)), { amounts: true });
      await runner.until(/hint 0x[0-9a-f]{8}: not offered, the operator holds 0\.00000 of the coin and this bundle needs \d+\.\d+, \d+\.\d+ of it for the builder/);
      assert.equal(node.bundles.length, 0, "nothing reached the node");
      await node.build(); // the announced transaction goes in alone
    } finally {
      await runner.stop();
    }
    assert.equal(runner.events().filter((e) => e.event === "backrun-sent").length, 0);
    assert.equal(await chain.client.getTransactionCount({ address: poor.address }), 0);
  });

  test("MEVSHARE=1 on a chain without MEV-Share stops with an explanation", async () => {
    const plain = join(folder, "plain.json");
    writeFileSync(plain, JSON.stringify({ ...JSON.parse(readFileSync(chainFile, "utf8")), mevshare: undefined }));
    const child = spawn(process.execPath, [RUNNER, plain], { env: { ...process.env, MEVSHARE: "1" }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stderr.on("data", (chunk) => (output += chunk));
    const code = await new Promise((resolve) => child.once("exit", resolve));
    assert.equal(code, 1);
    assert.match(output, /MEV-Share is not on local/);
  });
});

function selectorOf(item) {
  return keccak256(new TextEncoder().encode(`${item.name}(${item.inputs.map((input) => input.type).join(",")})`)).slice(0, 10);
}
