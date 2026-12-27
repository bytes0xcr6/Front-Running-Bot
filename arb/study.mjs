// Follows every price gap in a recorded market from the transaction that opened
// it to the one that closed it. No network: it replays a recording
// (capture.mjs) one transaction at a time.
//
// It answers, with the chain's own history, the questions that decide whether
// arbitrage can pay from where you stand: how long does a gap live, and who
// closes it.
import { Book, usable } from "./book.mjs";
import { bestTrade } from "./cycles.mjs";
import { Engine } from "./engine.mjs";
import { decode } from "./events.mjs";

const hex = (n) => "0x" + n.toString(16);

/** How fast a gap was closed, in the words the report uses. */
export function pace(o) {
  const blocks = o.closedBlock - o.openedBlock;
  if (blocks === 0) return o.closedIndex === o.openedIndex + 1 ? "same block, very next transaction" : "same block, later";
  if (blocks === 1) return "next block";
  return blocks <= 5 ? "2 to 5 blocks later" : "more than 5 blocks later";
}

/**
 * @param capture   a recording, as loadCapture returns it
 * @param chain     the chain's settings (chains.mjs)
 * @param positions Map "block:logIndex" -> [transaction index, transaction hash]: where each
 *                  recorded event sits in its block (the recording does not keep it)
 * @param fees      Map block -> [[address, fee]]: what the pools whose fee moves charged at the
 *                  end of each block (capture.mjs, feeHistory). Without it every pool is taken
 *                  to charge what it did when the recording first met it.
 * @returns { gaps, transactions, counts, engine }: every gap with who opened and closed it,
 *          how (`how`) and how fast (`pace`); and what the closing arbitrages made
 */
