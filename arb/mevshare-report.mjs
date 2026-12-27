// What MEV-Share would have offered this bot, worked out after the fact from
// three things: the hints heard on the stream, the transactions of the blocks
// recorded meanwhile, and the census of price gaps in that recording
// (study.mjs). No network of its own and nothing sent.
import { hintId } from "./mevshare.mjs";

const sum = (list, f) => list.reduce((total, x) => total + f(x), 0);
const median = (list) => (list.length ? [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)] : null);
const tally = (list) => ({ count: list.length, usd: +sum(list, (o) => o.netUsd).toFixed(4) });

/**
 * What became of a gap, in the terms that matter to somebody who wants to trade right behind
 * its opener. It goes by where the closing transaction sits, not by what the census makes of
 * it: a searcher that routes part of its trade through an exchange the bot does not follow
 * looks like an ordinary trade here, and the very next transaction is the searcher's place.
 */
export function fate(gap) {
  if (gap.closedBlock === undefined) return "nobody closed it while we watched";
  if (gap.closedBlock === gap.openedBlock) return gap.closedIndex === gap.openedIndex + 1 ? "closed right behind it" : "closed later in the same block";
  return "closed in a later block";
}

/** What the hint told a searcher about the gap its transaction was going to open. */
export function sight(hint, gap) {
  const named = hint.swaps.filter((swap) => gap.pools.includes(swap.pool));
  if (named.length === 0) return hint.swaps.length ? "a swap, in another pool" : "nothing about a swap";
  return named.some((swap) => swap.amounts) || hint.calldata ? "the pool and the amounts" : "the pool, no amounts";
}

/**
 * @param hints        what the listener wrote: [{ id, at, swaps, txs, calldata, ... }]
 * @param blocks       number -> { timestamp, baseFee, txs: [hash] } for the recorded blocks
 * @param gaps         the census of the same recording (study.mjs)
 * @param transactions hash -> what the closing arbitrages made (study.mjs)
 * @param receipt      async hash -> { to, from, gasUsed, gasPrice, block } (optional: what the winners paid,
 *                     and whether they had also traded right before the transaction)
 * @param nativeUsd    the coin's price, to turn fees into dollars
 */
