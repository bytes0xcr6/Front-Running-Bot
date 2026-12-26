// Uniswap V4, end to end, on a local chain with Uniswap's own PoolManager: the
// bot reads the pools out of the PoolManager's events and storage, finds the
// trade, rehearses it and sends it, and what arrives is exactly what it predicted.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Book } from "../arb/book.mjs";
import { Bot } from "../arb/bot.mjs";
import { ALL_TOPICS, TOPIC } from "../arb/events.mjs";
import { attemptData, executeData, outlook } from "../arb/executor.mjs";
import { describePools } from "../arb/loader.mjs";
import { ABI, logsByBlock, market, startChain, units } from "./helpers/chain.mjs";

const OWNER = 1;
const OPERATOR = 2;
const STRANGER = 3;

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
async function scan(fromBlock, { v4 = m.v4, minNetUsd = 0.01, onQuick } = {}) {
  const settings = { native: W, nativeUsdHint: 2000, v4, bases: { [W]: { symbol: "WETH", decimals: 18, stable: false } } };
  const account = { executor, from: chain.addresses[OPERATOR], pretend: false };
  const bot = new Bot(chain.rpc, settings, account, { multicall: m.multicall, minNetUsd });
  bot.engine.gasPrice = 1_000_000_000n;
  bot.onQuick = onQuick;
  const rejected = [];
  bot.onReject = (candidate, why) => rejected.push(why);
  let confirmed = [];
  for (const logs of await logsByBlock(chain, ALL_TOPICS, fromBlock)) confirmed = await bot.onLogs(logs);
  return { bot, confirmed, rejected };
}

/** Sends the trade and checks that the owner gains exactly what was rehearsed and that nothing stays behind. */
async function assertExact(trade) {
  assert.equal(trade.profit, trade.predicted, "the node's rehearsal matches the bot's own math");
  const owner = chain.addresses[OWNER];
  const had = await balance(W, owner);
  const receipt = await chain.send(OPERATOR, { to: executor, data: executeData(trade.cycle, trade.amountIn, 0n) });
  assert.equal((await balance(W, owner)) - had, trade.profit, "the owner receives exactly the rehearsed profit");
  assert.equal(await coins(executor), 0n, "the contract keeps no coins");
  for (const { pool } of trade.cycle) {
    for (const t of [pool.token0, pool.token1]) assert.equal(await balance(t, executor), 0n, "the contract keeps no tokens");
  }
  return receipt;
}

const kinds = (trade) => trade.cycle.map(({ pool }) => (pool.v4 ? "v4" : pool.v3 ? "v3" : "v2")).sort().join("+");

