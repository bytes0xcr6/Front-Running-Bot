// End to end, on a local chain with the real Uniswap V2 and V3 contracts:
// the bot reads events, finds the trade, rehearses it and sends it, and the
// money that arrives is exactly what it predicted.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { encodeFunctionData, parseAbi } from "viem";
import { Bot } from "../arb/bot.mjs";
import { ALL_TOPICS } from "../arb/events.mjs";
import { artifact, attemptData, executeData, outlook, rehearse } from "../arb/executor.mjs";
import { operatorOf, sendTrade } from "../arb/send.mjs";
import { deploy } from "../scripts/deploy.mjs";
import { ABI, KEYS, logsByBlock, market, startChain, units } from "./helpers/chain.mjs";

const OWNER = 1; // wallet that receives the profit
const OPERATOR = 2; // wallet the bot signs with
const STRANGER = 3;

let chain, m, W, executor;

before(async () => {
  chain = await startChain();
  m = await market(chain);
  W = await m.token("WETH");
  executor = await m.executor();
});
after(() => chain?.stop());

const balance = (token, holder) => chain.read(token, ABI.token, "balanceOf", [holder]);
const blockNumber = async () => Number(await chain.client.getBlockNumber());

/** A bot that has read every event since `fromBlock`. Returns it and what it confirmed last. */
async function scan(fromBlock, { bases, minNetUsd = 0.01, upTo = Infinity, alsoOnNewest = false } = {}) {
  const settings = { native: W, nativeUsdHint: 2000, bases: bases ?? { [W]: { symbol: "WETH", decimals: 18, stable: false } } };
  const account = { executor, from: chain.addresses[OPERATOR], pretend: false };
  const bot = new Bot(chain.rpc, settings, account, { multicall: m.multicall, minNetUsd, alsoOnNewest });
  bot.engine.gasPrice = 1_000_000_000n;
  // Trades are rehearsed on the block they were found in: what counts is what the bot finds in the newest one.
  let confirmed = [];
  for (const logs of await logsByBlock(chain, ALL_TOPICS, fromBlock)) {
    if (Number(logs[0].blockNumber) <= upTo) confirmed = await bot.onLogs(logs);
  }
  return { bot, confirmed };
}

/** Sends the trade from the operator and returns what the owner gained. */
async function execute(trade, token = W) {
  const owner = chain.addresses[OWNER];
  const had = await balance(token, owner);
  const receipt = await chain.send(OPERATOR, { to: executor, data: executeData(trade.cycle, trade.amountIn, 0n) });
  return { gained: (await balance(token, owner)) - had, receipt };
}

async function assertExact(trade, token = W) {
  assert.equal(trade.profit, trade.predicted, "the node's rehearsal matches the bot's own math");
  const { gained } = await execute(trade, token);
  assert.equal(gained, trade.profit, "the owner receives exactly the rehearsed profit");
  assert.equal(await balance(token, executor), 0n, "the contract keeps nothing");
  for (const { pool } of trade.cycle) {
    for (const t of [pool.token0, pool.token1]) assert.equal(await balance(t, executor), 0n);
  }
}

