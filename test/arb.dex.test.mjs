// Algebra and PancakeSwap Infinity, end to end, on a local chain with their own
// contracts: Algebra as published (today's version and the first one) and
// Infinity compiled from PancakeSwap's source. The bot reads the pools, finds
// the trade, rehearses it and sends it, and what arrives is what was rehearsed.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { encodeFunctionData } from "viem";
import { Bot } from "../arb/bot.mjs";
import { ALL_TOPICS } from "../arb/events.mjs";
import { artifact, attemptData, encodePath, executeData } from "../arb/executor.mjs";
import { ABI, logsByBlock, market, startChain, units } from "./helpers/chain.mjs";

const OWNER = 1;
const OPERATOR = 2;

let chain, m, W, executor;

before(async () => {
  chain = await startChain();
  m = await market(chain);
  W = await m.wrapped();
  executor = await m.executor();
});
after(() => chain?.stop());

const balance = (token, holder) => chain.read(token, ABI.token, "balanceOf", [holder]);
const coins = (holder) => chain.client.getBalance({ address: holder });
const blockNumber = async () => Number(await chain.client.getBlockNumber());

/** A bot that has read every event since `fromBlock`. Returns it and what it confirmed last. */
async function scan(fromBlock, { minNetUsd = 0.01 } = {}) {
  const infinity = m.infinityAt && { manager: m.infinityAt.manager, vault: m.infinityAt.vault };
  const settings = { native: W, nativeUsdHint: 2000, v4: m.v4, infinity, bases: { [W]: { symbol: "WETH", decimals: 18, stable: false } } };
  const account = { executor, from: chain.addresses[OPERATOR], pretend: false };
  const bot = new Bot(chain.rpc, settings, account, { multicall: m.multicall, minNetUsd });
  bot.engine.gasPrice = 1_000_000_000n;
  const rejected = [];
  bot.onReject = (candidate, why) => rejected.push(why);
  let confirmed = [];
  for (const logs of await logsByBlock(chain, ALL_TOPICS, fromBlock)) confirmed = await bot.onLogs(logs);
  return { bot, confirmed, rejected };
}

/** Sends the trade and checks that the owner gains exactly what was rehearsed and that nothing stays behind. */
async function assertSent(trade, { exact = true } = {}) {
  if (exact) assert.equal(trade.profit, trade.predicted, "the node's rehearsal matches the bot's own math");
  const owner = chain.addresses[OWNER];
  const had = await balance(W, owner);
  const receipt = await chain.send(OPERATOR, { to: executor, data: executeData(trade.cycle, trade.amountIn, 0n) });
  assert.equal((await balance(W, owner)) - had, trade.profit, "the owner receives exactly the rehearsed profit");
  assert.equal(await coins(executor), 0n, "the contract keeps no coins");
  for (const { pool } of trade.cycle) {
    for (const t of [pool.token0, pool.token1]) assert.equal(await balance(t, executor), 0n, "the contract keeps no tokens");
  }
  if (process.env.SHOW_GAS) console.log(`    ${trade.cycle.map(({ pool }) => kindOf(pool) + (pool.native ? "(coin)" : "")).join(" > ")}: ${receipt.gasUsed} gas`);
  return receipt;
}

const kindOf = (pool) => (pool.infinity ? "infinity" : pool.v4 ? "v4" : pool.algebra ? "algebra" : pool.v3 ? "v3" : "v2");
const kinds = (trade) => trade.cycle.map(({ pool }) => kindOf(pool)).sort().join("+");