export function census(capture, chain, positions, { minNetUsd = 0.005, fees = null } = {}) {
  const book = new Book({ v4: chain.v4?.manager, infinity: chain.infinity?.manager });
  const engine = new Engine(book, chain, { minNetUsd });
  engine.gasPrice = BigInt(capture.gasPrice);

  const open = new Map(); // cycle key -> gap
  const byPool = new Map(); // pool -> Set of open gaps through it
  const closed = [];
  const txs = new Map(); // hash -> what the transaction did, for those that closed something

  /** Net profit in dollars of the best trade through a cycle right now, or null if there is none. */
  const worth = (cycle, base) => {
    if (cycle.some(({ pool }) => !usable(pool))) return null;
    const trade = bestTrade(cycle);
    if (!trade) return null;
    const profitUsd = engine.usd(base, trade.profit);
    const gasUsd = engine.gasUsd(cycle);
    return profitUsd === null || gasUsd === null ? null : profitUsd - gasUsd;
  };

  /** What a transaction's swaps add up to for whoever made them: token -> amount gained (negative: paid). */
  const flows = (swaps) => {
    const net = new Map();
    const gross = new Map();
    const add = (token, amount) => {
      net.set(token, (net.get(token) ?? 0n) + amount);
      gross.set(token, (gross.get(token) ?? 0n) + (amount < 0n ? -amount : amount));
    };
    for (const { pool, event } of swaps) {
      if (event.kind === "v2swap") {
        add(pool.token0, event.out0 - event.in0);
        add(pool.token1, event.out1 - event.in1);
      } else {
        add(pool.token0, -event.amount0);
        add(pool.token1, -event.amount1);
      }
    }
    return { net, gross };
  };

  /** A transaction is a round trip if it went through two pools or more and ended owing nothing. */
  const roundTrip = (swaps) => {
    if (new Set(swaps.map((s) => s.pool)).size < 2) return null;
    const { net, gross } = flows(swaps);
    let profitUsd = 0;
    let priced = true;
    let gained = false;
    for (const [token, amount] of net) {
      const tolerance = gross.get(token) / 50n; // tokens that tax transfers leave small holes
      if (amount < -tolerance) return null;
      if (amount > 0n) {
        gained = true;
        const usd = chain.bases[token] ? engine.usd(token, amount) : null;
        if (usd === null) priced = false;
        else profitUsd += usd;
      }
    }
    return gained ? { profitUsd: priced ? profitUsd : null } : null;
  };

  const summary = (o) => ({
    pools: o.cycle.map(({ pool }) => pool.address),
    kinds: o.cycle.map(({ pool }) => (pool.v3 ? "v3" : "v2")).join("+"),
    base: chain.bases[o.base].symbol,
    baseToken: o.base,
    ways: o.cycle.map(({ zeroForOne }) => zeroForOne), // which way through each pool
    amountIn: String(o.amountIn ?? 0n), // the size the bot works out, in the base token
    netUsd: +o.netUsd.toFixed(4),
    peakUsd: +o.peakUsd.toFixed(4),
    openedBlock: o.openedBlock,
    openedIndex: o.openedIndex,
    openedBy: o.openedBy,
  });

  // A fee that moves is known at the end of each block, not in the middle of one. It rises when
  // the price has just been pushed, which is when a gap opens: inside a block, a pool is taken
  // to charge the higher of what it charged before the block and after it.
  const feeNow = new Map((fees?.get(capture.blocks[0]?.[0] - 1) ?? []).map(([address, fee]) => [address, fee]));
  const charge = (address, fee) => {
    const pool = book.pools.get(address);
    if (pool?.token0 && fee !== undefined && pool.fee !== fee) book.setFee(pool, fee);
  };

  let txCount = 0;
  let swapCount = 0;
  for (const [number, logs] of capture.blocks) {
    const after = new Map(fees?.get(number) ?? []);
    const during = (address) => {
      const [was, will] = [feeNow.get(address), after.get(address)];
      return was === undefined || (will !== undefined && will > was) ? will : was;
    };
    for (const address of after.keys()) charge(address, during(address));
    // Group the block's events by transaction, in the order they happened.
    const groups = new Map();
    for (const log of [...logs].sort((a, b) => a[3] - b[3])) {
      const [index, hash] = positions.get(`${number}:${log[3]}`) ?? [-1, null];
      const group = groups.get(index) ?? { index, hash, logs: [] };
      group.logs.push(log);
      groups.set(index, group);
    }
    for (const tx of [...groups.values()].sort((a, b) => a.index - b.index)) {
      txCount++;
      const changed = new Set();
      const swaps = [];
      for (const [address, topics, data, logIndex] of tx.logs) {
        const raw = { address, topics, data, logIndex, blockNumber: hex(number) };
        const pool = book.apply(raw);
        if (pool) changed.add(pool);
        const event = decode(raw);
        const known = book.pools.get(event?.id ?? address); // a V4 pool is known by its id, not by who emitted the event
        if (event && (event.kind === "v2swap" || event.kind === "v3swap") && known?.token0) swaps.push({ pool: known, event });
      }
      for (const address of [...book.unknown]) {
        const pool = book.add(address, structuredClone(capture.pools[address] ?? null));
        // What a pool with a hook does to a trade is only known by rehearsing it, and a replay
        // cannot: such pools are left out, or the gaps nobody can take would be counted as open.
        if (pool?.hooked) pool.banned = true;
        charge(address, during(address));
        if (pool && usable(pool)) changed.add(pool);
      }
      swapCount += swaps.length;
      if (changed.size === 0) continue;
      engine.updatePrices();

      // Which open gaps did this transaction close?
      const touched = new Set();
      for (const pool of changed) for (const gap of byPool.get(pool) ?? []) touched.add(gap);
      const swapped = new Set(swaps.map((s) => s.pool));
      for (const gap of touched) {
        const net = worth(gap.cycle, gap.base);
        if (net !== null && net >= minNetUsd) {
          gap.peakUsd = Math.max(gap.peakUsd, net);
          continue;
        }
        open.delete(gap.key);
        for (const { pool } of gap.cycle) byPool.get(pool).delete(gap);
        const through = gap.cycle.filter(({ pool }) => swapped.has(pool)).length;
        const trip = roundTrip(swaps);
        const how = trip && through >= 2 ? "arbitrage on the same pools" : trip ? "arbitrage by another route" : swaps.length ? "ordinary trade" : "liquidity change";
        if (trip && tx.hash) txs.set(tx.hash, { profitUsd: trip.profitUsd, block: number, index: tx.index, swaps: swaps.length });
        const done = { ...summary(gap), closedBlock: number, closedIndex: tx.index, closedBy: tx.hash, how };
        done.pace = pace(done);
        closed.push(done);
      }

      // Which did it open?
      for (const candidate of engine.evaluate(changed)) {
        if (open.has(candidate.key)) continue;
        if (candidate.cycle.some(({ pool }) => byPool.get(pool)?.size)) continue; // another view of a gap already counted
        const gap = {
          key: candidate.key,
          cycle: candidate.cycle,
          base: candidate.base,
          amountIn: candidate.amountIn,
          netUsd: candidate.netUsd,
          peakUsd: candidate.netUsd,
          openedBlock: number,
          openedIndex: tx.index,
          openedBy: tx.hash,
        };
        open.set(candidate.key, gap);
        for (const { pool } of candidate.cycle) {
          if (!byPool.has(pool)) byPool.set(pool, new Set());
          byPool.get(pool).add(gap);
        }
      }
    }
    // The block is over: from here on each pool charges what it charged at its end.
    for (const [address, fee] of after) {
      feeNow.set(address, fee);
      charge(address, fee);
    }
  }
  const stillOpen = [...open.values()].map((o) => ({ ...summary(o), pace: "still open at the end", how: "nobody" }));
  return { gaps: [...closed, ...stillOpen], transactions: txs, counts: { transactions: txCount, swaps: swapCount, pools: book.pools.size }, engine };
}

