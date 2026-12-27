// MEV-Share, without sending anything: reading the stream of hints, matching
// them to the transactions that land, and working out which price gaps they
// opened. And, on a local chain, the trade a hint makes possible: the contract
// trading right behind a transaction it knows nothing about but its pool.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { Bot } from "../arb/bot.mjs";
import { Capture, loadCapture } from "../arb/capture.mjs";
import { ALL_TOPICS, TOPIC } from "../arb/events.mjs";
import { attemptData } from "../arb/executor.mjs";
import { Hints, cyclesBehind, hintId, listen, readHint } from "../arb/mevshare.mjs";
import { backrunReport, fate, printBackrunReport, sight } from "../arb/mevshare-report.mjs";
import { census } from "../arb/study.mjs";
import { ABI, logsByBlock, market, startChain, units } from "./helpers/chain.mjs";

const ZERO = "0x" + "00".repeat(32);
const POOL = "0x2982d3295a0e1a99e6e88ece0e93ffdfc5c761ae";
const V4_MANAGER = "0x000000000004444c5dc75cb358380d2e3de08a90";
const V4_POOL = "0xefb1c4891b5f81ab605331deb23c81d46358a06a4269519ac51a3280fd387804";
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

describe("hints", () => {
  test("a hint is named by the hash of its transaction's hash (checked against a real one)", () => {
    assert.equal(hintId(REAL_TX), REAL_HINT);
  });

  test("by default a swap is announced with its pool and nothing else", () => {
    // As heard on the stream on 26 December 2026: a swap in a Uniswap V4 pool and one in a V3 pool.
    const hint = readHint({
      hash: REAL_HINT,
      logs: [
        { address: V4_MANAGER, topics: [TOPIC.v4Swap, V4_POOL, ZERO], data: "0x" },
        { address: POOL.toUpperCase().replace("0X", "0x"), topics: [TOPIC.v3Swap, ZERO, ZERO], data: "0x" },
      ],
      txs: null,
      stateBlock: "0x197a9a4",
    });
    assert.deepEqual(hint.swaps, [
      { pool: V4_POOL, kind: "v4", from: V4_MANAGER, amounts: false },
      { pool: POOL, kind: "v3", from: POOL, amounts: false },
    ]);
    assert.equal(hint.stateBlock, 0x197a9a4);
    assert.equal(hint.txs, 0);
    assert.equal(hint.calldata, false);
  });

  test("tells what else the sender chose to share, and what is not a swap", () => {
    const shared = readHint({
      hash: "0x01",
      logs: [{ address: POOL, topics: [TOPIC.v2Swap, ZERO, ZERO], data: "0x" + "11".repeat(128) }],
      txs: [{ to: POOL, functionSelector: "0x022c0d9f", callData: "0x022c0d9f" + "00".repeat(64) }],
    });
    assert.equal(shared.swaps[0].amounts, true);
    assert.equal(shared.calldata, true);
    // A transfer, with the function called and nothing of what it was called with.
    const plain = readHint({ hash: "0x02", logs: [{ address: POOL, topics: [TRANSFER, ZERO, ZERO], data: "0x05" }], txs: [{ to: POOL, functionSelector: "0xa9059cbb", callData: "0xa9059cbb" }, { to: POOL }] });
    assert.deepEqual(plain.swaps, []);
    assert.equal(plain.logs, 1);
    assert.equal(plain.txs, 2);
    assert.equal(plain.calldata, false);
    assert.deepEqual(readHint({ hash: "0x03" }).swaps, [], "a hint may carry nothing but its name");
  });

  test("the stream repeats a pending transaction: only its first sighting is kept", () => {
    const hints = new Hints();
    const event = { hash: "0xaa", logs: [{ address: POOL, topics: [TOPIC.v3Swap], data: "0x" }] };
    const first = hints.add(event, 1000);
    assert.equal(first.at, 1000);
    assert.equal(hints.add(event, 13_000), null);
    assert.equal(hints.add({ hash: "0xbb" }, 14_000).swaps.length, 0);
    assert.equal(hints.seen, 3);
    assert.equal(hints.byId.size, 2);
    assert.equal(hints.byId.get("0xaa").times, 2);
    assert.equal(hints.byId.get("0xaa").at, 1000);
  });
});