describe("Algebra", () => {
  test("today's pools against a V2 pair, in whichever order pays", async () => {
    for (const price of [95_000, 105_000]) {
      const start = await blockNumber();
      const X = await m.token("X");
      const pair = await m.v2Pair(W, X, units(100), units(100_000));
      await m.v2Swap(pair, W, units(0.01));
      const pool = await m.algebraPool(W, X, units(100), units(price));
      const { confirmed, bot } = await scan(start);
      assert.equal(confirmed.length, 1);
      assert.equal(kinds(confirmed[0]), "algebra+v2");
      assert.equal(Boolean(confirmed[0].cycle[0].pool.algebra), price > 100_000, "it borrows from the pool that gives most for the first token");
      assert.equal(bot.book.pools.get(pool).spacing, 60);
      assert.equal(bot.book.pools.get(pool).proven, false, "its fee moves by itself: every trade through it is rehearsed");
      assert.ok(confirmed[0].profit > units(0.01));
      await assertSent(confirmed[0]);
      assert.equal((await scan(start)).confirmed.length, 0, "the trade closed the gap");
    }
  });

  test("the first version's pools (the ones QuickSwap V3 runs on), against a V3 pool", async () => {
    const start = await blockNumber();
    const X = await m.token("X");
    await m.v3Pool(W, X, units(100), units(100_000));
    const pool = await m.algebraPool(W, X, units(100), units(104_000), { old: true });
    const { confirmed, bot } = await scan(start);
    assert.equal(confirmed.length, 1);
    assert.equal(kinds(confirmed[0]), "algebra+v3");
    const known = bot.book.pools.get(pool);
    assert.ok(known.fee > 0n && known.fee < 10_000n, `its fee was read from the chain: ${known.fee}`);
    await assertSent(confirmed[0]);
  });

  test("a trade that crosses ticks: each version keeps them its own way, and the bot reads both", async () => {
    for (const old of [false, true]) {
      const start = await blockNumber();
      const X = await m.token("X");
      // Thin liquidity near the price and more further out: the trade has to cross into it.
      const pool = await m.algebraPool(W, X, units(100), units(106_000), { old, liquidity: units(2_000), width: 120 });
      await m.algebraPosition(pool, 240, 240, units(8_000));
      await m.algebraPosition(pool, 1800, 1800, units(20_000));
      const pair = await m.v2Pair(W, X, units(1000), units(1_000_000));
      await m.v2Swap(pair, W, units(0.01));
      const { confirmed, bot } = await scan(start);
      assert.equal(confirmed.length, 1, old ? "first version" : "today's version");
      const known = bot.book.pools.get(pool);
      assert.ok(known.ticks?.list.length >= 4, `ticks loaded: ${known.ticks?.list}`);
      assert.equal(known.grid, old ? 60 : 1, "how far apart the pool keeps its ticks");
      assert.equal(known.gridSure, true);
      assert.ok(known.ticks.list.every((tick) => tick % 60 === 0));
      const from = known.tick;
      // Worked out across the ticks, to the last unit.
      await assertSent(confirmed[0]);
      const to = (await scan(start)).bot.book.pools.get(pool).tick;
      assert.ok(Math.abs(to - from) > 240, `the trade crossed ticks: from ${from} to ${to}`);
    }
  });

  test("the fee moves, and the pool's own swaps say what it charges each way", async () => {
    const X = await m.token("X");
    const pool = await m.algebraPool(W, X, units(100), units(100_000));
    const start = await blockNumber();
    const settings = { native: W, nativeUsdHint: 2000, bases: { [W]: { symbol: "WETH", decimals: 18, stable: false } } };
    const bot = new Bot(chain.rpc, settings, { executor, from: chain.addresses[OPERATOR], pretend: false }, { multicall: m.multicall });
    const feed = async (from) => {
      for (const logs of await logsByBlock(chain, ALL_TOPICS, from)) await bot.onLogs(logs);
      return blockNumber();
    };
    await m.algebraSwap(pool, W, units(0.01));
    let seen = await feed(start);
    const known = bot.book.pools.get(pool);
    const first = known.fee;
    assert.equal(first, BigInt(await chain.read(pool, ABI.algebraPool, "fee")), "at first, the fee the pool reports");
    // The pool's administrator changes the fee (a plugin would do it by itself, block by block).
    await chain.write(0, pool, ABI.algebraPool, "setFee", [2345]);
    await m.algebraSwap(pool, W, units(0.02));
    seen = await feed(seen + 1);
    const wIs0 = known.token0 === W;
    assert.equal(wIs0 ? known.fee : known.feeBack, 2345n, "learned from the swap, in the direction it went");
    assert.equal(wIs0 ? (known.feeBack ?? known.fee) : known.fee, first, "the other direction keeps what was known");
    await m.algebraSwap(pool, X, units(20));
    await feed(seen + 1);
    assert.equal(known.fee, 2345n);
    assert.equal(known.feeBack, undefined, "both ways the same again");
  });
});