const sum = (list, f) => list.reduce((total, x) => total + f(x), 0);
const median = (list) => (list.length ? [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)] : null);
const table = (rows, key) => {
  const groups = new Map();
  for (const row of rows) groups.set(row[key], [...(groups.get(row[key]) ?? []), row]);
  return [...groups.entries()]
    .map(([name, list]) => ({ name, count: list.length, usd: +sum(list, (o) => o.netUsd).toFixed(4), medianUsd: median(list.map((o) => o.netUsd)) }))
    .sort((a, b) => b.usd - a.usd);
};

/**
 * The census as tables: gaps by how long they lived and by what closed them, and the
 * figure that matters to a bot that waits for a block before it acts: how much of what
 * arbitrageurs took was still there when the block that opened it had been published.
 */
function lingering(gaps, top = 10) {
  const routes = new Map();
  for (const o of gaps) {
    if (o.closedBlock !== undefined && o.closedBlock <= o.openedBlock) continue;
    const key = o.pools.join(" > ");
    const route = routes.get(key) ?? { pools: o.pools, kinds: o.kinds, count: 0, usd: 0, tookIt: 0 };
    route.count++;
    route.usd += o.netUsd;
    if (o.how.startsWith("arbitrage")) route.tookIt++;
    routes.set(key, route);
  }
  return [...routes.values()]
    .sort((a, b) => b.usd - a.usd)
    .slice(0, top)
    .map((route) => ({ ...route, usd: +route.usd.toFixed(4) }));
}

/** The census in figures: how many gaps and how much, by how fast they closed, by who closed them, and which routes outlived their block. */
export function summarise(gaps, minutes) {
  const taken = gaps.filter((o) => o.how.startsWith("arbitrage"));
  const waited = taken.filter((o) => o.closedBlock > o.openedBlock);
  const takenUsd = sum(taken, (o) => o.netUsd);
  const waitedUsd = sum(waited, (o) => o.netUsd);
  return {
    gaps: gaps.length,
    usd: +sum(gaps, (o) => o.netUsd).toFixed(4),
    byPace: table(gaps, "pace"),
    byCloser: table(gaps, "how"),
    taken: table(taken, "pace"),
    takenByKind: table(taken, "kinds"),
    // Routes whose gaps outlived the block that opened them, whoever closed them (or nobody):
    // where a bot that waits for a block is least outrun.
    lingering: lingering(gaps),
    reach: {
      takenUsd: +takenUsd.toFixed(4),
      // Closed by a later block than the one that opened them: a bot that reads blocks had a chance.
      afterTheBlockUsd: +waitedUsd.toFixed(4),
      afterTheBlockCount: waited.length,
      afterTheBlockShare: takenUsd > 0 ? +(waitedUsd / takenUsd).toFixed(4) : null,
      afterTheBlockUsdPerDay: minutes > 0 ? +((waitedUsd / minutes) * 1440).toFixed(2) : null,
      takenUsdPerDay: minutes > 0 ? +((takenUsd / minutes) * 1440).toFixed(2) : null,
    },
  };
}
