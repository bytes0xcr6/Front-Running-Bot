// The bot's brain, without any networking of its own: feed it a block's logs
// and it answers with the trades it rehearsed successfully on the node.
import { Book, usable } from "./book.mjs";
import { Engine } from "./engine.mjs";
import { describePools } from "./loader.mjs";
import { rehearse } from "./executor.mjs";

const STRIKES_TO_BAN = 3;
const BAN_MS = 10 * 60_000;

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
    if (this.book.unknown.size > 0) {
      const addresses = [...this.book.unknown];
      const described = await describePools(this.rpc, addresses, this.multicall);
      for (const address of addresses) {
        const pool = this.book.add(address, described.get(address));
        if (pool && usable(pool)) changed.add(pool);
      }
    }
    this.#unbench();
    const candidates = this.engine.evaluate(changed);
    this.stats.candidates += candidates.length;
    const confirmed = await Promise.all(candidates.slice(0, this.maxRehearsals).map((c) => this.confirm(c)));
    return confirmed.filter(Boolean);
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
    }
  }
}