describe("Uniswap V4", () => {
  test("against a V2 pair, in whichever order pays", async () => {
    for (const v4Price of [95_000, 105_000]) {
      const start = await blockNumber();
      const X = await m.token("X");
      const pair = await m.v2Pair(W, X, units(100), units(100_000));
      await m.v2Swap(pair, W, units(0.01));
      const v4 = await m.v4Pool(W, X, units(100), units(v4Price));
      const { confirmed } = await scan(start);
      assert.equal(confirmed.length, 1);
      assert.equal(kinds(confirmed[0]), "v2+v4");
      assert.equal(Boolean(confirmed[0].cycle[0].pool.v4), v4Price > 100_000, "it borrows from the pool that gives most for the first token");
      assert.ok(confirmed[0].cycle.some(({ pool }) => pool.address === v4.id));
      assert.ok(confirmed[0].profit > units(0.01));
      await assertExact(confirmed[0]);
      assert.equal((await scan(start)).confirmed.length, 0, "the trade closed the gap");
    }
  });

  test("against a V3 pool", async () => {
    const start = await blockNumber();
    const X = await m.token("X");
    await m.v3Pool(W, X, units(100), units(100_000));
    await m.v4Pool(W, X, units(100), units(104_000), { fee: 500, spacing: 10 });
    const { confirmed } = await scan(start);
    assert.equal(confirmed.length, 1);
    assert.equal(kinds(confirmed[0]), "v3+v4");
    await assertExact(confirmed[0]);
  });

  test("between two V4 pools: only the gain ever moves", async () => {
    const start = await blockNumber();
    const X = await m.token("X");
    await m.v4Pool(W, X, units(100), units(100_000), { fee: 500, spacing: 10 });
    await m.v4Pool(W, X, units(100), units(103_000), { fee: 3000, spacing: 60 });
    const { confirmed } = await scan(start);
    assert.equal(confirmed.length, 1);
    assert.equal(kinds(confirmed[0]), "v4+v4");
    const receipt = await assertExact(confirmed[0]);
    // Both swaps settle against each other inside the PoolManager.
    const transfers = receipt.logs.filter((log) => log.address === X);
    assert.equal(transfers.length, 0, "the token in the middle is never transferred");
    assert.ok(receipt.gasUsed < 180_000n, `two V4 swaps took ${receipt.gasUsed} gas`);
  });

  test("a pool that holds the native coin itself, on either side of the trade", async () => {
    for (const v4Price of [96_000, 104_000]) {
      const start = await blockNumber();
      const X = await m.token("X");
      const pair = await m.v2Pair(W, X, units(100), units(100_000));
      await m.v2Swap(pair, W, units(0.01));
      const v4 = await m.v4Pool(W, X, units(100), units(v4Price), { native: true });
      assert.equal(v4.key.currency0, "0x0000000000000000000000000000000000000000");
      const { confirmed } = await scan(start);
      assert.equal(confirmed.length, 1);
      const hop = confirmed[0].cycle.find(({ pool }) => pool.v4);
      assert.equal(hop.pool.native, true);
      assert.equal(hop.pool.token0, W, "the bot sees the pool as trading the wrapped token");
      await assertExact(confirmed[0]);
    }
  });

  test("the native coin in one V4 pool against its wrapped token in another", async () => {
    const start = await blockNumber();
    const X = await m.token("X");
    await m.v4Pool(W, X, units(100), units(100_000), { native: true });
    await m.v4Pool(W, X, units(100), units(104_000), { fee: 500, spacing: 10 });
    const { confirmed } = await scan(start);
    assert.equal(confirmed.length, 1);
    assert.equal(kinds(confirmed[0]), "v4+v4");
    await assertExact(confirmed[0]);
  });

  test("in the middle of three swaps", async () => {
    const start = await blockNumber();
    const [X, Y] = [await m.token("X"), await m.token("Y")];
    const pair = await m.v2Pair(W, X, units(100), units(100_000));
    await m.v2Swap(pair, W, units(0.01));
    await m.v4Pool(X, Y, units(100_000), units(104_000));
    await m.v3Pool(Y, W, units(100_000), units(100));
    const { confirmed } = await scan(start);
    assert.equal(confirmed.length, 1);
    assert.equal(confirmed[0].cycle.length, 3);
    assert.equal(kinds(confirmed[0]), "v2+v3+v4");
    await assertExact(confirmed[0]);
  });

  test("a trade that crosses ticks, read from the PoolManager's storage", async () => {
    const start = await blockNumber();
    const X = await m.token("X");
    const pair = await m.v2Pair(W, X, units(400), units(400_000));
    await m.v2Swap(pair, W, units(0.01));
    // Little liquidity around the price and more a little further away: the best trade goes through both.
    const v4 = await m.v4Pool(W, X, units(100), units(108_000), { liquidity: units(800), width: 120 });
    await m.v4Position(v4, 1200, 1200, units(4000));
    const { bot, confirmed } = await scan(start);
    assert.equal(confirmed.length, 1);
    const pool = bot.book.pools.get(v4.id);
    assert.ok(pool.ticks.list.length >= 2, "its ticks were loaded");
    const startInterval = Math.floor(pool.tick / pool.spacing);
    await assertExact(confirmed[0]);
    const after = await scan(start);
    const endInterval = Math.floor(after.bot.book.pools.get(v4.id).tick / pool.spacing);
    assert.ok(Math.abs(endInterval - startInterval) >= 2, "the trade crossed ticks");
  });

  test("a protocol fee that differs each way is charged exactly", async () => {
    const start = await blockNumber();
    const X = await m.token("X");
    const cheap = await m.v4Pool(W, X, units(100), units(100_000), { fee: 500, spacing: 10 });
    const dear = await m.v4Pool(W, X, units(100), units(104_000), { fee: 3000, spacing: 60 });
    // Uniswap's governance can take a share of each swap: 0.03% one way and 0.1% the other.
    await chain.write(0, m.v4.manager, ABI.v4Manager, "setProtocolFeeController", [chain.addresses[0]]);
    await chain.write(0, m.v4.manager, ABI.v4Manager, "setProtocolFee", [cheap.key, 300 | (1000 << 12)]);
    await chain.write(0, m.v4.manager, ABI.v4Manager, "setProtocolFee", [dear.key, 1000 | (300 << 12)]);
    await m.v4Swap(cheap, W, units(0.0001)); // the bot acts on the newest block it has seen
    const { bot, confirmed } = await scan(start);
    const pool = bot.book.pools.get(cheap.id);
    assert.deepEqual([pool.fee, pool.feeBack], [800n, 1500n]);
    assert.equal(confirmed.length, 1);
    await assertExact(confirmed[0]);
    // Each swap reports what it was charged: the book follows without asking again.
    const mark = await blockNumber();
    await m.v4Swap(dear, W, units(40));
    await m.v4Swap(cheap, W, units(0.0001));
    const later = await scan(mark + 1);
    assert.deepEqual([later.bot.book.pools.get(dear.id).fee, later.bot.book.pools.get(dear.id).feeBack].sort(), [3300n, 3997n]);
    assert.equal(later.confirmed.length, 1);
    await assertExact(later.confirmed[0]);
  });

  test("learns what a pool is made of from its creation, with no PositionManager to ask", async () => {
    const start = await blockNumber();
    const X = await m.token("X");
    await m.v3Pool(W, X, units(100), units(100_000));
    const v4 = await m.v4Pool(W, X, units(100), units(104_000));
    const seen = await scan(start, { v4: { manager: m.v4.manager } });
    assert.equal(seen.confirmed.length, 1, "it saw the pool being created");
    // A bot that starts later only sees the pool's swaps: it looks its creation up.
    const later = await blockNumber();
    await m.v4Swap(v4, W, units(0.001));
    const late = await scan(later + 1, { v4: { manager: m.v4.manager } });
    assert.ok(late.bot.book.pools.get(v4.id).spacing === 60);
  });

  test("a hook that only watches is traded, but never on trust", async () => {
    const start = await blockNumber();
    const X = await m.token("X");
    const hook = await m.watchingHook();
    const v3 = await m.v3Pool(W, X, units(100), units(100_000));
    const v4 = await m.v4Pool(W, X, units(100), units(104_000), { hooks: hook });
    const quick = [];
    const { bot, confirmed, rejected } = await scan(start, { onQuick: (c) => quick.push(c) });
    assert.equal(confirmed.length, 1, rejected.join("; "));
    const pool = bot.book.pools.get(v4.id);
    assert.equal(pool.hooked, true);
    assert.equal(pool.proven, false, "an exact rehearsal does not make it trusted");
    assert.equal(quick.length, 0);
    // The hook changes its mind: the rehearsal says so, and nothing is sent.
    await chain.write(0, hook, m.contracts.watchingHook.abi, "close", [true]);
    await m.v3Swap(v3, W, units(0.0001)); // the market moves on, and the bot looks again
    const closed = await scan(start);
    assert.equal(closed.confirmed.length, 0);
    assert.ok(closed.rejected.length > 0);
    // The pool with the hook is set aside at once; the other pool of the trade is not to blame.
    assert.ok(closed.rejected.includes("HookRefused"), closed.rejected.join("; "));
    assert.equal(closed.bot.book.pools.get(v4.id).banned, true);
    assert.equal(closed.bot.book.pools.get(v3).strikes, 0);
    assert.ok(!closed.bot.book.pools.get(v3).banned);
    // Once the hook lets trades through again, a bot that starts then trades it as before.
    await chain.write(0, hook, m.contracts.watchingHook.abi, "close", [false]);
    const reopened = await blockNumber();
    await m.v4Swap(v4, W, units(0.0001));
    await m.v3Swap(v3, W, units(0.0001));
    await assertExact((await scan(reopened)).confirmed[0]);
  });

  test("leaves out pools whose hook can change what a swap pays", async () => {
    const X = await m.token("X");
    // Last byte 0x88: called before each swap, and allowed to change its amounts.
    const hook = await m.watchingHook("0x00000000000000000000000000000000dead0088");
    const odd = await m.v4Pool(W, X, units(100), units(104_000), { hooks: hook });
    const plain = await m.v4Pool(W, X, units(100), units(104_000));
    const described = await describePools(chain.rpc, [odd.id, plain.id], m.multicall, { ...m.v4, native: W });
    assert.equal(described.get(odd.id), null);
    assert.equal(described.get(plain.id).v4, true);
  });

  test("a pool that cannot take the whole amount: the trade is undone", async () => {
    const start = await blockNumber();
    const X = await m.token("X");
    const pair = await m.v2Pair(W, X, units(100), units(100_000));
    await m.v2Swap(pair, W, units(0.01));
    await m.v4Pool(W, X, units(100), units(104_000), { liquidity: units(100), width: 120 });
    const { confirmed } = await scan(start);
    const [trade] = confirmed;
    assert.ok(trade, "the bot sizes its own trade to what the pool can take");
    // Ten thousand times more runs the pool dry before all of it is in.
    const tooMuch = executeData(trade.cycle, trade.amountIn * 10_000n, 0n);
    await assert.rejects(chain.client.call({ account: chain.addresses[OPERATOR], to: executor, data: tooMuch }), /WrongPayment|Unprofitable|revert/);
    await assertExact(trade);
  });

  test("attempt: sizes the trade on the spot, and a late one stops after a look", async () => {
    const start = await blockNumber();
    const X = await m.token("X");
    const pair = await m.v2Pair(W, X, units(100), units(100_000));
    await m.v2Swap(pair, W, units(0.01));
    await m.v4Pool(W, X, units(100), units(104_000), { native: true });
    const { confirmed } = await scan(start);
    const [trade] = confirmed;
    const account = { executor, from: chain.addresses[OPERATOR], pretend: false };
    const seen = await outlook(chain.rpc, account, trade.cycle, trade.amountIn * 2n);
    const off = Number(seen.gain - trade.profit) / Number(trade.profit);
    assert.ok(Math.abs(off) < 0.02, `the contract's own figure is within 2% of the exact one (${off})`);

    const owner = chain.addresses[OWNER];
    const had = await balance(W, owner);
    const first = await chain.send(OPERATOR, { to: executor, data: attemptData(trade.cycle, trade.amountIn, 1n) });
    const gained = (await balance(W, owner)) - had;
    assert.ok(gained > (trade.profit * 98n) / 100n, "it took the gap");
    // The same transaction again: the gap is gone, and it costs a look instead of a failed trade.
    const second = await chain.send(OPERATOR, { to: executor, data: attemptData(trade.cycle, trade.amountIn, 1n) });
    assert.equal(await balance(W, owner), had + gained);
    assert.ok(second.gasUsed < 60_000n, `a late look took ${second.gasUsed} gas (the trade took ${first.gasUsed})`);
  });

  test("only the PoolManager being unlocked may call back", async () => {
    const data = "0x91dd7346" + "0".repeat(63) + "20" + "0".repeat(64); // unlockCallback(bytes), empty
    await assert.rejects(chain.send(STRANGER, { to: executor, data }));
    await assert.rejects(chain.send(STRANGER, { to: m.v4.manager, data: "0x" }), "and the PoolManager takes no coins by itself");
  });

  test("events that only look like the PoolManager's are ignored", () => {
    const book = new Book({ v4: m.v4.manager });
    const log = { address: "0x00000000000000000000000000000000000000ff", topics: [TOPIC.v4Swap, "0x" + "11".repeat(32), "0x" + "0".repeat(64)], data: "0x" + "0".repeat(64 * 6), logIndex: "0x0", blockNumber: "0x1" };
    assert.equal(book.apply(log), null);
    assert.equal(book.unknown.size, 0);
    book.apply({ ...log, address: m.v4.manager });
    assert.equal(book.unknown.size, 1);
  });
});
