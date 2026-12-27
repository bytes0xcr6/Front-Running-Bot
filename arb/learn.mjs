// What the bot learns from its own results, kept in a file between runs.
//
// Finding a gap is arithmetic; whether the bot gets to it first is not. Every
// gap it sees ends one of two ways (it was still there a block later, or
// somebody was faster), and every trade it sends ends one of four (made, too
// late, never included, reverted). From those the Learner works out:
//
//   chance   how likely this trade is to be made, from where it goes, how big
//            it is and how the same route and pools went before
//   share    how much of the profit to offer for a place in the block: what
//            has been enough before, and not more
//   whether  to send at all: only when what it expects to win outweighs what
//            losing costs, and never beyond the day's loss limit
//
// Nothing here is needed to trade safely (the contract already refuses any
// trade that does not pay): it decides which trades are worth their gas.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const DAY_MS = 24 * 3600 * 1000;
const FEATURES = ["always", "size", "three swaps", "V4", "V2", "trusted pools", "delay", "this route before", "its pools before"];
const MAX_ROUTES = 5000;

const sigmoid = (z) => 1 / (1 + Math.exp(-z));
const clamp = (x, low, high) => Math.min(high, Math.max(low, x));
/** How it has gone so far, as a number around zero: +1 always well, -1 always badly, 0 unknown. */
const record = (entry) => {
  const [won, tried] = entry ?? [0, 0];
  const rate = (won + 1) / (tried + 2);
  return clamp(Math.log(rate / (1 - rate)) / 3, -1.5, 1.5);
};

/** What the bot has learned from its own results (see the top of this file), and what it decides with it. */
export class Learner {
  /**
   * @param file             where to keep what was learned (nothing is kept if omitted)
   * @param shares           the parts of the profit it may offer
   * @param prior            the chance it gives a trade before it has learned anything. Low on purpose:
   *                         measured from public nodes, about one gap in fifty is still there a block later
   * @param prefer           the share to start from, before anything is known
   * @param maxDailyLossUsd  stop sending when the last 24 hours have cost this much more than they earned
   * @param explore          the part of the trades it would skip that it tries anyway, to notice when things change
   * @param rate             how fast new results replace old beliefs
   * @param random, now      for tests
   */
  constructor({ file, shares = [0.1, 0.3, 0.5, 0.7, 0.9], maxDailyLossUsd = 5, explore = 0.03, rate = 0.15, prior = 0.1, prefer, random = Math.random, now = Date.now } = {}) {
    this.file = file;
    this.shares = shares;
    this.maxDailyLossUsd = maxDailyLossUsd;
    this.explore = explore;
    this.rate = rate;
    this.random = random;
    this.now = now;
    this.weights = FEATURES.map((_, i) => (i === 0 ? Math.log(prior / (1 - prior)) : 0));
    this.routes = new Map(); // route -> [made, tried]
    this.pools = new Map(); // pool -> [made, tried]
    this.arms = shares.map(() => [1, 1]); // per share: [times it was enough + 1, times it was not + 1]
    if (prefer !== undefined) {
      // Start from the preferred share: it is taken to be enough, and the smaller ones are
      // doubted until they have been tried (now and then they are) and shown to win too.
      const start = this.#nearest(prefer);
      this.arms[start][0] += 2;
      for (let i = 0; i < start; i++) this.arms[i] = [0.05, 1.95];
    }
    this.ledger = []; // [time, usd]: what each result earned (+) or cost (-)
    this.results = 0;
    this.#load();
  }

