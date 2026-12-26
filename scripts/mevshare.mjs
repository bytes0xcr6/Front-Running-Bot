// MEV-Share, measured. Nothing is sent: this listens to the public stream of
// hints and, afterwards, compares it with a recording of the chain.
//
//   node scripts/mevshare.mjs listen hints.jsonl [minutes]
//       writes every new hint to the file, one JSON line each, until stopped
//       (run it next to `ARB_CAPTURE=capture.json.gz npm start ethereum`)
//
//   node scripts/mevshare.mjs report hints.jsonl capture.json.gz [--min 0.005] [--out report.json]
//       which hinted transactions landed, which of them opened a price gap this
//       bot can close, what it was worth, who closed it and what they paid
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { CHAINS } from "../arb/chains.mjs";
import { eventPositions, loadCapture } from "../arb/capture.mjs";
import { Hints, STREAM, listen } from "../arb/mevshare.mjs";
import { endpoints, httpRpc } from "../arb/node.mjs";
import { backrunReport, printBackrunReport } from "../arb/mevshare-report.mjs";
import { census } from "../arb/study.mjs";

const [mode, ...args] = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const say = (text) => console.log(`[${new Date().toISOString().slice(11, 23)}] ${text}`);

if (mode === "listen" && args[0]) {
  const [path, minutes] = args;
  const hints = new Hints();
  const stop = new AbortController();
  let withSwap = 0;
  const end = () => {
    say(`${hints.seen} events, ${hints.byId.size} different hints, ${withSwap} of them announce a swap`);
    process.exit(0);
  };
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, end);
  if (minutes) setTimeout(end, Number(minutes) * 60_000);
  setInterval(() => say(`${hints.seen} events, ${hints.byId.size} different hints, ${withSwap} of them announce a swap`), 60_000).unref();
  await listen(
    (event) => {
      const hint = hints.add(event);
      if (!hint) return;
      if (hint.swaps.length) withSwap++;
      appendFileSync(path, JSON.stringify(hint) + "\n");
    },
    { url: process.env.MEVSHARE_STREAM ?? STREAM, signal: stop.signal, onStatus: say },
  );
} else if (mode === "report" && args[0] && args[1]) {
  const [hintsPath, capturePath] = args;
  const minNetUsd = Number(option("--min", 0.005));
  const hints = readFileSync(hintsPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const capture = loadCapture(capturePath);
  const chain = CHAINS[capture.chain];
  const rpc = httpRpc(endpoints(process.env.RPC_HTTP ?? chain.http));
  const hex = (n) => "0x" + n.toString(16);
  const first = capture.blocks[0][0];
  const last = capture.blocks.at(-1)[0];

  // Every transaction of the recorded blocks, in order (kept next to the recording for the next run).
  const blocksPath = capturePath.replace(/\.json\.gz$/, "") + ".blocks.json";
  let blocks; // number -> { timestamp, baseFee, miner, txs: [hash] }
  if (existsSync(blocksPath)) {
    blocks = JSON.parse(readFileSync(blocksPath));
  } else {
    blocks = {};
    let next = first;
    const worker = async () => {
      while (next <= last) {
        const number = next++;
        const block = await rpc("eth_getBlockByNumber", [hex(number), false]);
        if (block) blocks[number] = { timestamp: Number(block.timestamp), baseFee: block.baseFeePerGas, miner: block.miner, txs: block.transactions };
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    writeFileSync(blocksPath, JSON.stringify(blocks));
  }

  const positions = await eventPositions(capturePath, capture, chain, rpc);
  const { gaps, transactions, counts, engine } = census(capture, chain, positions, { minNetUsd });

  // What those who traded right behind a hinted transaction paid for the place.
  const receipt = async (hash) => {
    const r = await rpc("eth_getTransactionReceipt", [hash]).catch(() => null);
    return r && { to: r.to, from: r.from, ok: r.status === "0x1", gasUsed: Number(r.gasUsed), gasPrice: r.effectiveGasPrice, block: Number(r.blockNumber) };
  };
  const report = await backrunReport({ hints, blocks, gaps, transactions, receipt, nativeUsd: engine.nativeUsd });
  report.chain = capture.chain;
  report.blocks = last - first + 1;
  report.minutes = +(((last - first + 1) * chain.blockSeconds) / 60).toFixed(1);
  report.swaps = counts.swaps;
  report.pools = counts.pools;
  const out = option("--out", null);
  if (out) writeFileSync(out, JSON.stringify(report, null, 1));
  printBackrunReport(report);
} else {
  console.error("Usage:\n  node scripts/mevshare.mjs listen hints.jsonl [minutes]\n  node scripts/mevshare.mjs report hints.jsonl capture.json.gz [--min 0.005] [--out report.json]");
  process.exit(1);
}