describe("finds and executes arbitrage", () => {
  test("between two V2 pairs", async () => {
    const start = await blockNumber();
    const X = await m.token("X");
    const cheap = await m.v2Pair(W, X, units(100), units(100_000), 0);
    const dear = await m.v2Pair(W, X, units(100), units(105_000), 1);
    await m.v2Swap(cheap, W, units(0.01));
    await m.v2Swap(dear, W, units(0.01));

    const { confirmed } = await scan(start);
    assert.equal(confirmed.length, 1);
    assert.equal(confirmed[0].cycle.length, 2);
    assert.ok(confirmed[0].profit > units(0.02), "a 5% gap on 100 WETH of depth leaves more than 0.02 WETH");
    await assertExact(confirmed[0]);

    // The trade moved both prices together: nothing is left to take.
    const again = await scan(start);
    assert.equal(again.confirmed.length, 0);
    await assert.rejects(execute(confirmed[0]), "repeating the same trade reverts");
  });

  test("V3 pool first (it lends the tokens), V2 pair second", async () => {
    const start = await blockNumber();
    const X = await m.token("X");
    const pair = await m.v2Pair(W, X, units(100), units(100_000), 0);
    await m.v2Swap(pair, W, units(0.01));
    const pool = await m.v3Pool(W, X, units(1), units(950));
    await m.v3Swap(pool, W, units(0.001));

    const { confirmed } = await scan(start);
    assert.equal(confirmed.length, 1);
    assert.equal(confirmed[0].cycle[0].pool.address, pair, "buys X where it is cheap in WETH terms");
    await assertExact(confirmed[0]);
  });

  test("V2 pair first, V3 pool second", async () => {
    const start = await blockNumber();
    const X = await m.token("X");
    const pair = await m.v2Pair(W, X, units(100), units(100_000), 0);
    await m.v2Swap(pair, W, units(0.01));
    const pool = await m.v3Pool(W, X, units(1), units(1050));
    await m.v3Swap(pool, W, units(0.001));

    const { confirmed } = await scan(start);
    assert.equal(confirmed.length, 1);
    assert.equal(confirmed[0].cycle[0].pool.address, pool);
    assert.ok(confirmed[0].cycle[0].pool.v3);
    await assertExact(confirmed[0]);
  });

  test("through a V3 pool whose liquidity changes along the way (crossing ticks)", async () => {
    const X = await m.token("X");
    const pair = await m.v2Pair(W, X, units(4000), units(4_000_000), 0); // deep, so the V3 pool does most of the moving
    const pool = await m.v3Pool(W, X, units(1), units(1060), 3000, units(3000), 6000);
    // Positions that begin and end near the price, so the trade meets several changes of liquidity.
    await m.v3Position(pool, 120, 120, units(9000));
    await m.v3Position(pool, 180, 180, units(2000));
    await m.v3Position(pool, 600, 60, units(5000));
    await m.v3Position(pool, -60, 480, units(7000));
    await m.v3Position(pool, 240, -120, units(4000));
    const start = await blockNumber(); // the bot starts here: it never saw those positions being created
    await m.v2Swap(pair, W, units(0.01));
    await m.v3Swap(pool, W, units(0.001));
    const [, tickBefore] = await chain.read(pool, ABI.pool, "slot0");

    const { bot, confirmed } = await scan(start);
    assert.equal(confirmed.length, 1);
    const known = bot.book.pools.get(pool).ticks;
    assert.ok(known.list.length >= 5, "the bot read where the pool's liquidity changes near the price");
    await assertExact(confirmed[0]);
    const [, tickAfter] = await chain.read(pool, ABI.pool, "slot0");
    const crossed = known.list.filter((t) => (t > tickBefore) !== (t > tickAfter)).length;
    assert.ok(crossed >= 3, `the trade crossed ${crossed} ticks and still matched to the last unit`);
  });

  test("keeps a V3 pool's ticks up to date as positions come and go", async () => {
    const X = await m.token("X");
    const pair = await m.v2Pair(W, X, units(400), units(400_000), 0);
    const pool = await m.v3Pool(W, X, units(1), units(1060), 3000, units(3000), 6000);
    const start = await blockNumber();
    await m.v2Swap(pair, W, units(0.01));
    await m.v3Swap(pool, W, units(0.001));
    const { bot } = await scan(start); // loads the pool's ticks
    assert.equal(bot.book.pools.get(pool).ticks.list.length, 0, "no tick in use near the price yet");

    // Positions created after the bot loaded the pool reach it as events only.
    const from = await blockNumber();
    await m.v3Position(pool, 120, 120, units(9000));
    await m.v3Position(pool, 600, 60, units(5000));
    await m.v3Position(pool, -60, 480, units(7000));
    await m.v2Swap(pair, W, units(0.01));
    let confirmed = [];
    for (const logs of await logsByBlock(chain, ALL_TOPICS, from + 1)) {
      const found = await bot.onLogs(logs);
      if (found.length) confirmed = found;
    }
    // Three positions add three ticks near the price (two share one) and two far away, which
    // the bot only reads if the trade it finds reaches the edge of what it knows.
    const known = bot.book.pools.get(pool).ticks.list.length;
    assert.ok(known === 3 || known === 5, `${known} ticks known`);
    assert.equal(confirmed.length, 1);
    await assertExact(confirmed[0]);
  });

  test("judges a trade on the block it has seen, whatever the node has moved on to", async () => {
    const start = await blockNumber();
    const X = await m.token("X");
    const cheap = await m.v2Pair(W, X, units(100), units(100_000), 0);
    const dear = await m.v2Pair(W, X, units(100), units(105_000), 1);
    await m.v2Swap(cheap, W, units(0.01));
    await m.v2Swap(dear, W, units(0.01));
    const seen = await blockNumber();
    const first = await scan(start);
    await execute(first.confirmed[0]); // the chain moves on: the gap is closed

    // A bot whose events only reach `seen` is right about that block, to the last unit...
    const { bot, confirmed } = await scan(start, { upTo: seen });
    assert.equal(bot.block, seen);
    assert.equal(confirmed.length, 1);
    assert.equal(confirmed[0].profit, confirmed[0].predicted);
    assert.equal(confirmed[0].profit, first.confirmed[0].profit);
    // ...and the node's newest block says what sending it now would do.
    const account = { executor, from: chain.addresses[OPERATOR], pretend: false };
    const now = await rehearse(chain.rpc, account, confirmed[0].cycle, confirmed[0].amountIn);
    assert.equal(now.error, "Unprofitable");
    assert.ok(now.reverted && now.have < now.needed);
    // In live mode the bot asks about both blocks at once, and does not send what is already gone.
    const careful = await scan(start, { upTo: seen, alsoOnNewest: true });
    assert.equal(careful.confirmed.length, 0);
    assert.equal(careful.bot.stats.gone, 1);
    assert.equal(careful.bot.stats.failed, 0, "the bot was right about the pools: nothing is held against them");
    assert.ok([...careful.bot.book.pools.values()].every((pool) => !pool.strikes));
    // A block the node does not have is not a revert: the caller can tell the two apart.
    const future = await rehearse(chain.rpc, account, confirmed[0].cycle, confirmed[0].amountIn, { block: seen + 1000, tries: 2, waitMs: 1 });
    assert.ok(future.error && !future.reverted);
  });

  test("notices that a V3 pool's fee is no longer the one it knew, and works the trade out again", async () => {
    const X = await m.token("X");
    const pair = await m.v2Pair(W, X, units(100), units(100_000), 0);
    const pool = await m.v3Pool(W, X, units(1), units(1050));
    const start = await blockNumber();
    await m.v2Swap(pair, W, units(0.01));
    await m.v3Swap(pool, W, units(0.001));
    const { bot } = await scan(start);

    // As on exchanges whose fee moves with the market: the bot's figure is out of date.
    const known = bot.book.pools.get(pool);
    assert.equal(known.fee, 3000n);
    known.fee = 500n;
    known.feeReadAt = 0;
    const from = await blockNumber();
    await m.v2Swap(pair, W, units(0.01));
    let confirmed = [];
    for (const logs of await logsByBlock(chain, ALL_TOPICS, from + 1)) confirmed = await bot.onLogs(logs);

    assert.equal(known.fee, 3000n, "read again from the pool");
    assert.ok(known.feeMoves, "and from now on read before every trade through it");
    assert.equal(confirmed.length, 1);
    await assertExact(confirmed[0]);
  });

  test("sends the trade the way live mode does, and reports a rival getting there first", async () => {
    const start = await blockNumber();
    const X = await m.token("X");
    const cheap = await m.v2Pair(W, X, units(100), units(100_000), 0);
    const dear = await m.v2Pair(W, X, units(100), units(105_000), 1);
    await m.v2Swap(cheap, W, units(0.01));
    await m.v2Swap(dear, W, units(0.01));
    const { bot, confirmed } = await scan(start);
    const [trade] = confirmed;
    const owner = chain.addresses[OWNER];
    const had = await balance(W, owner);
    const how = { gasPrice: bot.engine.gasPrice, nativeUsd: bot.engine.nativeUsd, tipShare: 0.3, waitMs: 20 };
    // Watch what it asks the node: sending must not take a round of questions each time.
    const asked = [];
    const rpc = (method, params) => (asked.push(method), chain.rpc(method, params));
    const operator = operatorOf({ account: chain.wallets[OPERATOR].account, rpc, executor });

    const sent = await sendTrade(operator, trade, how);
    assert.equal(sent.ok, true);
    assert.equal((await balance(W, owner)) - had, trade.profit);
    const transaction0 = await chain.client.getTransaction({ hash: sent.hash });
    // Sent as `attempt`, the contract also looks at each pool first: the limit allows for the rehearsed gas and the look.
    assert.ok(transaction0.gas >= trade.gas + 60_000n && sent.gasUsed < transaction0.gas, `gas used ${sent.gasUsed}, limit ${transaction0.gas}, rehearsed ${trade.gas}`);
    const transaction = transaction0;
    assert.ok(transaction.maxPriorityFeePerGas > 0n, "part of the profit is offered as a tip");
    const tipUsd = (Number(transaction.maxPriorityFeePerGas * sent.gasUsed) / 1e18) * bot.engine.nativeUsd; // paid on the gas used
    assert.ok(tipUsd <= trade.netUsd * 0.3 + 1e-9, "never more than the agreed share of the profit");

    // The same trade again: the gap is closed, as if a rival had been faster.
    asked.length = 0;
    const again = await sendTrade(operator, trade, how);
    assert.deepEqual([...new Set(asked)], ["eth_sendRawTransaction", "eth_getTransactionReceipt"], "signed here, with the count it keeps: one request to send");
    assert.equal(again.ok, false);
    assert.equal(again.late, true, "the contract looked, found nothing and stopped");
    assert.ok(again.gasUsed * 3n < sent.gasUsed, "for a fraction of the gas");
    assert.equal((await balance(W, owner)) - had, trade.profit, "nothing more is gained and nothing is lost but that gas");
  });

  test("sends a trade through pools it already knows without waiting for the rehearsal", async () => {
    const start = await blockNumber();
    const X = await m.token("X");
    const cheap = await m.v2Pair(W, X, units(100), units(100_000), 0);
    const dear = await m.v2Pair(W, X, units(100), units(105_000), 1);
    await m.v2Swap(cheap, W, units(0.01));
    await m.v2Swap(dear, W, units(0.01));
    const settings = { native: W, nativeUsdHint: 2000, bases: { [W]: { symbol: "WETH", decimals: 18, stable: false } } };
    const bot = new Bot(chain.rpc, settings, { executor, from: chain.addresses[OPERATOR], pretend: false }, { multicall: m.multicall });
    bot.engine.gasPrice = 1_000_000_000n;
    const quick = [];
    bot.onQuick = (candidate) => quick.push(candidate);
    const feed = async (from) => {
      let confirmed = [];
      for (const logs of await logsByBlock(chain, ALL_TOPICS, from)) confirmed = await bot.onLogs(logs);
      return confirmed;
    };

    // First time through these pairs: nothing is taken on trust, the node rehearses it.
    const [first] = await feed(start);
    assert.equal(quick.length, 0);
    assert.equal(first.profit, first.predicted);
    const mark = await blockNumber();
    await execute(first);

    // A trader opens the gap again. The pairs are known to be sound now.
    await m.v2Swap(dear, W, units(3));
    const owner = chain.addresses[OWNER];
    const had = await balance(W, owner);
    let sending;
    bot.onQuick = (candidate) => {
      quick.push(candidate);
      // Sent the moment it is found: no rehearsal has come back yet, so there is no measured gas.
      assert.equal(candidate.gas, undefined);
      const how = { gasPrice: bot.engine.gasPrice, nativeUsd: bot.engine.nativeUsd, gasGuess: bot.engine.gasGuess(candidate.cycle), waitMs: 20 };
      sending = sendTrade(operatorOf({ account: chain.wallets[OPERATOR].account, rpc: chain.rpc, executor }), candidate, how);
    };
    await feed(mark + 1);
    assert.equal(quick.length, 1);
    assert.equal(bot.stats.quick, 1);
    const sent = await sending;
    assert.equal(sent.ok, true);
    assert.equal((await balance(W, owner)) - had, quick[0].profit, "and it leaves exactly what the bot worked out");
    // Its gas was a guess, yet the tip stays within the agreed share of the profit.
    const transaction = await chain.client.getTransaction({ hash: sent.hash });
    const tipUsd = (Number(transaction.maxPriorityFeePerGas * sent.gasUsed) / 1e18) * bot.engine.nativeUsd;
    assert.ok(tipUsd > 0 && tipUsd <= quick[0].netUsd * 0.3 + 1e-9, `tip $${tipUsd.toFixed(4)} of $${quick[0].netUsd.toFixed(4)}`);
    assert.ok(Number(transaction.maxPriorityFeePerGas * transaction.gas) / 1e18 * bot.engine.nativeUsd <= quick[0].netUsd * 0.3 + 1e-9, "even if it used its whole gas limit");

    // A trade that then fails on the chain takes the trust away.
    bot.distrust(quick[0].cycle);
    assert.ok(quick[0].cycle.every(({ pool }) => !pool.proven));
  });

  test("never takes on trust a token that charges a transfer fee", async () => {
    const start = await blockNumber();
    const taxed = await m.token("TAX", 300);
    const cheap = await m.v2Pair(W, taxed, units(100), units(100_000), 0);
    const dear = await m.v2Pair(W, taxed, units(100), units(104_000), 1);
    await m.v2Swap(cheap, W, units(0.01));
    await m.v2Swap(dear, W, units(0.01));
    const settings = { native: W, nativeUsdHint: 2000, bases: { [W]: { symbol: "WETH", decimals: 18, stable: false } } };
    const bot = new Bot(chain.rpc, settings, { executor, from: chain.addresses[OPERATOR], pretend: false }, { multicall: m.multicall });
    bot.engine.gasPrice = 1_000_000_000n;
    let quick = 0;
    bot.onQuick = () => quick++;
    for (let round = 0; round < 2; round++) {
      const mark = round === 0 ? start : await blockNumber();
      if (round === 1) await m.v2Swap(dear, W, units(0.01));
      for (const logs of await logsByBlock(chain, ALL_TOPICS, mark)) await bot.onLogs(logs);
    }
    assert.ok(bot.stats.failed >= 1, "the node refuses it every time");
    assert.equal(quick, 0);
  });

  test("between two V3 pools with different fees", async () => {
    const start = await blockNumber();
    const X = await m.token("X");
    const a = await m.v3Pool(W, X, units(1), units(1000), 500);
    const b = await m.v3Pool(W, X, units(1), units(1040), 3000);
    await m.v3Swap(a, W, units(0.001));
    await m.v3Swap(b, W, units(0.001));

    const { confirmed } = await scan(start);
    assert.equal(confirmed.length, 1);
    await assertExact(confirmed[0]);
  });

  test("around a triangle of three pools", async () => {
    const start = await blockNumber();
    const X = await m.token("X");
    const Y = await m.token("Y");
    const wx = await m.v2Pair(W, X, units(100), units(100_000), 0);
    const xy = await m.v2Pair(X, Y, units(100_000), units(220_000), 0); // 2.2 Y per X: X is dear here
    const yw = await m.v3Pool(Y, W, units(2000), units(1)); // 2000 Y per WETH
    await m.v2Swap(wx, W, units(0.01));
    await m.v2Swap(xy, X, units(1));
    await m.v3Swap(yw, W, units(0.001));

    const { confirmed } = await scan(start);
    assert.equal(confirmed.length, 1);
    assert.equal(confirmed[0].cycle.length, 3);
    await assertExact(confirmed[0]);
  });

  test("starting from a stablecoin whose transfer returns nothing (like USDT)", async () => {
    const start = await blockNumber();
    const usdt = await chain.deploy(m.contracts.noReturnToken);
    const X = await m.token("X");
    const cheap = await m.v2Pair(usdt, X, 200_000n * 10n ** 6n, units(100_000), 0);
    const dear = await m.v2Pair(usdt, X, 210_000n * 10n ** 6n, units(100_000), 1);
    for (const pair of [cheap, dear]) await m.v2Swap(pair, usdt, 10n ** 6n);

    const { confirmed } = await scan(start, { bases: { [usdt]: { symbol: "USDT", decimals: 6, stable: true } } });
    assert.equal(confirmed.length, 1);
    assert.ok(confirmed[0].netUsd > 40, "a 5% gap on a 200k pool leaves about 47 USDT");
    await assertExact(confirmed[0], usdt);
  });

  test("never loses on a token that charges a transfer fee", async () => {
    const start = await blockNumber();
    const taxed = await m.token("TAX", 300); // burns 3% of every transfer
    const cheap = await m.v2Pair(W, taxed, units(100), units(100_000), 0);
    const dear = await m.v2Pair(W, taxed, units(100), units(104_000), 1);
    await m.v2Swap(cheap, W, units(0.01));
    await m.v2Swap(dear, W, units(0.01));

    const owner = chain.addresses[OWNER];
    const had = await balance(W, owner);
    const { bot, confirmed } = await scan(start);
    // The bot's arithmetic sees a 4% gap, but two taxed transfers eat 6%.
    assert.equal(bot.stats.candidates, 1);
    assert.equal(confirmed.length, 0, "the rehearsal on the node rejects it");
    assert.equal(bot.stats.failed, 1);
    assert.equal(await balance(W, owner), had);
  });
});