  /** What the Learner looks at in a trade. `reactMs`: how long after the events it is being sent. */
  #features(trade, { reactMs = 0 } = {}) {
    const hops = trade.cycle.length;
    const worst = Math.min(...trade.cycle.map(({ pool }) => record(this.pools.get(pool.address))));
    return [
      1,
      clamp((Math.log10(Math.max(trade.netUsd, 0.001)) + 1) / 2, -1, 2), // $0.10 -> 0, $10 -> 1
      hops === 3 ? 1 : 0,
      trade.cycle.filter(({ pool }) => pool.v4).length / hops,
      trade.cycle.filter(({ pool }) => !pool.v3).length / hops,
      trade.cycle.every(({ pool }) => pool.proven) ? 1 : 0,
      clamp(Math.log10(reactMs + 1) / 3, 0, 1.5), // 1 s -> 1
      record(this.routes.get(trade.key)),
      worst,
    ];
  }

  /** How likely the trade is to be made if it is sent now: between 0 and 1 (`prior` when nothing is known). */
  chance(trade, context) {
    const x = this.#features(trade, context);
    return sigmoid(x.reduce((sum, value, i) => sum + value * this.weights[i], 0));
  }

  /** What the last 24 hours have earned (+) or cost (-), in dollars. */
  today() {
    const since = this.now() - DAY_MS;
    while (this.ledger.length && this.ledger[0][0] < since) this.ledger.shift();
    return this.ledger.reduce((sum, [, usd]) => sum + usd, 0);
  }

  /** The share that has left most so far: often enough to win, and no more. With `sure`, no trying of others. */
  share({ sure = false } = {}) {
    let best = 0;
    let bestValue = -1;
    this.arms.forEach(([enough, short], i) => {
      const rate = sure ? enough / (enough + short) : this.#beta(enough, short);
      const value = rate * (1 - this.shares[i]);
      if (value > bestValue) [best, bestValue] = [i, value];
    });
    return this.shares[best];
  }

  /**
   * Whether to send this trade, and offering what.
   * @param lossUsd  what it costs if the gap is gone when it arrives (0 through block builders,
   *                 who leave a failed trade out; elsewhere, the gas of looking)
   * @param tipLost  the part of the tip offered that is paid even then (a tip is paid per unit
   *                 of gas: a look uses a fifth of the gas of the trade, and pays a fifth of the tip)
   * @param share    a fixed share to offer, instead of the learned one
   * @returns { send, why, chance, share, expectedUsd }
   */
  decide(trade, { lossUsd: gasLost = 0, tipLost = 0, share, reactMs } = {}) {
    const chance = this.chance(trade, { reactMs });
    const offered = share ?? this.share();
    const lossUsd = gasLost + Math.max(0, trade.netUsd) * offered * tipLost;
    const expectedUsd = chance * trade.netUsd * (1 - offered) - (1 - chance) * lossUsd;
    const plan = { chance, share: offered, expectedUsd };
    const room = this.maxDailyLossUsd + this.today();
    if (room <= 0) return { ...plan, send: false, why: `the last 24 hours cost $${(-this.today()).toFixed(2)}: the limit is $${this.maxDailyLossUsd}` };
    if (lossUsd > room) return { ...plan, send: false, why: `losing would cost $${lossUsd.toFixed(4)}, more than what is left of the day's limit ($${room.toFixed(2)})` };
    if (expectedUsd > 0) return { ...plan, send: true, why: "expected to pay" };
    // Now and then, one it would skip: routes change hands, and only trying shows it.
    if (this.random() < this.explore) return { ...plan, send: true, why: "trying it anyway" };
    return { ...plan, send: false, why: `${Math.round(chance * 100)}% chance of $${(trade.netUsd * (1 - offered)).toFixed(4)} against $${lossUsd.toFixed(4)} lost` };
  }

  /**
   * What happened to a trade.
   * @param made     it was made (or, watching without sending: the gap was still there a block later)
   * @param usd      what it earned (+) or cost (-); nothing when only watching
   * @param share    the share that was offered, if the place in the block was what decided it
   * @param weight   how much the result counts (less for one that was only watched)
   */
  learn(trade, { made, usd = 0, share, weight = 1, reactMs } = {}) {
    const x = this.#features(trade, { reactMs });
    const error = (made ? 1 : 0) - sigmoid(x.reduce((sum, value, i) => sum + value * this.weights[i], 0));
    for (let i = 0; i < x.length; i++) this.weights[i] += this.rate * weight * error * x[i];
    this.#count(this.routes, trade.key, made, weight);
    for (const { pool } of trade.cycle) this.#count(this.pools, pool.address, made, weight);
    if (share !== undefined) {
      // Only the share that was offered is counted. (Assuming that more would also have been
      // enough is wrong where blocks are filled in order of arrival: there it buys nothing.)
      this.arms[this.#nearest(share)][made ? 0 : 1] += weight;
    }
    if (usd !== 0) this.ledger.push([this.now(), usd]);
    this.results++;
    this.save();
  }

  /** In a few words, for the log. */
  summary() {
    const today = this.today();
    return `${this.results} results learned from, offering ${Math.round(this.share({ sure: true }) * 100)}% of the profit, last 24 h ${today < 0 ? "-" : "+"}$${Math.abs(today).toFixed(2)}`;
  }

  /** What weighs for and against a trade being made, strongest first: [[what, weight]]. */
  explain() {
    return FEATURES.map((name, i) => [name, +this.weights[i].toFixed(3)]).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
  }

  #nearest(share) {
    let nearest = 0;
    this.shares.forEach((s, i) => {
      if (Math.abs(s - share) < Math.abs(this.shares[nearest] - share)) nearest = i;
    });
    return nearest;
  }

  #count(map, key, made, weight) {
    const entry = map.get(key) ?? [0, 0];
    map.delete(key); // the newest last
    entry[0] += made ? weight : 0;
    entry[1] += weight;
    map.set(key, entry);
    if (map.size > MAX_ROUTES) map.delete(map.keys().next().value);
  }

  /** A draw from a Beta distribution: a rate that could be the true one, given the results so far. */
  #beta(a, b) {
    const x = this.#gamma(a);
    return x / (x + this.#gamma(b));
  }

  #gamma(shape) {
    // Marsaglia and Tsang, which needs a shape of 1 or more: a smaller one is drawn from
    // the shape above it and brought down.
    if (shape < 1) return this.#gamma(shape + 1) * (1 - this.random()) ** (1 / shape);
    const d = shape - 1 / 3;
    const c = 1 / Math.sqrt(9 * d);
    for (;;) {
      // Two uniform draws make a normal one.
      const normal = Math.sqrt(-2 * Math.log(1 - this.random())) * Math.cos(2 * Math.PI * this.random());
      const v = (1 + c * normal) ** 3;
      if (v > 0 && Math.log(1 - this.random()) < 0.5 * normal * normal + d - d * v + d * Math.log(v)) return d * v;
    }
  }

  save() {
    if (!this.file) return;
    const state = {
      version: 1,
      features: FEATURES,
      weights: this.weights,
      shares: this.shares,
      arms: this.arms,
      routes: [...this.routes],
      pools: [...this.pools],
      ledger: this.ledger,
      results: this.results,
    };
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(this.file + ".tmp", JSON.stringify(state));
      renameSync(this.file + ".tmp", this.file); // never a half-written file
    } catch {
      // A disk that cannot be written must not stop the bot: it goes on with what it has in memory.
    }
  }

  #load() {
    if (!this.file) return;
    let state;
    try {
      state = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      return; // no file yet, or not one of ours: start from nothing
    }
    if (state?.version !== 1 || !Array.isArray(state.weights)) return;
    // What was learned about each thing is kept by name, so a later version can look at more.
    state.features?.forEach((name, i) => {
      const at = FEATURES.indexOf(name);
      if (at >= 0 && Number.isFinite(state.weights[i])) this.weights[at] = state.weights[i];
    });
    if (JSON.stringify(state.shares) === JSON.stringify(this.shares) && state.arms?.length === this.arms.length) this.arms = state.arms;
    this.routes = new Map(state.routes ?? []);
    this.pools = new Map(state.pools ?? []);
    this.ledger = (state.ledger ?? []).filter((entry) => Array.isArray(entry) && entry.length === 2);
    this.results = state.results ?? 0;
  }
}