export async function backrunReport({ hints, blocks, gaps, transactions = new Map(), receipt, nativeUsd = 0 }) {
  const byId = new Map(hints.map((hint) => [hint.id, hint]));

  // Which hints were about a transaction that landed in a recorded block.
  const landed = new Map(); // transaction hash -> { hint, block, index, waitSeconds }
  for (const [number, block] of Object.entries(blocks)) {
    block.txs.forEach((hash, index) => {
      const hint = byId.get(hintId(hash));
      if (hint) landed.set(hash, { hint, block: Number(number), index, waitSeconds: block.timestamp - hint.at / 1000 });
    });
  }
  const landedHints = [...landed.values()];
  const withSwap = hints.filter((hint) => hint.swaps.length > 0);

  // The gaps those transactions opened.
  const all = gaps.filter((gap) => gap.openedBy);
  const hinted = all.filter((gap) => landed.has(gap.openedBy)).map((gap) => {
    const { hint } = landed.get(gap.openedBy);
    return { ...gap, fate: fate(gap), sight: sight(hint, gap), arbitrage: Boolean(gap.how?.startsWith("arbitrage")) };
  });
  const group = (list, key) => {
    const groups = new Map();
    for (const item of list) groups.set(item[key], [...(groups.get(item[key]) ?? []), item]);
    // `arbitrages`: how many of the closing transactions the census itself can tell are arbitrage.
    return [...groups.entries()].map(([name, items]) => ({ name, ...tally(items), arbitrages: items.filter((item) => item.arbitrage).length })).sort((a, b) => b.usd - a.usd);
  };

  // What those who traded right behind a hinted transaction made and paid.
  const behind = hinted.filter((gap) => gap.fate === "closed right behind it" && gap.closedBy);
  const winners = [];
  if (receipt) {
    for (const hash of new Set(behind.map((gap) => gap.closedBy))) {
      const made = transactions.get?.(hash) ?? transactions[hash];
      const r = await receipt(hash);
      if (!r) continue;
      // The same bot right before the transaction and right behind it: a sandwich. What it took
      // behind, it had set up in front: not a gap that the transaction alone would have left.
      for (const gap of behind.filter((g) => g.closedBy === hash)) {
        const front = gap.openedIndex > 0 ? await receipt(blocks[gap.openedBlock]?.txs[gap.openedIndex - 1]) : null;
        if (front && (front.to === r.to || (front.from && front.from === r.from))) gap.fate = "sandwiched: the same bot right before and right behind";
      }
      if (behind.some((g) => g.closedBy === hash && g.fate.startsWith("sandwiched"))) continue;
      const baseFee = BigInt(blocks[r.block]?.baseFee ?? 0);
      const price = BigInt(r.gasPrice ?? 0);
      const usd = (wei) => (Number(wei) / 1e18) * nativeUsd;
      winners.push({
        hash,
        bot: r.to,
        gasUsed: r.gasUsed,
        profitUsd: made?.profitUsd ?? null,
        feeUsd: usd(BigInt(r.gasUsed) * price),
        tipUsd: usd(BigInt(r.gasUsed) * (price > baseFee ? price - baseFee : 0n)),
      });
    }
  }
  const priced = winners.filter((w) => w.profitUsd > 0);

  // A searcher can only bid for what the hint let it see coming.
  const visible = hinted.filter((gap) => gap.sight.startsWith("the pool"));
  const bots = new Map();
  for (const w of winners) bots.set(w.bot, (bots.get(w.bot) ?? 0) + 1);

  return {
    hints: {
      heard: hints.length,
      announcingASwap: withSwap.length,
      withAmounts: withSwap.filter((hint) => hint.swaps.some((swap) => swap.amounts) || hint.calldata).length,
      // Several transactions under one name: the name is the bundle's, and cannot be matched to a block.
      bundles: hints.filter((hint) => hint.txs > 1).length,
      bundlesAnnouncingASwap: withSwap.filter((hint) => hint.txs > 1).length,
    },
    landed: {
      count: landedHints.length,
      announcingASwap: landedHints.filter(({ hint }) => hint.swaps.length > 0).length,
      medianWaitSeconds: median(landedHints.map((l) => l.waitSeconds)),
    },
    gaps: {
      all: tally(all),
      openedByAHintedTransaction: tally(hinted),
      byFate: group(hinted, "fate"),
      bySight: group(hinted, "sight"),
    },
    // Gaps a searcher could see coming, because the hint named a pool of theirs.
    visible: {
      ...tally(visible),
      byFate: group(visible, "fate"),
      // Nobody traded right behind the transaction: a bundle that did would have met no rival there.
      unclaimed: tally(visible.filter((gap) => gap.fate !== "closed right behind it" && !gap.fate.startsWith("sandwiched"))),
    },
    winners: {
      looked: winners.length,
      bots: bots.size,
      medianGasUsed: median(winners.map((w) => w.gasUsed)),
      medianProfitUsd: median(priced.map((w) => w.profitUsd)),
      // Only what was paid as a priority fee shows in a receipt: a payment made by a transfer
      // to the block builder does not, so the true share is at least this.
      medianTipShareOfProfit: median(priced.map((w) => w.tipUsd / w.profitUsd)),
    },
    // Largest first, with what is needed to try the trade again (scripts/mevshare.mjs, --replay).
    examples: [...hinted].sort((a, b) => b.netUsd - a.netUsd).map((gap) => ({
      usd: gap.netUsd, kinds: gap.kinds, pools: gap.pools, ways: gap.ways, amountIn: gap.amountIn, baseToken: gap.baseToken, sight: gap.sight, fate: gap.fate,
      openedBy: gap.openedBy, openedBlock: gap.openedBlock, openedIndex: gap.openedIndex, closedBy: gap.closedBy,
    })),
  };
}

const money = (n) => "$" + n.toFixed(n < 10 ? 2 : 0);

