// The bot's brain, without any networking of its own: feed it a block's logs
// and it answers with the trades it rehearsed successfully on the node.
import { Book, usable } from "./book.mjs";
import { Engine } from "./engine.mjs";
import { decode, TOPIC } from "./events.mjs";
import { describePools, loadTicks, MAX_WIDEN, REACH_TICKS, readFees } from "./loader.mjs";
import { rehearse } from "./executor.mjs";

const STRIKES_TO_BAN = 3;
const BAN_MS = 10 * 60_000;
const HOOK_BAN_MS = 6 * 3600_000; // a V4 pool whose hook would not let a trade through

/**
 * How long a pool that keeps failing its rehearsals is set aside: ten minutes
 * the first time, an hour the second, six hours from then on. A token that
 * only lets its own addresses move it does not change its mind, and asking
 * the node again every ten minutes is wasted work. A rehearsal that passes
 * starts the count again.
 */
export function benchTime(pool) {
  if (pool.hooked) return HOOK_BAN_MS;
  return Math.min(BAN_MS * 6 ** (pool.benches ?? 0), HOOK_BAN_MS);
}
const TICKS_PER_BLOCK = 8; // V3 pools whose ticks are loaded in one go
const TICKS_PAUSE_MS = 3000; // before asking again for the same pool
const FEE_CHECK_MS = 60_000; // how often to read again the fee of a V3 pool whose fee has never moved

/**
 * The liquidity a V3 pool is left with when its price goes from one tick to another, by the
 * ticks we know of it. Null when the way leaves what we know.
 */
function liquidityAlong(pool, fromTick, liquidity, toTick) {
  const { ticks, spacing } = pool;
  if (Math.min(fromTick, toTick) < ticks.first * spacing || Math.max(fromTick, toTick) > ticks.last * spacing) return null;
  for (const tick of ticks.list) {
    if (fromTick < tick && tick <= toTick) liquidity += ticks.at.get(tick).net;
    else if (toTick < tick && tick <= fromTick) liquidity -= ticks.at.get(tick).net;
  }
  return liquidity;
}

/**
 * One chain, followed: keeps the Book current from each block's events, asks the Engine for
 * trades and has the node rehearse them. It sends nothing itself: run.mjs does, with send.mjs.
 */
export class Bot {
  /**
   * @param rpc     async (method, params) => result, a JSON-RPC caller
   * @param chain   chain settings (see chains.mjs)
   * @param account { executor, from, pretend }: the contract, the key that calls
   *                it, and whether to pretend the contract is deployed (dry run)
   * @param options alsoOnNewest: a trade must also still work on the node's
   *                newest block (for live mode: do not send what is already gone)
   *
   * `onQuick(candidate)`, when set, is called as soon as a trade is found whose
   * pools have all been through an exact rehearsal before, without waiting for
   * this one's: the contract's `attempt` checks the pools again when it runs, so
   * such a trade can be sent at once.
   */
  constructor(rpc, chain, account, { minNetUsd = 0.01, maxRehearsals = 4, multicall, alsoOnNewest = false } = {}) {
    this.rpc = rpc;
    this.chain = chain;
    this.account = account;
    this.minNetUsd = minNetUsd;
    this.maxRehearsals = maxRehearsals;
    this.multicall = multicall;
    this.alsoOnNewest = alsoOnNewest;
    this.book = new Book({ v4: chain.v4?.manager, infinity: chain.infinity?.manager });
    // What the loader needs to describe the chain's Uniswap V4 and PancakeSwap Infinity pools (see loader.mjs).
    const keys = { get: (id) => this.book.pools.get(id)?.key };
    this.v4 = chain.v4 && { ...chain.v4, native: chain.native, keys };
    this.infinity = chain.infinity && { ...chain.infinity, native: chain.native, keys };
    this.engine = new Engine(this.book, chain, { minNetUsd });
    this.benched = []; // pools set aside because their trades keep failing, oldest first
    this.block = 0; // the newest block whose events we have seen
    this.blockTags = true; // false once the node has shown it cannot rehearse on a given block
    this.stats = { blocks: 0, logs: 0, candidates: 0, rehearsed: 0, confirmed: 0, failed: 0, gone: 0 };
  }