describe("decides on the spot, inside the transaction", () => {
  const MAX = 2n ** 200n;
  const asOperator = () => ({ executor, from: chain.addresses[OPERATOR], pretend: false });
  const attempt = async (cycle, maxIn, minProfit = 0n, token = W) => {
    const owner = chain.addresses[OWNER];
    const had = await balance(token, owner);
    const receipt = await chain.send(OPERATOR, { to: executor, data: attemptData(cycle, maxIn, minProfit) });
    return { gained: (await balance(token, owner)) - had, gasUsed: receipt.gasUsed };
  };
  const gap = async (percent, factories = [0, 1]) => {
    const X = await m.token("X");
    const cheap = await m.v2Pair(W, X, units(100), units(100_000), factories[0]);
    const dear = await m.v2Pair(W, X, units(100), units(100_000 + percent * 1000), factories[1]);
    await m.v2Swap(cheap, W, units(0.01));
    await m.v2Swap(dear, W, units(0.01));
    return { X, cheap, dear };
  };

  test("sizes a trade between two V2 pairs as well as the bot does", async () => {
    const start = await blockNumber();
    await gap(5);
    const { confirmed } = await scan(start);
    const [trade] = confirmed;

    const seen = await outlook(chain.rpc, asOperator(), trade.cycle, MAX);
    const off = seen.amountIn > trade.amountIn ? seen.amountIn - trade.amountIn : trade.amountIn - seen.amountIn;
    assert.ok(off * 1_000_000n < trade.amountIn, "the contract's amount is the bot's best amount, to a millionth");
    const { gained } = await attempt(trade.cycle, MAX);
    assert.ok(gained >= trade.profit - 10n, "and it leaves the same profit");
    assert.ok(gained >= seen.gain - 10n && gained <= seen.gain + 10n, "which is what it said it would");
    assert.equal(await balance(W, executor), 0n, "the contract keeps nothing");
  });

  test("never borrows more than the bot allows", async () => {
    const start = await blockNumber();
    await gap(5);
    const { confirmed } = await scan(start);
    const [trade] = confirmed;
    const tenth = trade.amountIn / 10n;

    const seen = await outlook(chain.rpc, asOperator(), trade.cycle, tenth);
    assert.equal(seen.amountIn, tenth);
    const exact = await rehearse(chain.rpc, asOperator(), trade.cycle, tenth, { withGas: false });
    assert.equal(seen.gain, exact.profit, "for V2 pairs its forecast is the exact result");
    const { gained } = await attempt(trade.cycle, tenth);
    assert.equal(gained, exact.profit);
  });

  test("a gap somebody else already took costs a fraction of a failed trade", async () => {
    const start = await blockNumber();
    await gap(5);
    const { confirmed } = await scan(start);
    const [trade] = confirmed;
    const first = await execute(trade); // the rival

    const late = await attempt(trade.cycle, trade.amountIn);
    assert.equal(late.gained, 0n, "nothing to take");
    assert.ok(late.gasUsed < 45_000n, `looking costs ${late.gasUsed} gas`);
    // The plain call has to try the whole trade to find out.
    const failed = await chain.client.estimateGas({ account: chain.addresses[OPERATOR], to: executor, data: executeData(trade.cycle, trade.amountIn, 0n) }).catch(() => null);
    assert.equal(failed, null, "the plain call reverts");
    assert.ok(late.gasUsed * 2n < first.receipt.gasUsed, "less than half of what the trade itself costs");
  });

  test("when the gap has shrunk, takes what is left instead of reverting", async () => {
    const start = await blockNumber();
    const { dear } = await gap(5);
    const { confirmed } = await scan(start);
    const [trade] = confirmed;
    // Somebody buys X where the bot meant to buy it: about half of the gap is gone.
    await m.v2Swap(dear, W, units(1.2));

    const old = await rehearse(chain.rpc, asOperator(), trade.cycle, trade.amountIn, { withGas: false });
    const seen = await outlook(chain.rpc, asOperator(), trade.cycle, trade.amountIn);
    assert.ok(seen.amountIn < trade.amountIn, "a smaller gap wants a smaller trade");
    assert.ok(seen.gain > 0n && seen.gain < trade.profit);
    assert.ok(old.error === "Unprofitable" || old.profit < seen.gain, "the amount worked out before is no longer the best");
    const { gained } = await attempt(trade.cycle, trade.amountIn);
    assert.equal(gained, seen.gain);
  });

  test("does not trade for less than the minimum it is given", async () => {
    const start = await blockNumber();
    await gap(5);
    const { confirmed } = await scan(start);
    const [trade] = confirmed;

    const tooPicky = await attempt(trade.cycle, MAX, trade.profit * 2n);
    assert.equal(tooPicky.gained, 0n);
    assert.ok(tooPicky.gasUsed < 45_000n);
    const { gained } = await attempt(trade.cycle, MAX, trade.profit - 10n);
    assert.ok(gained >= trade.profit - 10n);
  });

  test("reads V3 pools at their current price and fee", async () => {
    const start = await blockNumber();
    const X = await m.token("X");
    const pair = await m.v2Pair(W, X, units(100), units(100_000), 0);
    await m.v2Swap(pair, W, units(0.01));
    const pool = await m.v3Pool(W, X, units(1), units(1050));
    await m.v3Swap(pool, W, units(0.001));
    const { confirmed } = await scan(start);
    const [trade] = confirmed;

    // The bot knows the pool's ticks; its amount is the cap, the contract checks the gap is still there.
    const seen = await outlook(chain.rpc, asOperator(), trade.cycle, trade.amountIn);
    const off = seen.amountIn > trade.amountIn ? seen.amountIn - trade.amountIn : trade.amountIn - seen.amountIn;
    assert.ok(off * 1_000_000n < trade.amountIn, "inside one tick range, the contract's amount is the bot's");
    const error = seen.gain > trade.profit ? seen.gain - trade.profit : trade.profit - seen.gain;
    assert.ok(error * 1_000_000n < trade.profit, "and so is its forecast");
    const { gained } = await attempt(trade.cycle, trade.amountIn);
    assert.ok(gained >= trade.profit, "the trade leaves at least what the bot worked out");
    assert.ok(gained - trade.profit < 1000n);

    const again = await attempt(trade.cycle, trade.amountIn);
    assert.equal(again.gained, 0n);
    assert.ok(again.gasUsed < 60_000n, `looking at a V3 pool and a pair costs ${again.gasUsed} gas`);
  });

  test("goes around a triangle", async () => {
    const start = await blockNumber();
    const [X, Y] = [await m.token("X"), await m.token("Y")];
    const wx = await m.v2Pair(W, X, units(100), units(100_000), 0);
    const xy = await m.v2Pair(X, Y, units(100_000), units(100_000), 0);
    const yw = await m.v2Pair(Y, W, units(104_000), units(100), 0);
    for (const [pair, token] of [[wx, W], [xy, X], [yw, W]]) await m.v2Swap(pair, token, units(0.01));
    const { confirmed } = await scan(start);
    const [trade] = confirmed;
    assert.equal(trade.cycle.length, 3);

    const seen = await outlook(chain.rpc, asOperator(), trade.cycle, MAX);
    const { gained } = await attempt(trade.cycle, MAX);
    assert.ok(gained >= trade.profit - 1000n, "at least what the bot's own amount would have left");
    assert.ok(gained >= seen.gain - 1000n && gained <= seen.gain + 1000n);
  });

  test("still never loses on a token that charges a transfer fee", async () => {
    const taxed = await m.token("TAX", 300);
    const cheap = await m.v2Pair(W, taxed, units(100), units(100_000), 0);
    const dear = await m.v2Pair(W, taxed, units(100), units(104_000), 1);
    const hop = async (pair, sellW) => {
      const token0 = (await chain.read(pair, ABI.pair, "token0")).toLowerCase();
      return { pool: { address: pair, token0, token1: token0 === W ? taxed : W, v3: false, fee: 3000n }, zeroForOne: (token0 === W) === sellW };
    };
    const cycle = [await hop(dear, true), await hop(cheap, false)];
    const owner = chain.addresses[OWNER];
    const had = await balance(W, owner);

    const seen = await outlook(chain.rpc, asOperator(), cycle, MAX);
    assert.ok(seen.gain > 0n, "the pools' numbers show a gap");
    await assert.rejects(chain.send(OPERATOR, { to: executor, data: attemptData(cycle, MAX, 0n) }), "but the trade does not pay, so it reverts");
    assert.equal(await balance(W, owner), had);
  });

  test("only the operator or the owner can use it", async () => {
    const start = await blockNumber();
    await gap(5);
    const { confirmed } = await scan(start);
    await assert.rejects(chain.send(STRANGER, { to: executor, data: attemptData(confirmed[0].cycle, MAX, 0n) }));
    const { gained } = await attempt(confirmed[0].cycle, MAX);
    assert.ok(gained > 0n);
  });
});

