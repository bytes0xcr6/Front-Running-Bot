// What the bot learns from its own results (arb/learn.mjs): made-up markets
// with a known rule, and the Learner has to find the rule from results alone.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Learner } from "../arb/learn.mjs";

/** The same "random" numbers on every run. */
function dice(seed = 7) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pool = (address, kind = "v3") => ({ address, v3: kind !== "v2" || undefined, v4: kind === "v4" || undefined, proven: true });
const trade = (netUsd, ...pools) => ({ key: pools.map((p) => p.address).join(">"), netUsd, cycle: pools.map((p) => ({ pool: p })) });

const folder = mkdtempSync(join(tmpdir(), "arb-learn-"));
after(() => rmSync(folder, { recursive: true, force: true }));

test("knows nothing at first: it expects little, and sends only what pays even so", () => {
  const learner = new Learner({ random: dice(), explore: 0 });
  const t = trade(1, pool("a"), pool("b"));
  assert.ok(Math.abs(learner.chance(t) - 0.1) < 1e-12, "one chance in ten, until results say otherwise");
  // One chance in ten of 70 cents is worth nine in ten of losing half a cent, not of losing ten.
  assert.equal(learner.decide(t, { lossUsd: 0.005, share: 0.3 }).send, true);
  assert.equal(learner.decide(t, { lossUsd: 0.1, share: 0.3 }).send, false);
  // The tip is paid per unit of gas: a look that finds nothing still pays its part of it.
  assert.equal(learner.decide(t, { lossUsd: 0.005, tipLost: 0.3, share: 0.3 }).send, false);
  assert.equal(new Learner({ prior: 0.5 }).chance(t), 0.5);
});

test("learns which routes it wins and which it never gets to", () => {
  const random = dice();
  const learner = new Learner({ random });
  const ours = trade(0.5, pool("quiet1"), pool("quiet2"));
  const theirs = trade(0.5, pool("busy1"), pool("busy2"));
  for (let i = 0; i < 100; i++) {
    learner.learn(ours, { made: random() < 0.9 });
    learner.learn(theirs, { made: random() < 0.05 });
  }
  assert.ok(learner.chance(ours) > 0.8, `the quiet route: ${learner.chance(ours)}`);
  assert.ok(learner.chance(theirs) < 0.2, `the busy route: ${learner.chance(theirs)}`);
  // A new route through one of the busy pools starts with that pool's record against it.
  assert.ok(learner.chance(trade(0.5, pool("busy1"), pool("new"))) < 0.4, `through a busy pool: ${learner.chance(trade(0.5, pool("busy1"), pool("new")))}`);
  assert.ok(learner.chance(trade(0.5, pool("quiet1"), pool("new"))) > learner.chance(trade(0.5, pool("busy1"), pool("new"))));
});

test("learns a rule it was never told, and applies it to routes it has never seen", () => {
  // In this market big gaps are always taken by somebody faster, and small ones through V4 are left alone.
  const random = dice(11);
  const learner = new Learner({ random });
  let n = 0;
  const sample = () => {
    const big = random() < 0.5;
    const v4 = random() < 0.5;
    const t = trade(big ? 5 + random() * 20 : 0.05 + random() * 0.2, pool(`p${n++}`, v4 ? "v4" : "v3"), pool(`p${n++}`, v4 ? "v4" : "v2"));
    return [t, random() < (big ? 0.03 : v4 ? 0.9 : 0.4)];
  };
  for (let i = 0; i < 600; i++) {
    const [t, made] = sample();
    learner.learn(t, { made });
  }
  // Fresh trades: does what it says agree with what happens?
  let right = 0;
  let briers = 0;
  for (let i = 0; i < 400; i++) {
    const [t, made] = sample();
    const chance = learner.chance(t);
    if (chance > 0.5 === made) right++;
    briers += (chance - (made ? 1 : 0)) ** 2;
  }
  assert.ok(right / 400 > 0.75, `right ${right} times of 400`);
  assert.ok(briers / 400 < 0.19, `error ${briers / 400}: better than saying 50% every time (0.25)`);
  assert.ok(learner.chance(trade(15, pool("x"), pool("y"))) < 0.2, "a big gap: probably gone");
  assert.ok(learner.chance(trade(0.1, pool("x", "v4"), pool("y", "v4"))) > 0.7, "a small one through V4: probably ours");
  const [[strongest]] = learner.explain();
  assert.equal(strongest, "size", "and it can say what weighs most");
});

test("starts from the share it was told to prefer, whichever that is", () => {
  for (const prefer of [0.1, 0.3, 0.5, 0.7, 0.9]) assert.equal(new Learner({ prefer }).share({ sure: true }), prefer);
  // And it can still come down from it: where 10% always wins, it ends up offering 10%.
  const learner = new Learner({ prefer: 0.7, random: dice(5) });
  const t = trade(1, pool("a"), pool("b"));
  for (let i = 0; i < 400; i++) {
    const share = learner.share();
    learner.learn(t, { made: true, usd: 1 - share, share });
  }
  assert.equal(learner.share({ sure: true }), 0.1);
});