describe("the stream", () => {
  let server, url;
  let connections = 0;
  before(async () => {
    server = createServer((request, response) => {
      connections++;
      if (connections === 1) {
        response.writeHead(503).end();
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (connections === 2) {
        // An event cut in two by the network, a keep-alive, something that is not an event, and the line drops.
        response.write(':ping\n\ndata: {"hash":"0x01","lo');
        setTimeout(() => response.write('gs":[]}\n\ndata: not json\n\ndata: {"no":"hash"}\n\ndata: {"hash":"0x02"}\n\n'), 20);
        setTimeout(() => response.destroy(), 60);
      } else {
        response.write('data: {"hash":"0x03"}\r\n\r\n');
      }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => server.closeAllConnections?.() ?? server.close());

  test("is read event by event, and picked up again when it drops", async () => {
    const heard = [];
    const status = [];
    const stop = new AbortController();
    const done = listen(
      (event) => {
        heard.push(event.hash);
        if (event.hash === "0x03") stop.abort();
      },
      { url, signal: stop.signal, onStatus: (text) => status.push(text.split(" ")[0]) },
    );
    await done;
    assert.deepEqual(heard, ["0x01", "0x02", "0x03"]);
    assert.deepEqual(status, ["disconnected", "connected", "disconnected", "connected"]);
    server.close();
  });
});

describe("what the hints were worth", () => {
  const tx = (n) => "0x" + n.toString(16).padStart(64, "0");
  const gap = (openedBy, extra) => ({ pools: [POOL, "0xbbb"], kinds: "v3+v2", netUsd: 1, openedBlock: 10, openedIndex: 3, openedBy, ...extra });
  const behind = { closedBlock: 10, closedIndex: 4, how: "arbitrage on the same pools", pace: "same block, very next transaction" };
  const swapHint = (hash, extra = {}) => ({ ...readHint({ hash: hintId(hash), logs: [{ address: POOL, topics: [TOPIC.v3Swap, ZERO, ZERO], data: extra.data ?? "0x" }] }), at: 1_000_000, times: 1 });

  test("what became of a gap, and what its hint let a searcher see", () => {
    assert.equal(fate(gap(tx(1), behind)), "closed right behind it");
    assert.equal(fate(gap(tx(1), { ...behind, closedIndex: 9, pace: "same block, later" })), "closed later in the same block");
    assert.equal(fate(gap(tx(1), { ...behind, closedBlock: 11, pace: "next block" })), "closed in a later block");
    // A searcher that goes partly through an exchange the bot does not follow looks like an ordinary trade: its place tells.
    assert.equal(fate(gap(tx(1), { closedBlock: 10, closedIndex: 4, how: "ordinary trade", pace: "same block, very next transaction" })), "closed right behind it");
    assert.equal(fate(gap(tx(1), { how: "nobody", pace: "still open at the end" })), "nobody closed it while we watched");

    assert.equal(sight(swapHint(tx(1)), gap(tx(1))), "the pool, no amounts");
    assert.equal(sight(swapHint(tx(1), { data: "0x" + "22".repeat(64) }), gap(tx(1))), "the pool and the amounts");
    assert.equal(sight(swapHint(tx(1)), { pools: ["0xccc", "0xddd"] }), "a swap, in another pool");
    assert.equal(sight({ swaps: [], calldata: true }, gap(tx(1))), "nothing about a swap");
  });

  test("matches hints to the transactions that landed and adds up the gaps they opened", async () => {
    const hints = [
      swapHint(tx(1)), // lands, opens a gap that is taken right behind it
      swapHint(tx(2)), // lands, opens a gap nobody takes in its block
      { ...readHint({ hash: hintId(tx(3)) }), at: 1_000_000, times: 1 }, // lands and opens a gap, but said nothing of a swap
      swapHint(tx(4)), // never lands while we watch
      { ...readHint({ hash: "0xb0b", logs: [{ address: POOL, topics: [TOPIC.v3Swap], data: "0x" }], txs: [{}, {}] }), at: 1_000_000, times: 3 }, // a bundle
    ];
    const blocks = {
      10: { timestamp: 1006, baseFee: "0x3b9aca00", txs: [tx(90), tx(91), tx(92), tx(1), tx(50)] },
      11: { timestamp: 1018, baseFee: "0x3b9aca00", txs: [tx(2), tx(3), tx(7)] },
    };
    const gaps = [
      gap(tx(1), { ...behind, closedBy: tx(50), netUsd: 4 }),
      gap(tx(2), { openedBlock: 11, openedIndex: 0, closedBlock: 12, closedIndex: 0, how: "arbitrage by another route", pace: "next block", closedBy: tx(60), netUsd: 2 }),
      gap(tx(3), { openedBlock: 11, openedIndex: 1, how: "nobody", pace: "still open at the end", netUsd: 0.5 }),
      gap(tx(7), { openedBlock: 11, openedIndex: 2, ...behind, closedBlock: 11, closedIndex: 3, closedBy: tx(61), netUsd: 8 }), // nobody hinted at this one
    ];
    const transactions = new Map([[tx(50), { profitUsd: 5 }]]);
    const asked = [];
    // The winner used 300,000 gas at 3 gwei on a base fee of 1: 0.0006 ETH of tip, $1.20 at $2,000, of the $5 it made.
    const receipt = async (hash) => (asked.push(hash), { to: hash === tx(50) ? "0xb07" : "0xsomebody", from: "0x" + hash.slice(-4), gasUsed: 300_000, gasPrice: "0xb2d05e00", block: 10 });
    const report = await backrunReport({ hints, blocks, gaps, transactions, receipt, nativeUsd: 2000 });

    assert.deepEqual(report.hints, { heard: 5, announcingASwap: 4, withAmounts: 0, bundles: 1, bundlesAnnouncingASwap: 1 });
    assert.deepEqual(report.landed, { count: 3, announcingASwap: 2, medianWaitSeconds: 18 });
    assert.deepEqual(report.gaps.all, { count: 4, usd: 14.5 });
    assert.deepEqual(report.gaps.openedByAHintedTransaction, { count: 3, usd: 6.5 });
    assert.deepEqual(report.gaps.bySight, [
      { name: "the pool, no amounts", count: 2, usd: 6, arbitrages: 2 },
      { name: "nothing about a swap", count: 1, usd: 0.5, arbitrages: 0 },
    ]);
    assert.deepEqual(report.gaps.byFate, [
      { name: "closed right behind it", count: 1, usd: 4, arbitrages: 1 },
      { name: "closed in a later block", count: 1, usd: 2, arbitrages: 1 },
      { name: "nobody closed it while we watched", count: 1, usd: 0.5, arbitrages: 0 },
    ]);
    assert.deepEqual({ count: report.visible.count, usd: report.visible.usd, unclaimed: report.visible.unclaimed }, { count: 2, usd: 6, unclaimed: { count: 1, usd: 2 } });
    assert.deepEqual(asked, [tx(50), tx(92)], "only those who traded right behind a hinted transaction are looked up, and who went right before it");
    assert.equal(report.winners.looked, 1);
    assert.equal(report.winners.medianGasUsed, 300_000);
    assert.ok(Math.abs(report.winners.medianTipShareOfProfit - 0.24) < 1e-9);
    assert.equal(report.examples[0].usd, 4);

    const lines = [];
    printBackrunReport({ ...report, chain: "ethereum", blocks: 2, minutes: 0.4, swaps: 9, pools: 3 }, (line) => lines.push(line));
    const text = lines.join("\n");
    assert.match(text, /Hints heard: 5/);
    assert.match(text, /opened by a hinted transaction: 3, \$6\.50/);
    assert.match(text, /could see coming \(the hint named one of their pools\): 2, \$6\.00/);
    assert.match(text, /24%/);
  });
});

describe("a sandwich is not a gap left for the taking", () => {
  const tx = (n) => "0x" + n.toString(16).padStart(64, "0");

  test("the same bot right before the transaction and right behind it is told apart", async () => {
    const hint = { ...readHint({ hash: hintId(tx(1)), logs: [{ address: POOL, topics: [TOPIC.v3Swap, ZERO, ZERO], data: "0x" }] }), at: 1_000_000, times: 1 };
    const blocks = { 10: { timestamp: 1006, baseFee: "0x0", txs: [tx(40), tx(1), tx(41)] } };
    const gaps = [{ pools: [POOL, "0xbbb"], kinds: "v3+v2", netUsd: 9, openedBlock: 10, openedIndex: 1, openedBy: tx(1), closedBlock: 10, closedIndex: 2, closedBy: tx(41), how: "arbitrage on the same pools" }];
    const receipt = async (hash) => ({ to: hash === tx(1) ? "0xrouter" : "0xb07", from: "0x" + hash.slice(-4), gasUsed: 200_000, gasPrice: "0x0", block: 10 });
    const report = await backrunReport({ hints: [hint], blocks, gaps, receipt, nativeUsd: 2000 });
    assert.deepEqual(report.gaps.byFate.map((row) => [row.name.split(":")[0], row.count]), [["sandwiched", 1]]);
    assert.deepEqual(report.visible.unclaimed, { count: 0, usd: 0 });
    assert.equal(report.winners.looked, 0, "what a sandwich pays says nothing of what a place behind costs");
  });
});

describe("right behind a hinted transaction, on a local chain", () => {
  let chain;
  after(() => chain?.stop());

  test("the contract trades without knowing the amount or the direction, and the report says who opened the gap and who took it", async () => {
    chain = await startChain();
    const m = await market(chain);
    const W = await m.token("WETH");
    const X = await m.token("X");
    const executor = await m.executor(); // owner: wallet 1, operator: wallet 2
    const settings = { native: W, nativeUsdHint: 2000, blockSeconds: 1, bases: { [W]: { symbol: "WETH", decimals: 18, stable: false } } };
    const bot = new Bot(chain.rpc, settings, { executor, from: chain.addresses[2], pretend: false }, { multicall: m.multicall });
    bot.engine.gasPrice = 1_000_000_000n;
    const capture = new Capture("local", bot.engine.gasPrice);
    bot.onPool = (address, meta) => capture.pool(address, meta);
    const positions = new Map();
    let seen = Number(await chain.client.getBlockNumber());
    const first = seen + 1;
    const follow = async () => {
      for (const logs of await logsByBlock(chain, ALL_TOPICS, seen + 1)) {
        seen = Number(logs[0].blockNumber);
        for (const log of logs) positions.set(`${seen}:${Number(log.logIndex)}`, [Number(log.transactionIndex), log.transactionHash]);
        capture.block(seen, logs);
        await bot.onLogs(logs);
      }
    };
    const one = await m.v2Pair(W, X, units(100), units(100_000), 0);
    const two = await m.v2Pair(W, X, units(100), units(100_000), 1);
    await m.v2Swap(one, W, units(0.01));
    await m.v2Swap(two, W, units(0.01));
    await follow();

    // Somebody is about to sell 3 WETH into the second pair. Their transaction is signed and waiting.
    const amount = units(3);
    const token0 = (await chain.read(two, ABI.pair, "token0")).toLowerCase();
    const [reserve0, reserve1] = await chain.read(two, ABI.pair, "getReserves");
    const [reserveIn, reserveOut] = token0 === W ? [reserve0, reserve1] : [reserve1, reserve0];
    const out = (amount * 997n * reserveOut) / (reserveIn * 1000n + amount * 997n);
    await chain.write(0, W, ABI.token, "mint", [two, amount]);
    await chain.rpc("evm_setAutomine", [false]);
    const theirs = await chain.wallets[0].writeContract({
      address: two, abi: ABI.pair, functionName: "swap", args: [token0 === W ? 0n : out, token0 === W ? out : 0n, chain.addresses[0], "0x"], gas: 300_000n, gasPrice: 2_000_000_000n,
    });

    // What MEV-Share lets a searcher know by default: the name, and that there is a swap in that pool.
    const heard = new Hints();
    const hint = heard.add({ hash: hintId(theirs), logs: [{ address: two, topics: [TOPIC.v2Swap, ZERO, ZERO], data: "0x" }], txs: null }, Date.now() - 2000);
    assert.deepEqual(hint.swaps.map((swap) => [swap.pool, swap.amounts]), [[two, false]]);

    // Every cycle through that pool, both ways round. A searcher sends each as its own bundle;
    // here both go into the same block, right behind the transaction, the one that borrows from the other pair first.
    const cycles = cyclesBehind(bot.book, hint, [W]).sort((a) => (a[0].pool.address === one ? -1 : 1));
    assert.equal(cycles.length, 2);
    const nonce = await chain.client.getTransactionCount({ address: chain.addresses[2] });
    const ours = [];
    for (const [i, cycle] of cycles.entries()) {
      ours.push(await chain.wallets[2].sendTransaction({ to: executor, data: attemptData(cycle, 2n ** 200n, 0n), gas: 1_000_000n, gasPrice: 1_000_000_000n, nonce: nonce + i }));
    }
    const owner = chain.addresses[1];
    const had = await chain.read(W, ABI.token, "balanceOf", [owner]);
    await chain.rpc("evm_mine");
    await chain.rpc("evm_setAutomine", [true]);

    const receipts = await Promise.all([theirs, ...ours].map((hash) => chain.client.getTransactionReceipt({ hash })));
    assert.deepEqual(receipts.map((r) => r.status), ["success", "success", "success"], "nothing reverts, not even the look that finds nothing");
    assert.equal(new Set(receipts.map((r) => r.blockNumber)).size, 1, "all three in one block");
    assert.deepEqual(receipts.map((r) => r.transactionIndex), [0, 1, 2], "theirs first, at the price it would have had anyway");
    const gained = (await chain.read(W, ABI.token, "balanceOf", [owner])) - had;
    assert.ok(gained > units(0.02), `the owner is paid (${gained})`);
    assert.ok(receipts[2].gasUsed < 80_000n, `the cycle that runs the wrong way finds nothing and costs ${receipts[2].gasUsed} gas`);

    // The same story, told by the measurement: the recording, the census and the hints.
    await follow();
    const blocks = {};
    for (let number = first; number <= seen; number++) {
      const block = await chain.client.getBlock({ blockNumber: BigInt(number) });
      blocks[number] = { timestamp: Number(block.timestamp), baseFee: "0x0", txs: block.transactions };
    }
    // Through a file, as the runner and the report command do.
    const folder = mkdtempSync(join(tmpdir(), "mevshare-"));
    capture.save(join(folder, "local.capture.json.gz"));
    const recording = loadCapture(join(folder, "local.capture.json.gz"));
    rmSync(folder, { recursive: true });
    const { gaps, transactions } = census(recording, settings, positions, { minNetUsd: 0.01 });
    const receipt = async (hash) => {
      const r = await chain.client.getTransactionReceipt({ hash });
      return { to: r.to, gasUsed: Number(r.gasUsed), gasPrice: "0x" + r.effectiveGasPrice.toString(16), block: Number(r.blockNumber) };
    };
    const report = await backrunReport({ hints: [...heard.byId.values()], blocks, gaps, transactions, receipt, nativeUsd: 2000 });
    assert.equal(report.landed.count, 1);
    assert.equal(report.gaps.openedByAHintedTransaction.count, 1);
    assert.deepEqual(report.gaps.bySight.map((row) => row.name), ["the pool, no amounts"]);
    assert.deepEqual(report.gaps.byFate.map((row) => row.name), ["closed right behind it"]);
    assert.equal(report.examples[0].openedBy, theirs);
    assert.equal(report.examples[0].closedBy, ours[0]);
    assert.equal(report.winners.looked, 1);
    assert.equal(report.winners.bots, 1);
    // What the census reckons the gap was worth is what the owner was paid, less the gas.
    const paidUsd = (Number(gained) / 1e18) * 2000;
    assert.ok(Math.abs(report.examples[0].usd - paidUsd) < paidUsd * 0.05 + 0.5, `the gap was reckoned at $${report.examples[0].usd}, the owner was paid $${paidUsd.toFixed(2)}`);
  });
});

// A pair heard and seen on 26 December 2026: the hint, and the transaction that landed a block later.
const REAL_TX = "0x55458792d02301761e4068b921b1cdedbbfa13203d42f180730f5cc7de674e60";
const REAL_HINT = "0x4007856d4de17eb8619c2c822977124e3d7a8809b0a6487bad1a4d6fb56e9ed8";
