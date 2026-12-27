// How good is what the bot learns? Goes through recordings of dry runs (the
// files written with ARB_LOG) in the order things happened: before each result
// is shown to the Learner, it is asked what it expects. Then its answers are
// compared with what happened.
//
//   node scripts/learn-eval.mjs run1.jsonl run2.jsonl ...
//   LOSS_USD=0.01 SHARE=0.3 node scripts/learn-eval.mjs logs/*.jsonl
//
// A result here is a gap the bot saw: "made" if it was still there a block
// later (a bot at this distance would have had it), "not made" if it was gone.
import { readFileSync } from "node:fs";
import { CHAINS } from "../arb/chains.mjs";
import { Learner } from "../arb/learn.mjs";

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error("Usage: node scripts/learn-eval.mjs <recording.jsonl> ...");
  process.exit(1);
}
const lossUsd = Number(process.env.LOSS_USD ?? 0.01); // what a late look costs
const share = Number(process.env.SHARE ?? 0.3); // the part of the profit offered

/** The pools of a route, from its key ("<pool><0 or 1><pool><0 or 1>..."). */
function poolsOf(key) {
  const pools = [];
  for (let at = 0; at < key.length; ) {
    const short = key[at + 42] === "0" || key[at + 42] === "1";
    const size = short && (at + 43 === key.length || key.startsWith("0x", at + 43)) ? 42 : 66;
    pools.push(key.slice(at, at + size));
    at += size + 1;
  }
  return pools;
}
const tradeOf = (pools, netUsd, kinds) => ({
  key: pools.join(">"),
  netUsd,
  // A V4 pool is known by an id of 32 bytes. Older recordings do not say which of the others are V2.
  cycle: pools.map((address, i) => ({ pool: { address, v3: kinds ? kinds[i] !== "v2" : true, v4: address.length === 66 } })),
});

// The results, per chain, in order.
const samples = [];
for (const file of files) {
  const found = new Map();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const blockMs = (CHAINS[e.chain]?.blockSeconds ?? 1) * 1000;
    if (e.event === "found") found.set(e.key, e);
    if (e.event === "closed") {
      const seen = found.get(e.key);
      samples.push({ chain: e.chain, trade: tradeOf(poolsOf(e.key), e.netUsd, seen?.kinds), reactMs: seen?.reactMs, made: e.lastedMs >= Math.max(900, blockMs) });
    }
    // Refused by the node's newest block although it paid on the block the bot was looking at: somebody was faster.
    if (e.event === "rejected" && e.onOurBlock === "ok") samples.push({ chain: e.chain, trade: tradeOf(e.pools, e.expectedNetUsd), made: false });
  }
}
if (samples.length < 20) {
  console.error(`Only ${samples.length} results in these recordings: too few to say anything.`);
  process.exit(1);
}

// One Learner per chain, as when the bot runs. Each result is predicted first, then learned from.
const learners = new Map();
const asked = [];
for (const sample of samples) {
  if (!learners.has(sample.chain)) learners.set(sample.chain, new Learner({ explore: 0 }));
  const learner = learners.get(sample.chain);
  const seenBefore = learner.results;
  const chance = learner.chance(sample.trade, { reactMs: sample.reactMs });
  const plan = learner.decide(sample.trade, { lossUsd, share, reactMs: sample.reactMs });
  asked.push({ ...sample, chance, send: plan.send, seenBefore });
  learner.learn(sample.trade, { made: sample.made, weight: 0.5, reactMs: sample.reactMs });
}

// Judge it on the second half of each chain's results: by then it has had something to learn from.
const perChain = new Map();
for (const a of asked) perChain.set(a.chain, [...(perChain.get(a.chain) ?? []), a]);
const judged = [...perChain.values()].flatMap((list) => list.slice(Math.floor(list.length / 2)));
const earlier = [...perChain.values()].flatMap((list) => list.slice(0, Math.floor(list.length / 2)));
const rate = (list) => list.filter((a) => a.made).length / Math.max(1, list.length);
const brier = (list, guess) => list.reduce((sum, a) => sum + (guess(a) - (a.made ? 1 : 0)) ** 2, 0) / Math.max(1, list.length);
const baseRate = rate(earlier); // what one would say knowing only how often gaps were made before
const usd = (list) => list.reduce((sum, a) => sum + (a.made ? a.trade.netUsd * (1 - share) : -lossUsd), 0);
const sentByIt = judged.filter((a) => a.send);

const pct = (x) => (x * 100).toFixed(1) + "%";
console.log(`${samples.length} gaps in ${files.length} recordings (${[...perChain].map(([chain, list]) => `${chain} ${list.length}`).join(", ")})`);
console.log(`Made (still there a block later): ${pct(rate(asked))} of all; judged on the later half of each chain: ${judged.length} gaps, ${pct(rate(judged))} made\n`);
console.log("How wrong its chances were (Brier score: 0 is perfect, lower is better)");
console.log(`  the Learner                          ${brier(judged, (a) => a.chance).toFixed(4)}`);
console.log(`  always saying the earlier rate (${pct(baseRate)})  ${brier(judged, () => baseRate).toFixed(4)}`);
console.log(`  always saying 50%                    ${brier(judged, () => 0.5).toFixed(4)}\n`);
const likely = judged.filter((a) => a.chance >= 0.5);
const unlikely = judged.filter((a) => a.chance < 0.2);
console.log(`Of the ${likely.length} it gave an even chance or better, ${likely.filter((a) => a.made).length} were made (${pct(rate(likely))})`);
console.log(`Of the ${unlikely.length} it gave less than 20%, ${unlikely.filter((a) => a.made).length} were made (${pct(rate(unlikely))})\n`);
console.log(`If each late look cost $${lossUsd} and ${share * 100}% of the profit were offered:`);
console.log(`  sending every one:           ${judged.length} sent, ${judged.filter((a) => a.made).length} made, $${usd(judged).toFixed(2)}`);
console.log(`  sending what it expected to pay: ${sentByIt.length} sent, ${sentByIt.filter((a) => a.made).length} made, $${usd(sentByIt).toFixed(2)}`);
for (const [chain, learner] of learners) {
  if (learner.results >= 20) console.log(`\n${chain}: what weighs most\n  ` + learner.explain().slice(0, 5).map(([name, weight]) => `${name} ${weight > 0 ? "+" : ""}${weight}`).join(", "));
}