test("finds how much of the profit is enough to offer, and offers no more", () => {
  // Here a rival offers 40%: less than that never wins, more always does.
  const random = dice(3);
  const learner = new Learner({ random });
  const t = trade(1, pool("a"), pool("b"));
  let kept = 0;
  for (let i = 0; i < 300; i++) {
    const share = learner.share();
    const made = share > 0.4;
    learner.learn(t, { made, share });
    if (i >= 200 && made) kept += 1 - share;
  }
  assert.equal(learner.share({ sure: true }), 0.5, "the smallest share above the rival's");
  assert.ok(kept / 100 > 0.42, `by the end it keeps ${(kept / 100).toFixed(2)} of each dollar (the most possible here is 0.50)`);

  // And where offering more buys nothing (first come, first served), it offers the least.
  const fifo = new Learner({ random });
  for (let i = 0; i < 300; i++) fifo.learn(t, { made: random() < 0.6, share: fifo.share() });
  assert.equal(fifo.share({ sure: true }), 0.1);
});

test("does not send what is expected to lose, except now and then to check", () => {
  const random = dice(5);
  const learner = new Learner({ random, explore: 0.05 });
  const lost = trade(0.2, pool("busy1"), pool("busy2"));
  for (let i = 0; i < 30; i++) learner.learn(lost, { made: false });
  let sent = 0;
  for (let i = 0; i < 1000; i++) if (learner.decide(lost, { lossUsd: 0.02, share: 0.3 }).send) sent++;
  assert.ok(sent > 20 && sent < 90, `sent ${sent} of 1000`);
  const plan = new Learner({ explore: 0, prior: 0.5 }).decide(trade(0.01, pool("a"), pool("b")), { lossUsd: 0.02, share: 0.3 });
  assert.equal(plan.send, false);
  assert.match(plan.why, /50% chance of \$0\.0070 against \$0\.0200 lost/);
  // Through block builders a miss costs nothing: there is nothing to weigh.
  assert.equal(learner.decide(lost, { lossUsd: 0, share: 0.3 }).send, true);
});

test("stops for the day at the loss limit, and starts again when the day has passed", () => {
  let clock = 1_000_000;
  const learner = new Learner({ maxDailyLossUsd: 1, explore: 0, now: () => clock });
  const t = trade(5, pool("a"), pool("b"));
  for (let i = 0; i < 9; i++) {
    assert.equal(learner.decide(t, { lossUsd: 0.1, share: 0.3 }).send || learner.chance(t) < 0.1, true);
    learner.learn(t, { made: false, usd: -0.11 });
    clock += 60_000;
  }
  assert.ok(Math.abs(learner.today() + 0.99) < 1e-9);
  const good = trade(50, pool("c"), pool("d")); // however good it looks
  const stopped = learner.decide(good, { lossUsd: 0.1, share: 0.3 });
  assert.equal(stopped.send, false);
  assert.match(stopped.why, /more than what is left of the day's limit/);
  learner.learn(t, { made: false, usd: -0.05 });
  assert.match(learner.decide(good, { lossUsd: 0, share: 0.3 }).why, /the limit is \$1/);
  // What it earns counts against what it lost.
  learner.learn(good, { made: true, usd: 3 });
  assert.equal(learner.decide(good, { lossUsd: 0.1, share: 0.3 }).send, true);
  learner.learn(good, { made: false, usd: -4.5 });
  assert.equal(learner.decide(good, { lossUsd: 0.1, share: 0.3 }).send, false);
  clock += 25 * 3600 * 1000;
  assert.equal(learner.today(), 0);
  assert.equal(learner.decide(good, { lossUsd: 0.1, share: 0.3 }).send, true);
});

test("remembers between runs", () => {
  const file = join(folder, "deep", "model.json");
  const random = dice(9);
  const first = new Learner({ file, random });
  const ours = trade(0.5, pool("quiet1", "v4"), pool("quiet2"));
  const theirs = trade(8, pool("busy1"), pool("busy2", "v2"));
  for (let i = 0; i < 50; i++) {
    first.learn(ours, { made: true, usd: 0.3, share: 0.3 });
    first.learn(theirs, { made: false, usd: -0.01, share: 0.1 });
  }
  const second = new Learner({ file });
  assert.equal(second.results, 100);
  assert.equal(second.chance(ours), first.chance(ours));
  assert.equal(second.chance(theirs), first.chance(theirs));
  assert.equal(second.share({ sure: true }), first.share({ sure: true }));
  assert.ok(Math.abs(second.today() - first.today()) < 1e-9 && second.today() > 14);
  assert.match(second.summary(), /100 results learned from, offering \d+% of the profit, last 24 h \+\$14\.50/);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).version, 1);
});

test("a missing or damaged file is a fresh start, not a failure", () => {
  const file = join(folder, "broken.json");
  writeFileSync(file, "{ not json");
  const learner = new Learner({ file });
  assert.equal(learner.results, 0);
  learner.learn(trade(1, pool("a"), pool("b")), { made: true });
  assert.equal(new Learner({ file }).results, 1);
  // Somewhere it cannot write: it goes on with what it has in memory.
  const nowhere = new Learner({ file: join(file, "inside-a-file", "model.json") });
  nowhere.learn(trade(1, pool("a"), pool("b")), { made: true });
  assert.equal(nowhere.results, 1);
});
