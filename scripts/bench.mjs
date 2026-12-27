// Measures how long the bot takes to decide what to do with each block, by
// replaying recorded market data (no network).
//
//   node scripts/bench.mjs [capture.json.gz] [rounds]
//
// Prints the time per block and a fingerprint of every trade proposed: the
// fingerprint must not change when the code is made faster.
import { createHash } from "node:crypto";
import { CHAINS } from "../arb/chains.mjs";
import { loadCapture, replay } from "../arb/capture.mjs";

const path = process.argv[2] ?? new URL("../test/fixtures/base.capture.json.gz", import.meta.url).pathname;
const rounds = Number(process.argv[3] ?? 5);
const capture = loadCapture(path);
const chain = process.env.V4 === "0" ? { ...CHAINS[capture.chain], v4: undefined } : CHAINS[capture.chain];

export function run() {
  const times = [];
  const hash = createHash("sha256");
  let proposed = 0;
  const { book } = replay(capture, chain, {
    onBlock(number, candidates, ms) {
      times.push(ms);
      for (const c of candidates) {
        proposed++;
        hash.update(`${number}:${c.key}:${c.base}:${c.amountIn}:${c.profit};`);
      }
    },
  });
  times.sort((a, b) => a - b);
  const at = (share) => times[Math.min(times.length - 1, Math.floor(times.length * share))];
  return {
    blocks: times.length,
    pools: book.pools.size,
    proposed,
    fingerprint: hash.digest("hex").slice(0, 16),
    totalMs: times.reduce((a, b) => a + b, 0),
    medianMs: at(0.5),
    p99Ms: at(0.99),
    worstMs: times.at(-1),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let best = null;
  for (let i = 0; i < rounds; i++) {
    const result = run();
    if (!best || result.totalMs < best.totalMs) best = result;
  }
  const ms = (n) => n.toFixed(n < 10 ? 3 : 1) + " ms";
  console.log(`${capture.chain}: ${best.blocks} blocks, ${best.pools} pools, ${best.proposed} trades proposed, fingerprint ${best.fingerprint}`);
  console.log(`total ${ms(best.totalMs)} | per block: median ${ms(best.medianMs)}, 99% under ${ms(best.p99Ms)}, worst ${ms(best.worstMs)} (best of ${rounds} rounds)`);
}
