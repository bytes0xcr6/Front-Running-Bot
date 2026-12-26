// The census (arb/study.mjs) on a market made for the purpose: one gap closed by
// an arbitrage, one closed by an ordinary trade, one left open. It must say who
// closed each and how fast, whether they share a block or not.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Bot } from "../arb/bot.mjs";
import { Capture, loadCapture } from "../arb/capture.mjs";
import { ALL_TOPICS } from "../arb/events.mjs";
import { executeData } from "../arb/executor.mjs";
import { census, summarise } from "../arb/study.mjs";
import { ABI, logsByBlock, market, startChain, units } from "./helpers/chain.mjs";

let chain, settings, recording, positions, arbitrage, opener, undo;

before(async () => {
  chain = await startChain();
  const m = await market(chain);
  const W = await m.token("WETH");
  const X = await m.token("X");
  const executor = await m.executor();
  settings = { native: W, nativeUsdHint: 2000, blockSeconds: 1, bases: { [W]: { symbol: "WETH", decimals: 18, stable: false } } };
  const bot = new Bot(chain.rpc, settings, { executor, from: chain.addresses[2], pretend: false }, { multicall: m.multicall });
  bot.engine.gasPrice = 1_000_000_000n;
  const capture = new Capture("local", bot.engine.gasPrice);
  bot.onPool = (address, meta) => capture.pool(address, meta);
  positions = new Map();
  let seen = Number(await chain.client.getBlockNumber());
  // Like the runner: every new block goes to the bot and into the recording.
  const follow = async () => {
    let confirmed = [];
    for (const logs of await logsByBlock(chain, ALL_TOPICS, seen + 1)) {
      seen = Number(logs[0].blockNumber);
      for (const log of logs) positions.set(`${seen}:${Number(log.logIndex)}`, [Number(log.transactionIndex), log.transactionHash]);
      capture.block(seen, logs);
      confirmed = await bot.onLogs(logs);
    }
    return confirmed;
  };
  const lastHash = async () => (await chain.client.getBlock({ includeTransactions: false })).transactions[0];

  const one = await m.v2Pair(W, X, units(100), units(100_000), 0);
  const two = await m.v2Pair(W, X, units(100), units(100_000), 1);
  await m.v2Swap(one, W, units(0.01));
  await m.v2Swap(two, W, units(0.01));
  assert.equal((await follow()).length, 0, "equal prices: nothing to do");

  // A trader moves one pair 6%; the bot closes the gap.
  await m.v2Swap(two, W, units(3));
  opener = await lastHash();
  const [trade] = await follow();
  await chain.send(2, { to: executor, data: executeData(trade.cycle, trade.amountIn, 0n) });
  arbitrage = await lastHash();
  assert.equal((await follow()).length, 0);

  // Another trader does the same, then sells back what they bought.
  const had = await chain.read(X, ABI.token, "balanceOf", [chain.addresses[0]]);
  await m.v2Swap(two, W, units(3));
  assert.equal((await follow()).length, 1);
  const bought = (await chain.read(X, ABI.token, "balanceOf", [chain.addresses[0]])) - had;
  await m.v2Swap(two, X, bought);
  undo = await lastHash();
  assert.equal((await follow()).length, 0);

  // And a last gap nobody closes.
  await m.v2Swap(one, W, units(3));
  assert.equal((await follow()).length, 1);
  // Through a file, as the runner and the study command do.
  const folder = mkdtempSync(join(tmpdir(), "study-"));
  capture.save(join(folder, "local.capture.json.gz"));
  recording = loadCapture(join(folder, "local.capture.json.gz"));
  rmSync(folder, { recursive: true });
});
after(() => chain?.stop());

test("follows each gap from the transaction that opened it to the one that closed it", () => {
  const { gaps, transactions, counts } = census(recording, settings, positions, { minNetUsd: 0.01 });
  assert.equal(gaps.length, 3);
  const [first, second, third] = gaps;

  assert.equal(first.how, "arbitrage on the same pools");
  assert.equal(first.openedBy, opener);
  assert.equal(first.closedBy, arbitrage);
  assert.equal(first.pace, "next block", "on this chain every transaction has a block of its own");
  assert.equal(first.kinds, "v2+v2");
  assert.ok(first.netUsd > 1, "a 6% gap on 100 WETH of depth is worth dollars");
  assert.ok(transactions.get(arbitrage).profitUsd > first.netUsd, "what the arbitrage made, before its gas");

  assert.equal(second.how, "ordinary trade");
  assert.equal(second.closedBy, undo);

  assert.equal(third.how, "nobody");
  assert.equal(third.pace, "still open at the end");
  assert.equal(counts.pools, 2);
});

test("tells a gap closed inside its own block from one that waited for the next", () => {
  // The same history, with the opening trade and the arbitrage packed into one block.
  const packed = structuredClone(recording);
  const where = new Map(positions);
  const at = packed.blocks.findIndex(([number, logs]) => logs.some((log) => where.get(`${number}:${log[3]}`)[1] === arbitrage));
  const [openBlock, openLogs] = packed.blocks[at - 1];
  const [arbBlock, arbLogs] = packed.blocks[at];
  const moved = arbLogs.map(([address, topics, data, index]) => {
    const shifted = index + 1000;
    where.set(`${openBlock}:${shifted}`, [where.get(`${arbBlock}:${index}`)[0] + 1, arbitrage]);
    return [address, topics, data, shifted];
  });
  packed.blocks.splice(at - 1, 2, [openBlock, [...openLogs, ...moved]]);

  const apart = summarise(census(recording, settings, positions, { minNetUsd: 0.01 }).gaps, 1);
  const together = summarise(census(packed, settings, where, { minNetUsd: 0.01 }).gaps, 1);
  assert.equal(together.taken[0].name, "same block, very next transaction");
  assert.equal(together.reach.afterTheBlockUsd, 0, "nothing was left for a bot that waits for the block");
  assert.equal(apart.taken[0].name, "next block");
  assert.equal(apart.reach.afterTheBlockShare, 1);
  // The routes worth watching are those whose gaps outlive their block.
  assert.equal(together.lingering.some((route) => route.tookIt > 0), false);
  assert.ok(apart.lingering.length > 0 && apart.lingering[0].tookIt > 0 && apart.lingering[0].pools.length === 2);
  assert.equal(apart.reach.takenUsd, together.reach.takenUsd);
  assert.equal(apart.byCloser.map((row) => row.name).sort().join(), "arbitrage on the same pools,nobody,ordinary trade");
});
