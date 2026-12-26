// Studies a recorded market (ARB_CAPTURE=file npm start <chain>): replays it
// one transaction at a time and follows every price gap the bot would have
// traded from the transaction that opened it to the one that closed it.
//
//   node scripts/study.mjs capture.json.gz [--min 0.005] [--out study.json] [--receipts 200]
//
// It answers, with the chain's own history, the questions that decide whether
// arbitrage can pay from where you stand: how long does a gap live, who
// closes it, how far down the block, and how much of the gain they pay away.
// The recording has no transaction positions, so they are read from the node
// (and kept next to the recording for the next run).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { CHAINS } from "../arb/chains.mjs";
import { loadCapture } from "../arb/capture.mjs";
import { ALL_TOPICS } from "../arb/events.mjs";
import { endpoints, fetchLogs, httpRpc } from "../arb/node.mjs";
import { census, summarise } from "../arb/study.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const path = args.find((a) => !a.startsWith("--") && a.endsWith(".gz"));
if (!path) {
  console.error("Usage: node scripts/study.mjs capture.json.gz [--min 0.005] [--out study.json] [--receipts 200]");
  process.exit(1);
}
const minNetUsd = Number(option("--min", 0.005));
const maxReceipts = Number(option("--receipts", 200));
const capture = loadCapture(path);
// V4=0: as if the chain had no Uniswap V4 (to see what reading it adds).
const chain = process.env.V4 === "0" ? { ...CHAINS[capture.chain], v4: undefined } : CHAINS[capture.chain];
const rpc = httpRpc(endpoints(process.env.RPC_HTTP ?? chain.http));
const hex = (n) => "0x" + n.toString(16);

// ---- Where each event sits in its block ----

