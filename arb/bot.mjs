// The bot's brain, without any networking of its own: feed it a block's logs
// and it answers with the trades it rehearsed successfully on the node.
import { Book, usable } from "./book.mjs";
import { Engine } from "./engine.mjs";
import { describePools, loadTicks } from "./loader.mjs";
import { rehearse } from "./executor.mjs";

const STRIKES_TO_BAN = 3;
const BAN_MS = 10 * 60_000;
const TICKS_PER_BLOCK = 8; // V3 pools whose ticks are loaded in one go
const TICKS_PAUSE_MS = 3000; // before asking again for the same pool

export class Bot {
  /**
   * @param rpc     async (method, params) => result, a JSON-RPC caller
   * @param chain   chain settings (see chains.mjs)
   * @param account { executor, from, pretend }: the contract, the key that calls
   *                it, and whether to pretend the contract is deployed (dry run)
   */
  constructor(rpc, chain, account, { minNetUsd = 0.01, maxRehearsals = 4, multicall } = {}) {
    this.rpc = rpc;
    this.chain = chain;
    this.account = account;
    this.minNetUsd = minNetUsd;
    this.maxRehearsals = maxRehearsals;
    this.multicall = multicall;
    this.book = new Book();
    this.engine = new Engine(this.book, chain, { minNetUsd });
    this.benched = []; // pools set aside because their trades keep failing, oldest first
    this.stats = { blocks: 0, logs: 0, candidates: 0, rehearsed: 0, confirmed: 0, failed: 0 };
  }

  /** Applies a block's logs. Returns the confirmed trades, best first. */
  async onLogs(logs) {
    this.stats.blocks++;
    this.stats.logs += logs.length;
    const changed = new Set();
    for (const log of logs) {
      const pool = this.book.apply(log);
      if (pool) changed.add(pool);
    }
    for (const pool of await this.learn([...this.book.unknown])) changed.add(pool);
    this.#unbench();
    let candidates = this.engine.evaluate(changed);
    if (await this.#loadTicks()) candidates = this.engine.evaluate(changed);
    this.stats.candidates += candidates.length;
    const confirmed = await Promise.all(candidates.slice(0, this.maxRehearsals).map((c) => this.confirm(c)));
    return confirmed.filter(Boolean);
  }

  /**
   * Loads the ticks of the V3 pools that a promising trade could not get
   * through (a few at a time: it costs two requests). Returns true if any was
   * loaded, so the trades can be worked out again with them.
   */
  async #loadTicks() {
    const now = Date.now();
    const pools = [];
    for (const pool of this.engine.thirsty) {
      pool.wantsTicks = false;
      const word = Math.floor(Math.floor(pool.tick / pool.spacing) / 256);
      if (pool.noTicks || now - (pool.ticksAskedAt ?? 0) < TICKS_PAUSE_MS) continue;
      if (pool.ticks && pool.ticks.word === word) continue; // the price is still inside what we loaded: the trade was simply too big
      if (pools.length < TICKS_PER_BLOCK) pools.push(pool);
    }
    this.engine.thirsty.clear();
    if (pools.length === 0) return false;
    for (const pool of pools) pool.ticksAskedAt = now;
    try {
      await loadTicks(this.rpc, pools, this.multicall);
      this.stats.ticksLoaded = (this.stats.ticksLoaded ?? 0) + pools.length;
      return true;
    } catch {
      return false; // the node refused: trade those pools inside their current interval for now
    }
  }

  /**
   * Reads from the chain what these addresses are and adds them to the book.
   * Returns the ones that turned out to be pools ready to trade.
   */
  async learn(addresses) {
    if (addresses.length === 0) return [];
    const described = await describePools(this.rpc, addresses, this.multicall);
    const ready = [];
    for (const address of addresses) {
      this.onPool?.(address, described.get(address));
      const pool = this.book.add(address, described.get(address));
      if (pool && usable(pool)) ready.push(pool);
    }
    return ready;
  }

  /**
   * Rehearses a candidate on the node. Returns it with the exact profit and
   * gas, or null if the node says it would fail or would not pay for its gas.
   */
  async confirm(candidate) {
    this.stats.rehearsed++;
    const result = await rehearse(this.rpc, this.account, candidate.cycle, candidate.amountIn);
    if (result.error) {
      this.stats.failed++;
      this.#strike(candidate);
      this.onReject?.(candidate, result.error);
      return null;
    }
    for (const { pool } of candidate.cycle) pool.strikes = 0;
    const profitUsd = this.engine.usd(candidate.base, result.profit);
    const gasUsd = result.gas
      ? (Number(result.gas * this.engine.gasPrice) * this.engine.nativeUsd) / 1e18
      : candidate.gasUsd;
    const netUsd = profitUsd - gasUsd;
    if (netUsd < this.minNetUsd) {
      this.onReject?.(candidate, `pays $${profitUsd.toFixed(4)}, gas costs $${gasUsd.toFixed(4)}`);
      return null;
    }
    this.stats.confirmed++;
    return { ...candidate, predicted: candidate.profit, profit: result.profit, gas: result.gas, profitUsd, gasUsd, netUsd };
  }

  /** A failed rehearsal counts against every pool in the cycle; three in a row bench a pool for a while. */
  #strike(candidate) {
    for (const { pool } of candidate.cycle) {
      if (++pool.strikes >= STRIKES_TO_BAN) {
        pool.banned = true;
        this.benched.push({ pool, until: Date.now() + BAN_MS });
      }
    }
  }

  #unbench() {
    const now = Date.now();
    while (this.benched.length && this.benched[0].until <= now) {
      const { pool } = this.benched.shift();
      pool.banned = false;
      pool.strikes = 0;
      if (!pool.v3) pool.fee = null; // its fee may have changed: learn it again from its next swap
    }
  }
}