describe("keeps the money safe", () => {
  let X, pair, hopBuy;
  const callback = (amount) =>
    encodeFunctionData({
      abi: parseAbi(["function uniswapV3SwapCallback(int256, int256, bytes)"]),
      args: [amount, 0n, "0x"],
    });

  before(async () => {
    X = await m.token("X");
    pair = await m.v2Pair(W, X, units(100), units(100_000), 0);
    const token0 = (await chain.read(pair, ABI.pair, "token0")).toLowerCase();
    const token1 = token0 === W ? X : W;
    hopBuy = { pool: { address: pair, token0, token1, v3: false, fee: 3000n }, zeroForOne: token0 === W };
  });

  const evil = async (attack) => {
    const address = await chain.deploy(m.contracts.evilPool, [BigInt(attack), W]);
    await chain.write(0, W, ABI.token, "mint", [address, units(50)]);
    return [hopBuy, { pool: { address, token0: X, token1: W, v3: true, fee: 0n }, zeroForOne: true }];
  };
  const tryAs = (wallet, cycle) =>
    rehearse(chain.rpc, { executor, from: chain.addresses[wallet], pretend: false }, cycle, units(1), { withGas: false });

  test("only the operator or the owner can trade", async () => {
    const twin = await m.v2Pair(W, X, units(100), units(100_000), 1); // same price: nothing to gain
    const token0 = (await chain.read(twin, ABI.pair, "token0")).toLowerCase();
    const hopSell = { pool: { ...hopBuy.pool, address: twin, token0, token1: token0 === W ? X : W }, zeroForOne: token0 === X };
    const cycle = [hopBuy, hopSell];
    assert.equal((await tryAs(STRANGER, cycle)).error, "NotOperator");
    assert.equal((await tryAs(OPERATOR, cycle)).error, "Unprofitable", "equal prices only pay fees");
    assert.equal((await tryAs(OWNER, cycle)).error, "Unprofitable");
    await assert.rejects(chain.send(OPERATOR, { to: executor, data: executeData(cycle, units(1), 0n) }));
  });

  test("nobody can call the pool callback from outside a trade", async () => {
    await chain.write(0, W, ABI.token, "mint", [executor, units(1)]); // something worth stealing
    await assert.rejects(chain.send(STRANGER, { to: executor, data: callback(units(1)) }));
    await assert.rejects(chain.send(OPERATOR, { to: executor, data: callback(units(1)) }));
    assert.equal(await balance(W, executor), units(1));
    await assert.rejects(chain.write(STRANGER, executor, artifact.abi, "rescue", [W]));
    await chain.write(OWNER, executor, artifact.abi, "rescue", [W]);
    assert.equal(await balance(W, executor), 0n);
  });

  const attacks = [
    [1, "takes the input and pays nothing", "Unprofitable"],
    [2, "asks to be paid twice", "UnexpectedCallback"],
    [3, "asks for double the amount", "WrongPayment"],
    [4, "calls back into execute()", "NotOperator"],
    [5, "pays out without ever asking for its input", "UnexpectedCallback"],
    [9, "takes only half of its input, to leave the rest stranded", "WrongPayment"],
  ];
  for (const [attack, what, refusal] of attacks) {
    test(`a pool that ${what} gets nothing`, async () => {
      const cycle = await evil(attack);
      const owner = chain.addresses[OWNER];
      const [ownerHad, pairHad] = [await balance(W, owner), await balance(X, pair)];
      assert.equal((await tryAs(OPERATOR, cycle)).error, refusal);
      await assert.rejects(chain.send(OPERATOR, { to: executor, data: executeData(cycle, units(1), 0n) }));
      assert.equal(await balance(W, owner), ownerHad);
      assert.equal(await balance(X, pair), pairHad, "the honest pair is untouched");
      assert.equal(await balance(X, cycle[1].pool.address), 0n, "the attacker holds none of our tokens");
      assert.equal(await balance(X, executor), 0n, "nothing is left behind in the contract");
    });
  }

  describe("tokens that were left in the contract by mistake", () => {
    const stray = units(7);
    const fakePool = async (attack, wants) => {
      const address = await chain.deploy(m.contracts.evilPool, [BigInt(attack), wants]);
      return { address, token0: wants, token1: W, v3: true, fee: 0n };
    };
    before(() => chain.write(0, X, ABI.token, "mint", [executor, stray]));

    test("cannot be taken by a first pool that swaps the path for its own", async () => {
      const thief = await fakePool(6, X);
      const honest = [{ pool: { ...thief, token0: W, token1: X }, zeroForOne: true }, { ...hopBuy, zeroForOne: !hopBuy.zeroForOne }];
      // The path the thief would rather run: pay itself in X.
      const { encodePath } = await import("../arb/executor.mjs");
      await chain.write(0, thief.address, m.contracts.evilPool.abi, "setOtherPath", [
        encodePath([{ pool: thief, zeroForOne: true }, { pool: thief, zeroForOne: true }]),
      ]);
      assert.equal((await tryAs(OPERATOR, honest)).error, "BadPath");
      await assert.rejects(chain.send(OPERATOR, { to: executor, data: executeData(honest, units(1), 0n) }));
      assert.equal(await balance(X, executor), stray);
    });

    test("cannot be taken with a stolen operator key", async () => {
      const accomplice = await fakePool(8, W);
      const thief = await fakePool(7, X);
      const cycle = [{ pool: accomplice, zeroForOne: false }, { pool: thief, zeroForOne: true }];
      assert.equal((await tryAs(OPERATOR, cycle)).error, "WrongPayment");
      await assert.rejects(chain.send(OPERATOR, { to: executor, data: executeData(cycle, units(1), 0n) }));
      assert.equal(await balance(X, executor), stray);
      assert.equal(await balance(X, thief.address), 0n);
    });

    test("go back to the owner with rescue(), native coin included", async () => {
      const owner = chain.addresses[OWNER];
      const had = await balance(X, owner);
      await chain.write(OWNER, executor, artifact.abi, "rescue", [X]);
      assert.equal((await balance(X, owner)) - had, stray);

      await chain.rpc("anvil_setBalance", [executor, "0xde0b6b3a7640000"]);
      const coins = await chain.client.getBalance({ address: owner });
      const receipt = await chain.write(OWNER, executor, artifact.abi, "rescue", ["0x0000000000000000000000000000000000000000"]);
      const spent = receipt.gasUsed * receipt.effectiveGasPrice;
      assert.equal((await chain.client.getBalance({ address: owner })) - coins + spent, 10n ** 18n);
    });
  });

  test("a V3 pool that runs out of liquidity mid-trade makes the trade revert", async () => {
    const Z = await m.token("Z");
    const zPair = await m.v2Pair(W, Z, units(100), units(100_000), 0);
    const thin = await m.v3Pool(W, Z, units(1), units(900), 3000, units(50), 60); // very little liquidity, narrow range
    const token0 = (await chain.read(zPair, ABI.pair, "token0")).toLowerCase();
    const thin0 = (await chain.read(thin, ABI.pool, "token0")).toLowerCase();
    const cycle = [
      { pool: { address: zPair, token0, token1: token0 === W ? Z : W, v3: false, fee: 3000n }, zeroForOne: token0 === W },
      { pool: { address: thin, token0: thin0, token1: thin0 === W ? Z : W, v3: true, fee: 3000n }, zeroForOne: thin0 === Z },
    ];
    assert.equal((await tryAs(OPERATOR, cycle)).error, "WrongPayment", "the pool could only take part of the Z");
    assert.equal(await balance(Z, executor), 0n);
  });

  test("rejects malformed paths", async () => {
    const send = (path, amount = units(1)) =>
      chain.send(OPERATOR, { to: executor, data: encodeFunctionData({ abi: artifact.abi, functionName: "execute", args: [path, amount, 0n] }) });
    await assert.rejects(send("0x"));
    await assert.rejects(send("0x" + "11".repeat(44)), "one hop is not a cycle");
    await assert.rejects(send("0x" + "11".repeat(89)), "not a whole number of hops");
    await assert.rejects(send("0x" + "11".repeat(88), 0n), "zero amount");
  });

  test("only the owner can change the operator or rescue tokens", async () => {
    const stranger = chain.addresses[STRANGER];
    await assert.rejects(chain.write(STRANGER, executor, artifact.abi, "setOperator", [stranger]));
    await assert.rejects(chain.write(OPERATOR, executor, artifact.abi, "setOperator", [stranger]));
    await assert.rejects(chain.write(OPERATOR, executor, artifact.abi, "rescue", [W]));
    await chain.write(OWNER, executor, artifact.abi, "setOperator", [stranger]);
    assert.equal((await chain.read(executor, artifact.abi, "operator")).toLowerCase(), stranger);
    await chain.write(OWNER, executor, artifact.abi, "setOperator", [chain.addresses[OPERATOR]]);
  });

  test("the deploy script deploys the contract with the owner and operator it was given", async () => {
    const [owner, operator] = [chain.addresses[OWNER], chain.addresses[OPERATOR]];
    const deployed = await deploy({ rpcUrl: chain.url, privateKey: KEYS[STRANGER], owner, operator, chainId: 31337 });
    assert.equal((await chain.read(deployed.address, artifact.abi, "owner")).toLowerCase(), owner);
    assert.equal((await chain.read(deployed.address, artifact.abi, "operator")).toLowerCase(), operator);
    await assert.rejects(deploy({ rpcUrl: chain.url, privateKey: KEYS[STRANGER], chainId: 1 }), /chain 31337, expected 1/, "refuses the wrong network");
  });

  test("the committed build matches the source", async () => {
    const { build } = await import("../scripts/build-contract.mjs");
    assert.deepEqual(build(), artifact, "run `npm run build:contract` after changing the contract");
  });
});