const first = capture.blocks[0][0];
const last = capture.blocks.at(-1)[0];
const positionsPath = path.replace(/\.json\.gz$/, "") + ".txs.json";
let positions; // "block:logIndex" -> [transaction index, hash]
if (existsSync(positionsPath)) {
  positions = new Map(Object.entries(JSON.parse(readFileSync(positionsPath))));
} else {
  positions = new Map();
  const step = chain.logChunk * 8;
  const ranges = [];
  for (let from = first; from <= last; from += step) ranges.push([from, Math.min(last, from + step - 1)]);
  let next = 0;
  const worker = async () => {
    while (next < ranges.length) {
      const [from, to] = ranges[next++];
      for (const log of await fetchLogs(rpc, ALL_TOPICS, from, to, chain.logChunk)) {
        positions.set(`${Number(log.blockNumber)}:${Number(log.logIndex)}`, [Number(log.transactionIndex), log.transactionHash]);
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  writeFileSync(positionsPath, JSON.stringify(Object.fromEntries(positions)));
}

// ---- Replay, one transaction at a time ----

const { gaps: all, transactions: txs, counts, engine } = census(capture, chain, positions, { minNetUsd });
const closed = all.filter((o) => o.closedBy !== undefined);

// ---- What the winners paid ----

const winners = closed.filter((o) => o.how.startsWith("arbitrage") && o.closedBy).sort((a, b) => b.netUsd - a.netUsd);
const wanted = [...new Set(winners.map((o) => o.closedBy))].slice(0, maxReceipts);
const blocksNeeded = new Map();
let cursor = 0;
const fetchReceipts = async () => {
  while (cursor < wanted.length) {
    const hash = wanted[cursor++];
    try {
      const receipt = await rpc("eth_getTransactionReceipt", [hash]);
      if (!receipt) continue;
      const number = Number(receipt.blockNumber);
      if (!blocksNeeded.has(number)) blocksNeeded.set(number, rpc("eth_getBlockByNumber", [hex(number), false]).catch(() => null));
      const block = await blocksNeeded.get(number);
      const gasUsed = BigInt(receipt.gasUsed);
      const price = BigInt(receipt.effectiveGasPrice ?? 0);
      const baseFee = BigInt(block?.baseFeePerGas ?? 0);
      const usd = (wei) => (Number(wei) / 1e18) * engine.nativeUsd;
      Object.assign(txs.get(hash), {
        to: receipt.to,
        from: receipt.from,
        ok: receipt.status === "0x1",
        gasUsed: Number(gasUsed),
        feeUsd: usd(gasUsed * price + BigInt(receipt.l1Fee ?? 0)),
        tipUsd: usd(gasUsed * (price > baseFee ? price - baseFee : 0n)),
        gasPriceTimesUsual: Number(price) / Number(capture.gasPrice),
        blockTxs: block?.transactions.length,
      });
    } catch {}
  }
};
await Promise.all([fetchReceipts(), fetchReceipts(), fetchReceipts(), fetchReceipts()]);

// ---- Report ----

const median = (list) => (list.length ? [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)] : null);
const money = (n) => "$" + n.toFixed(n < 10 ? 2 : 0);
const minutes = ((last - first + 1) * chain.blockSeconds) / 60;
const report = {
  chain: capture.chain,
  blocks: last - first + 1,
  minutes: +minutes.toFixed(1),
  transactionsWithPoolEvents: counts.transactions,
  swaps: counts.swaps,
  pools: counts.pools,
  minNetUsd,
  ...summarise(all, minutes),
};
const withReceipt = winners.filter((o) => txs.get(o.closedBy)?.to);
const bots = new Map();
for (const o of withReceipt) {
  const tx = txs.get(o.closedBy);
  const bot = bots.get(tx.to) ?? { bot: tx.to, wins: 0, gapsUsd: 0 };
  bot.wins++;
  bot.gapsUsd += o.netUsd;
  bots.set(tx.to, bot);
}
report.winners = {
  sampled: withReceipt.length,
  bots: bots.size,
  top: [...bots.values()].sort((a, b) => b.gapsUsd - a.gapsUsd).slice(0, 8).map((b) => ({ ...b, gapsUsd: +b.gapsUsd.toFixed(2) })),
  medianIndexInBlock: median(withReceipt.map((o) => o.closedIndex)),
  medianGasUsed: median(withReceipt.map((o) => txs.get(o.closedBy).gasUsed)),
  medianFeeUsd: median(withReceipt.map((o) => txs.get(o.closedBy).feeUsd)),
  medianGasPriceTimesUsual: median(withReceipt.map((o) => txs.get(o.closedBy).gasPriceTimesUsual)),
  // Of what the winner made (by its own swaps), how much went in fees.
  medianFeeShareOfProfit: median(
    withReceipt.map((o) => txs.get(o.closedBy)).filter((tx) => tx.profitUsd > 0).map((tx) => tx.feeUsd / tx.profitUsd),
  ),
};

const out = option("--out", null);
if (out) writeFileSync(out, JSON.stringify({ report, gaps: all, transactions: Object.fromEntries(txs) }));

console.log(`${report.chain}: ${report.blocks} blocks (${report.minutes} min), ${report.swaps} swaps in ${report.pools} pools`);
console.log(`${report.gaps} price gaps worth more than ${money(minNetUsd)} after gas, ${money(report.usd)} in all`);
const print = (title, rows) => {
  console.log(`\n${title}`);
  for (const row of rows) console.log(`  ${row.name.padEnd(36)} ${String(row.count).padStart(5)}  ${money(row.usd).padStart(9)}  median ${money(row.medianUsd)}`);
};
print("How long they lived (all gaps)", report.byPace);
print("What closed them", report.byCloser);
print("Gaps taken by an arbitrage, by how fast", report.taken);
print("Gaps taken by an arbitrage, by kinds of pool", report.takenByKind);
if (withReceipt.length) {
  const w = report.winners;
  console.log(`\nThe winners (${w.sampled} looked at, ${w.bots} bots)`);
  for (const b of w.top) console.log(`  ${b.bot}  ${String(b.wins).padStart(4)} gaps  ${money(b.gapsUsd)}`);
  console.log(`  position in the block (median): ${w.medianIndexInBlock}; gas used: ${w.medianGasUsed}; fee paid: ${money(w.medianFeeUsd ?? 0)}`);
  console.log(`  gas price against the usual: ${w.medianGasPriceTimesUsual?.toFixed(2)} times; fees as a share of the winner's own gain: ${w.medianFeeShareOfProfit === null ? "unknown" : (w.medianFeeShareOfProfit * 100).toFixed(0) + "%"}`);
}
const r = report.reach;
console.log(`\nWithin reach of a bot that waits for a block`);
if (r.takenUsd > 0) {
  console.log(`  Arbitrageurs took ${money(r.takenUsd)} (${money(r.takenUsdPerDay)} a day at this pace).`);
  console.log(`  ${money(r.afterTheBlockUsd)} of it (${(r.afterTheBlockShare * 100).toFixed(1)}%, ${r.afterTheBlockCount} gaps) was still there once the block that opened it was out: ${money(r.afterTheBlockUsdPerDay)} a day, to be shared with every other bot.`);
  console.log(`  The rest was closed inside the block that opened it: only those who see transactions before their block is published compete for it.`);
} else {
  console.log(`  No gap was taken by an arbitrage in this recording.`);
}

if (report.lingering.length) {
  console.log(`\nRoutes whose gaps outlived their block (gaps, worth, how many an arbitrage took)`);
  for (const route of report.lingering) {
    console.log(`  ${route.pools.map((pool) => pool.slice(0, 10)).join(" > ").padEnd(36)} ${route.kinds.padEnd(9)} ${String(route.count).padStart(3)} ${money(route.usd).padStart(8)}  ${route.tookIt}`);
  }
}