  /** Applies a block's logs. Returns the confirmed trades, best first. */
  async onLogs(logs) {
    this.stats.blocks++;
    this.stats.logs += logs.length;
    const changed = new Set();
    for (const log of logs) {
      const pool = this.book.apply(log);
      if (pool) changed.add(pool);
      this.block = Math.max(this.block, Number(log.blockNumber));
    }
    for (const pool of await this.learn([...this.book.unknown])) changed.add(pool);
    this.#unbench();
    let candidates = this.engine.evaluate(changed);
    // Each load can show that the trade goes further still: a few rounds, then trade what is known.
    for (let round = 0; round < 3 && (await this.#loadTicks()); round++) candidates = this.engine.evaluate(changed);
    this.#followFees(changed);
    // Rehearse right away, and meanwhile make sure of the fees the trades were worked out
    // with. Almost always they are right; when one is not, work out the trades again.
    if (this.onQuick) {
      for (const candidate of candidates.slice(0, this.maxRehearsals)) {
        if (!candidate.cycle.every(({ pool }) => pool.proven)) continue;
        candidate.quick = true;
        this.stats.quick = (this.stats.quick ?? 0) + 1;
        this.onQuick(candidate);
      }
    }
    const rehearseAll = () => Promise.all(candidates.slice(0, this.maxRehearsals).map((c) => this.#rehearse(c)));
    let [results, feesChanged] = await Promise.all([rehearseAll(), this.#makeSureOfFees(candidates)]);
    if (feesChanged) {
      candidates = this.engine.evaluate(changed);
      results = await rehearseAll();
    }
    this.stats.candidates += candidates.length;
    return results.map(([candidate, result]) => this.#judge(candidate, result)).filter(Boolean);
  }

  /**
   * The trades there would be if these events came next: what a transaction that has
   * been announced, but is not in a block yet, will leave behind it. Returns them best
   * first, as the engine finds them, with nothing rehearsed: no node holds that market.
   *
   * The pools are put back exactly as the chain has them before this waits for anything
   * or returns, so the bot never works a real block out from an announcement. Events of
   * pools the bot does not know are left out (learn them first).
   *
   * @param logs  events as a node gives them ({ address, topics, data }); their order is kept
   * @param bases only cycles that start with one of these tokens (default: all the chain's)
   */
  async whatIf(logs, { bases, rounds = 3 } = {}) {
    const { book, engine } = this;
    const block = "0x" + (this.block + 1).toString(16);
    for (let round = 0; ; round++) {
      // ---- From here to the end of the round's `finally` nothing waits. ----
      const was = new Map(); // pool -> a copy of it as the chain has it
      const changed = new Set();
      const [realBases, realThirsty] = [engine.bases, engine.thirsty];
      if (bases) engine.bases = bases;
      engine.thirsty = new Set();
      let found;
      const wants = [];
      try {
        let index = 1_000_000; // well past any real event of the block
        let lastSync = null;
        for (const raw of logs) {
          const event = raw?.topics?.[0] && (raw.data?.length ?? 0) > 2 ? decode(raw) : null;
          const address = raw?.address?.toLowerCase();
          const pool = event && book.pools.get(event.id ?? address);
          if (!pool || pool.early || pool.ignored || (event.kind !== "sync" && event.kind !== "v2swap" && event.kind !== "v3swap")) {
            lastSync = null;
            continue;
          }
          if (!was.has(pool)) was.set(pool, { ...pool });
          const apply = (log) => book.apply({ ...log, address, blockNumber: block, logIndex: index++ }) && changed.add(pool);
          if (event.kind === "v2swap" && lastSync !== pool && !pool.v3) {
            // A swap announced without the pair's Sync: the reserves it leaves are those it found, plus what went in, less what came out.
            const word = (n) => n.toString(16).padStart(64, "0");
            apply({ topics: [TOPIC.v2Sync], data: "0x" + word(pool.reserve0 + event.in0 - event.out0) + word(pool.reserve1 + event.in1 - event.out1) });
          }
          const from = event.kind === "v3swap" && pool.ticks ? { tick: pool.tick, liquidity: pool.liquidity } : null;
          apply(raw);
          // The liquidity the swap is said to end in must be what our ticks give on the way there. If
          // it is not, somebody added or took liquidity that we have not seen (in front of the announced
          // transaction, for one): beyond the interval the price ends in, nothing is known of that pool.
          if (from && pool.tick === event.tick && liquidityAlong(pool, from.tick, from.liquidity, event.tick) !== event.liquidity) pool.ticks = undefined;
          lastSync = event.kind === "sync" ? pool : null;
        }
        if (changed.size === 0) return [];
        found = engine.evaluate(changed);
        // Pools a trade could not get through for lack of their ticks, and where their price would be.
        for (const pool of engine.thirsty) wants.push({ pool, tick: pool.tick, wider: pool.wantsWider });
      } finally {
        for (const [pool, copy] of was) Object.assign(pool, copy);
        for (const { pool } of wants) if (!was.has(pool)) pool.wantsTicks = pool.wantsWider = false;
        engine.bases = realBases;
        engine.thirsty = realThirsty;
      }
      // ---- The pools are the chain's again. ----
      if (round >= rounds) return found;
      const toLoad = [];
      for (const { pool, tick, wider } of wants) {
        if (pool.noTicks) continue;
        // Far enough to hold both where the price is and where the announced swap would leave it.
        const needed = Math.ceil(Math.abs(tick - pool.tick) / REACH_TICKS) + 1;
        const widen = Math.min(MAX_WIDEN, Math.max(needed, (pool.widen ?? 1) * (wider ? 2 : 1)));
        if (pool.ticks && widen <= (pool.widen ?? 1)) continue; // it is already read that far
        pool.widen = widen;
        toLoad.push(pool);
      }
      if (toLoad.length === 0) return found;
      try {
        await loadTicks(this.rpc, toLoad, this.multicall);
        this.stats.ticksLoaded = (this.stats.ticksLoaded ?? 0) + toLoad.length;
      } catch {
        return found; // the node refused: what is known will have to do
      }
    }
  }

  /**
   * Some V3 style pools change their fee as the market moves (Aerodrome
   * Slipstream does, from one block to the next). Before rehearsing, reads
   * again the fee of the pools known to do so, and now and then of the others,
   * which is how the first kind is found. Returns true if any fee had changed.
   */
  async #makeSureOfFees(candidates) {
    const now = Date.now();
    const pools = new Set();
    for (const { cycle } of candidates.slice(0, this.maxRehearsals)) {
      for (const { pool } of cycle) {
        if (pool.v3 && !pool.algebra && (pool.feeMoves || now - (pool.feeReadAt ?? 0) > FEE_CHECK_MS)) pools.add(pool);
      }
    }
    return pools.size > 0 && (await this.readFees([...pools], this.block)) > 0;
  }

  /** Without waiting: when pools whose fee moves have traded, reads their new fee for the blocks to come. */
  #followFees(changed) {
    if (this.followingFees) return; // one request at a time
    const pools = [...changed].filter((pool) => pool.v3 && pool.feeMoves);
    if (pools.length === 0) return;
    this.followingFees = this.readFees(pools, this.block).finally(() => (this.followingFees = null));
  }

  /**
   * Reads again the fee of these pools (all the V3 style pools if none are
   * given) and returns how many had changed. Never fails: a node that does
   * not answer leaves the fees as they were.
   */
  async readFees(pools = [...this.book.pools.values()].filter((pool) => pool.v3), atLeastBlock = 0) {
    try {
      const changes = await readFees(this.rpc, pools, this.multicall, atLeastBlock);
      for (const [pool, fee, feeBack] of changes) {
        this.book.setFee(pool, fee, feeBack);
        if (!pool.v4) pool.feeMoves = true; // a V4 pool reports its fee with every swap
      }
      this.stats.feeChanges = (this.stats.feeChanges ?? 0) + changes.length;
      return changes.length;
    } catch {
      return 0;
    }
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
      if (pool.noTicks) continue;
      if (pool.wantsWider) {
        // A paying trade stopped at the edge of the window: read twice as far, at once.
        pool.wantsWider = false;
        if ((pool.widen ?? 1) >= MAX_WIDEN) continue;
        pool.widen = (pool.widen ?? 1) * 2;
      } else {
        if (now - (pool.ticksAskedAt ?? 0) < TICKS_PAUSE_MS) continue;
        // If the price is still near where we loaded, the trade was simply too big: nothing new to read.
        const moved = pool.ticks ? Math.abs(Math.floor(pool.tick / pool.spacing) - pool.ticks.centre) : Infinity;
        if (moved <= pool.ticks?.reach / 2) continue;
      }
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
    const described = await describePools(this.rpc, addresses, this.multicall, this.v4, this.infinity);
    const ready = [];
    for (const address of addresses) {
      this.onPool?.(address, described.get(address));
      const pool = this.book.add(address, described.get(address));
      if (pool && usable(pool)) ready.push(pool);
    }
    return ready;
  }

  /**
   * Rehearses a candidate on the node: [candidate, { profit, gas } or { error }].
   *
   * It is rehearsed on the block the bot has seen, not on the node's newest:
   * a node is often a block behind or ahead of the events, and the answer
   * would then be about another market. Some nodes cannot do that: with
   * those, the newest block has to do.
   */
  async #rehearse(candidate) {
    this.stats.rehearsed++;
    const run = (block) => rehearse(this.rpc, this.account, candidate.cycle, candidate.amountIn, { block });
    if (!this.blockTags || this.block === 0) return [candidate, { ...(await run("latest")), block: "latest" }];
    // When the trade is going to be sent, it must also be there on the node's newest
    // block: asked at the same time, so that it costs no extra wait.
    const [result, now] = await Promise.all([run(this.block), this.alsoOnNewest ? run("latest") : null]);
    if (!result.error || result.reverted) {
      this.refusals = 0;
      if (!result.error && now?.error) return [candidate, { ...now, block: "latest", gone: true }];
      return [candidate, { ...(now && !now.error ? now : result), block: this.block }];
    }
    if (++this.refusals >= 3) this.blockTags = false;
    return [candidate, { ...(await run("latest")), block: "latest" }];
  }

  /**
   * Returns a rehearsed candidate with its exact profit and gas, or null if
   * the node said it would fail or it would not pay for its gas.
   */
  #judge(candidate, result) {
    if (result.gone) {
      // The bot had it right, and somebody else took it in the meantime: nothing against the pools.
      this.stats.gone++;
      this.onReject?.(candidate, "gone by the node's newest block: " + result.error, result);
      return null;
    }
    if (result.error) {
      this.stats.failed++;
      this.#strike(candidate, result);
      this.onReject?.(candidate, result.error, result);
      return null;
    }
    // The node got to the very figure the bot had worked out: these pools hold no surprises
    // (a token that taxes transfers, a fee the bot has wrong).
    const exact = result.profit === candidate.profit;
    for (const { pool } of candidate.cycle) {
      pool.strikes = 0;
      pool.benches = 0;
      // A hook can change its mind, and an Algebra pool sets its fee again at every swap: always rehearse through those.
      if (exact && !pool.hooked && !pool.algebra) pool.proven = true;
    }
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
  #strike(candidate, result = {}) {
    // The PoolManager says a hook stopped the trade (many only let their own router through):
    // that pool is set aside at once and for long, and nothing is held against the others.
    const refused = /^(HookRefused|InvalidHookResponse)$/.test(result.error ?? "");
    const hooked = candidate.cycle.filter(({ pool }) => pool.hooked);
    if (refused && hooked.length > 0) {
      for (const { pool } of hooked) this.#bench(pool, HOOK_BAN_MS);
      return;
    }
    for (const { pool } of candidate.cycle) {
      pool.proven = false;
      // A pool that keeps failing is set aside, for longer each time.
      if (++pool.strikes >= STRIKES_TO_BAN) this.#bench(pool, benchTime(pool));
    }
  }

  #bench(pool, ms) {
    if (pool.banned) return;
    pool.banned = true;
    pool.proven = false;
    pool.benches = (pool.benches ?? 0) + 1;
    this.benched.push({ pool, until: Date.now() + ms });
    this.benched.sort((a, b) => a.until - b.until);
  }

  /** A trade through these pools failed on the chain itself: they are no longer taken on trust. */
  distrust(cycle) {
    for (const { pool } of cycle) pool.proven = false;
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