/** Prints a report made by `backrunReport`, for a person to read. */
export function printBackrunReport(report, print = console.log) {
  const { hints, landed, gaps, visible, winners } = report;
  if (report.chain) print(`${report.chain}: ${report.blocks} blocks (${report.minutes} min), ${report.swaps} swaps in ${report.pools} pools`);
  print(`\nHints heard: ${hints.heard}`);
  print(`  announcing a swap: ${hints.announcingASwap} (${hints.withAmounts} of them with its amounts)`);
  print(`  bundles of several transactions, which cannot be followed to a block: ${hints.bundles} (${hints.bundlesAnnouncingASwap} announcing a swap)`);
  print(`  whose transaction landed in a recorded block: ${landed.count} (${landed.announcingASwap} announcing a swap), ${landed.medianWaitSeconds === null ? "" : `${landed.medianWaitSeconds.toFixed(1)} s after the hint (median)`}`);
  print(`\nPrice gaps in the recording: ${gaps.all.count}, ${money(gaps.all.usd)}`);
  print(`  opened by a hinted transaction: ${gaps.openedByAHintedTransaction.count}, ${money(gaps.openedByAHintedTransaction.usd)}`);
  const rows = (title, list) => {
    print(`\n${title}`);
    for (const row of list) print(`  ${row.name.padEnd(56)} ${String(row.count).padStart(4)}  ${money(row.usd).padStart(8)}`);
  };
  const fates = (list) => {
    for (const row of list) print(`  ${row.name.padEnd(56)} ${String(row.count).padStart(4)}  ${money(row.usd).padStart(8)}  (${row.arbitrages} by a trade the census can tell is arbitrage)`);
  };
  rows("What the hint told a searcher about them", gaps.bySight);
  print("\nWhat became of them");
  fates(gaps.byFate);
  print(`\nGaps a searcher could see coming (the hint named one of their pools): ${visible.count}, ${money(visible.usd)}`);
  fates(visible.byFate);
  if (report.minutes > 0) {
    const perDay = (usd) => money((usd / report.minutes) * 1440);
    print(`  At this pace: ${perDay(visible.usd)} a day in all, ${perDay(visible.unclaimed.usd)} a day that nobody closed right behind the transaction.`);
    print(`  That is before the bid: most of what a searcher bids goes back to the person whose transaction it was.`);
    if (visible.count < 30) print(`  And it rests on ${visible.count} gaps: a few large ones decide the figure. Record for longer before believing it.`);
  }
  if (winners.looked) {
    print(`\nThose who traded right behind a hinted transaction (${winners.looked} trades, ${winners.bots} bots)`);
    print(`  gas used (median): ${winners.medianGasUsed}; made, before fees (median): ${winners.medianProfitUsd === null ? "unknown" : money(winners.medianProfitUsd)}`);
    print(`  paid as priority fee, as a share of what they made (median): ${winners.medianTipShareOfProfit === null ? "unknown" : (winners.medianTipShareOfProfit * 100).toFixed(0) + "%"} (payments by transfer to the builder are not in a receipt)`);
  }
  if (report.examples?.length) {
    print(`\nThe largest`);
    for (const e of report.examples.slice(0, 5)) print(`  ${money(e.usd).padStart(8)}  ${e.kinds.padEnd(9)} ${e.sight.padEnd(26)} ${e.fate.split(":")[0]}`);
  }
  const replayed = (report.examples ?? []).filter((e) => e.replay);
  if (replayed.length) {
    const worked = replayed.filter((e) => e.replay.gainedUsd > 0);
    print(`\nTried again: the contract, on a copy of the chain as it stood right after each of the ${replayed.length} largest`);
    print(`  (the census works a gap out from the events; this is the trade itself, on the real pools, in the searcher's place)`);
    print(`  the census said    the contract collected    gas used    gas at that block's price`);
    for (const e of replayed) {
      const r = e.replay;
      print(r.error ? `  ${money(e.usd).padStart(10)}    ${("could not be tried: " + r.error).slice(0, 70)}` : `  ${money(e.usd).padStart(10)}    ${money(r.gainedUsd).padStart(12)}    ${String(r.gas).padStart(14)}    ${money(r.gasUsd).padStart(8)}   ${e.fate.split(":")[0]}`);
    }
    print(`  ${worked.length} of ${replayed.length} paid: ${money(sum(worked, (e) => e.replay.gainedUsd))} collected for ${money(sum(worked, (e) => e.replay.gasUsd))} of gas, where the census said ${money(sum(replayed, (e) => e.usd))} after gas.`);
  }
}