describe("PancakeSwap Infinity", () => {
  before(async () => {
    m.infinityAt = await m.infinitySetup();
  });

  test("against a V2 pair, in whichever order pays", async () => {
    for (const price of [95_000, 105_000]) {
      const start = await blockNumber();
      const X = await m.token("X");
      const pair = await m.v2Pair(W, X, units(100), units(100_000));
      await m.v2Swap(pair, W, units(0.01));
      const pool = await m.infinityPool(W, X, units(100), units(price));
      const { confirmed } = await scan(start);
      assert.equal(confirmed.length, 1);
      assert.equal(kinds(confirmed[0]), "infinity+v2");
      assert.equal(Boolean(confirmed[0].cycle[0].pool.infinity), price > 100_000);
      assert.ok(confirmed[0].cycle.some(({ pool: p }) => p.address === pool.id), "the bot names the pool by the id PancakeSwap gives it");
      await assertSent(confirmed[0]);
      assert.equal((await scan(start)).confirmed.length, 0, "the trade closed the gap");
    }
  });

  test("against a V3 pool and against an Algebra pool", async () => {
    for (const other of ["v3", "algebra"]) {
      const start = await blockNumber();
      const X = await m.token("X");
      if (other === "v3") await m.v3Pool(W, X, units(100), units(100_000));
      else await m.algebraPool(W, X, units(100), units(100_000));
      await m.infinityPool(W, X, units(100), units(104_000), { fee: 500, spacing: 10 });
      const { confirmed } = await scan(start);
      assert.equal(confirmed.length, 1);
      assert.equal(kinds(confirmed[0]), [other, "infinity"].sort().join("+"));
      await assertSent(confirmed[0]);
    }
  });

  test("between two Infinity pools: only the gain ever moves", async () => {
    const start = await blockNumber();
    const X = await m.token("X");
    await m.infinityPool(W, X, units(100), units(100_000), { fee: 500, spacing: 10 });
    await m.infinityPool(W, X, units(100), units(103_000), { fee: 2500, spacing: 50 });
    const { confirmed } = await scan(start);
    assert.equal(confirmed.length, 1);
    assert.equal(kinds(confirmed[0]), "infinity+infinity");
    const receipt = await assertSent(confirmed[0]);
    assert.equal(receipt.logs.filter((log) => log.address === X).length, 0, "the token in the middle is never transferred");
    assert.ok(receipt.gasUsed < 230_000n, `two Infinity swaps took ${receipt.gasUsed} gas`);
  });

  test("a pool that holds the native coin itself, on either side of the trade", async () => {
    for (const price of [96_000, 104_000]) {
      const start = await blockNumber();
      const X = await m.token("X");
      const pair = await m.v2Pair(W, X, units(100), units(100_000));
      await m.v2Swap(pair, W, units(0.01));
      const pool = await m.infinityPool(W, X, units(100), units(price), { native: true });
      assert.equal(pool.key.currency0, "0x0000000000000000000000000000000000000000");
      const { confirmed } = await scan(start);
      assert.equal(confirmed.length, 1);
      const hop = confirmed[0].cycle.find(({ pool: p }) => p.infinity);
      assert.equal(hop.pool.native, true);
      assert.equal(hop.pool.token0, W, "the bot sees the pool as trading the wrapped token");
      await assertSent(confirmed[0]);
    }
  });

  test("a trade that crosses ticks is worked out exactly", async () => {
    const start = await blockNumber();
    const X = await m.token("X");
    const pool = await m.infinityPool(W, X, units(100), units(106_000), { liquidity: units(2_000), width: 100 });
    await m.infinityPosition(pool, 200, 200, units(8_000));
    await m.infinityPosition(pool, 1800, 1800, units(20_000));
    const pair = await m.v2Pair(W, X, units(1000), units(1_000_000));
    await m.v2Swap(pair, W, units(0.01));
    const { confirmed, bot } = await scan(start);
    assert.equal(confirmed.length, 1);
    const known = bot.book.pools.get(pool.id);
    assert.ok(known.ticks?.list.length >= 4, `ticks loaded: ${known.ticks?.list}`);
    const from = known.tick;
    await assertSent(confirmed[0]);
    const to = (await scan(start)).bot.book.pools.get(pool.id).tick;
    assert.ok(Math.abs(to - from) > 200, `the trade crossed ticks: from ${from} to ${to}`);
  });

  test("the fee each swap reports is the one the bot uses, and positions added later count", async () => {
    const start = await blockNumber();
    const X = await m.token("X");
    const pool = await m.infinityPool(W, X, units(100), units(100_000), { fee: 800, spacing: 10 });
    await m.infinitySwap(pool, W, units(0.01));
    await m.infinityPosition(pool, 200, 200, units(30_000));
    const pair = await m.v2Pair(W, X, units(100), units(103_000));
    await m.v2Swap(pair, W, units(0.01));
    const { confirmed, bot } = await scan(start);
    assert.equal(bot.book.pools.get(pool.id).fee, 800n);
    assert.equal(confirmed.length, 1);
    await assertSent(confirmed[0]);
  });

  test("a pool with a hook that only watches is traded, never taken on trust, and set aside when the hook refuses", async () => {
    const start = await blockNumber();
    const X = await m.token("X");
    const hook = await m.infinityHook();
    const pair = await m.v2Pair(W, X, units(100), units(100_000));
    await m.v2Swap(pair, W, units(0.01));
    const pool = await m.infinityPool(W, X, units(100), units(104_000), hook);
    const first = await scan(start);
    assert.equal(first.confirmed.length, 1);
    const known = first.bot.book.pools.get(pool.id);
    assert.equal(known.hooked, true);
    assert.equal(known.proven, false, "a hook can change its mind: always rehearsed");
    // The hook closes: the node says so, and the pool is set aside at once.
    await chain.write(0, hook.hooks, m.contracts.infinityHook.abi, "close", [true]);
    await m.v2Swap(pair, W, units(0.0001)); // the market moves on, and the bot looks again
    const closed = await scan(start);
    assert.equal(closed.confirmed.length, 0);
    assert.ok(closed.rejected.includes("HookRefused"), closed.rejected.join("; "));
    assert.equal(closed.bot.book.pools.get(pool.id).banned, true);
    assert.ok(!closed.bot.book.pools.get(pair).banned, "the other pool of the trade is not to blame");
    // Once the hook lets trades through again, a bot that starts then trades it as before.
    await chain.write(0, hook.hooks, m.contracts.infinityHook.abi, "close", [false]);
    const reopened = await blockNumber();
    await m.infinitySwap(pool, W, units(0.0001));
    await m.v2Swap(pair, W, units(0.0001));
    const open = await scan(reopened);
    assert.equal(open.confirmed.length, 1);
    await assertSent(open.confirmed[0]);
    assert.ok((await chain.read(hook.hooks, m.contracts.infinityHook.abi, "seen")) > 0n, "the hook saw the swap");
  });

  test("a cycle through Uniswap V4 and PancakeSwap Infinity: one house is opened inside the other", async () => {
    for (const [v4Native, infinityNative] of [[false, false], [true, false], [false, true], [true, true]]) {
      const start = await blockNumber();
      const X = await m.token("X");
      await m.v4Pool(W, X, units(100), units(100_000), { fee: 500, spacing: 10, native: v4Native });
      await m.infinityPool(W, X, units(100), units(103_000), { fee: 500, spacing: 10, native: infinityNative });
      const { confirmed } = await scan(start);
      assert.equal(confirmed.length, 1, `V4 native ${v4Native}, Infinity native ${infinityNative}`);
      assert.equal(kinds(confirmed[0]), "infinity+v4");
      await assertSent(confirmed[0]);
      // And the other way round: borrowing from the pool that came second.
      const start2 = await blockNumber();
      const Y = await m.token("Y");
      await m.v4Pool(W, Y, units(100), units(103_000), { fee: 500, spacing: 10, native: v4Native });
      await m.infinityPool(W, Y, units(100), units(100_000), { fee: 500, spacing: 10, native: infinityNative });
      const second = await scan(start2);
      assert.equal(second.confirmed.length, 1);
      assert.notEqual(Boolean(second.confirmed[0].cycle[0].pool.infinity), Boolean(confirmed[0].cycle[0].pool.infinity), "the first pool is the other one");
      await assertSent(second.confirmed[0]);
    }
  });

  test("three pools: V2, Infinity and Algebra", async () => {
    const start = await blockNumber();
    const [X, Y] = [await m.token("X"), await m.token("Y")];
    const pair = await m.v2Pair(W, X, units(100), units(100_000));
    await m.v2Swap(pair, W, units(0.01));
    await m.infinityPool(X, Y, units(100_000), units(100_000), { fee: 500, spacing: 10 });
    await m.algebraPool(Y, W, units(104_000), units(100));
    const { confirmed } = await scan(start);
    assert.equal(confirmed.length, 1);
    assert.equal(kinds(confirmed[0]), "algebra+infinity+v2");
    await assertSent(confirmed[0], { exact: false });
  });

  test("`attempt` sizes the trade from the pools as they are, and stops cheaply when the gap is gone", async () => {
    const start = await blockNumber();
    const X = await m.token("X");
    await m.algebraPool(W, X, units(100), units(100_000));
    await m.infinityPool(W, X, units(100), units(104_000), { fee: 500, spacing: 10 });
    const { confirmed } = await scan(start);
    assert.equal(confirmed.length, 1);
    const [trade] = confirmed;
    const owner = chain.addresses[OWNER];
    const had = await balance(W, owner);
    const receipt = await chain.send(OPERATOR, { to: executor, data: attemptData(trade.cycle, trade.amountIn, 1n) });
    const gained = (await balance(W, owner)) - had;
    assert.ok(gained * 100n >= trade.profit * 95n, `attempt gained ${gained}, the exact trade ${trade.profit}`);
    // The gap is closed now: the same call looks, finds nothing and spends little.
    const again = await chain.send(OPERATOR, { to: executor, data: attemptData(trade.cycle, trade.amountIn, 1n) });
    assert.equal((await balance(W, owner)) - had, gained, "nothing more was traded");
    assert.ok(again.gasUsed < 75_000n, `a look that finds nothing took ${again.gasUsed} gas (the trade ${receipt.gasUsed})`);
  });

  test("the contract refuses a path that names the wrong Vault, or more than two houses", async () => {
    const start = await blockNumber();
    const X = await m.token("X");
    const pair = await m.v2Pair(W, X, units(100), units(100_000));
    await m.v2Swap(pair, W, units(0.01));
    await m.infinityPool(W, X, units(100), units(104_000));
    const { confirmed } = await scan(start);
    assert.equal(confirmed.length, 1);
    const [trade] = confirmed;
    const call = (cycle) => chain.send(OPERATOR, { to: executor, data: encodeFunctionData({ abi: artifact.abi, functionName: "execute", args: [encodePath(cycle), trade.amountIn, 0n] }) });
    // A Vault that is not the pool manager's own: the swap cannot be accounted for there.
    const wrongVault = trade.cycle.map((hop) => (hop.pool.infinity ? { ...hop, pool: { ...hop.pool, vault: m.v4.manager } } : hop));
    await assert.rejects(call(wrongVault));
    // Three houses in one path.
    const infinityHop = trade.cycle.find(({ pool }) => pool.infinity);
    const elsewhere = (vault) => ({ ...infinityHop, pool: { ...infinityHop.pool, vault } });
    await assert.rejects(call([infinityHop, elsewhere(m.v4.manager), elsewhere(executor)]));
    await assertSent(trade);
  });
});
