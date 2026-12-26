// Runs the arbitrage bot on one chain.
//
//   node arb/run.mjs base            dry run: finds trades and rehearses them on
//                                    the node, sends nothing, needs no key
//   node arb/run.mjs base --live     sends the trades. Needs PRIVATE_KEY (the
//                                    operator) and EXECUTOR (the deployed contract)
//
// Settings (environment): RPC_HTTP, RPC_WS, MIN_NET_USD (default 0.02),
// BACKFILL_SECONDS (default 300), TIP_SHARE (default per chain, else 0.3), QUICK=0
// (live: always wait for the rehearsal before sending), RPC_SEND (where to send
// transactions, if not the node read from), RELAYS (block builders to send private
// bundles to, instead of the chain's own list; PRIVATE=0 to send in public),
// RELAY_KEY (key that signs requests to the builders; needs no funds), ARB_LOG (file for
// one JSON line per opportunity), ARB_CAPTURE (file to record what the bot
// sees, for npm run bench), SETTLE_MS (see chains.mjs).
//
// MEVSHARE=1 (Ethereum): also listens to MEV-Share and plans a trade right behind
// each transaction it announces (backrun.mjs). In a dry run it says what it would
// offer; with --live it sends the bundle, the announced transaction always first.
// BACKRUN_SHARE (default 0.7) is the part of the profit above the gas offered for
// the place, BACKRUN_MIN_USD (default 0.5) the least a known gap must be worth to
// bid, BACKRUN_BLIND=0 leaves alone the hints that name only a pool, MEVSHARE_STREAM
// and MEVSHARE_RELAY point at other nodes than Flashbots'. BACKRUN_KEY and
// BACKRUN_EXECUTOR give the backruns an operator key and a contract of their own:
// a key signs one transaction per block, so with the same key a backrun waiting
// for its place and an ordinary trade cancel each other (whichever would land
// second is simply never included).
import { appendFileSync, readFileSync } from "node:fs";
import { keccak256 } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { awaitBackrun, backrunCall, offerBackrun, planBackrun } from "./backrun.mjs";
import { Bot } from "./bot.mjs";
import { CHAINS } from "./chains.mjs";
import { ALL_TOPICS } from "./events.mjs";
import { Capture } from "./capture.mjs";
import { rehearse } from "./executor.mjs";
import { endpoints, fetchLogs, httpRpc, watchBlocks } from "./node.mjs";
import { Learner } from "./learn.mjs";
import { listen } from "./mevshare.mjs";
import { LOOK_GAS_PER_POOL, operatorOf, sendTrade } from "./send.mjs";

const args = process.argv.slice(2);
const live = args.includes("--live");
const wanted = args.find((a) => !a.startsWith("--")) ?? process.env.CHAIN;
// A chain of your own: a JSON file with the same fields as an entry of chains.mjs, plus "name".
let chain = wanted?.endsWith(".json") ? JSON.parse(readFileSync(wanted, "utf8")) : CHAINS[wanted];
// V4=0: leave Uniswap V4 out (to compare what the bot finds with and without it).
if (chain && process.env.V4 === "0") chain = { ...chain, v4: undefined };
// INFINITY=0: leave PancakeSwap Infinity out.
if (chain && process.env.INFINITY === "0") chain = { ...chain, infinity: undefined };
if (!chain) {
  console.error(`Usage: node arb/run.mjs <chain | chain.json> [--live]\nChains: ${Object.keys(CHAINS).join(", ")}`);
  process.exit(1);
}
const name = chain.name ?? wanted;
const env = process.env;
const minNetUsd = Number(env.MIN_NET_USD ?? 0.02);
const tipShare = Number(env.TIP_SHARE ?? chain.tipShare ?? 0.3);
// What the bot has learned from its own results on this chain (ARB_MODEL=0: learn nothing, decide nothing).
// TIP_SHARE fixes the share of the profit to offer; without it the bot finds what is enough.
const learner =
  env.ARB_MODEL === "0" ? null : new Learner({ file: env.ARB_MODEL ?? `.arb/model-${name}.json`, maxDailyLossUsd: Number(env.MAX_DAILY_LOSS_USD ?? 5), prefer: tipShare });
// A dry run learns by watching: was the gap still there a block later? (It counts half.) Live, only
// what was sent teaches: a gap that is gone may be one the bot itself has just taken.
const watched = (trade, made, reactMs) => !live && learner?.learn(trade, { made, weight: 0.5, reactMs });
// PRIVATE=0: send to the node like any transaction even where builders take private bundles.
const relays = env.PRIVATE === "0" ? [] : env.RELAYS ? endpoints(env.RELAYS).map((url) => ({ url, style: env.RELAY_STYLE ?? chain.relays?.[0]?.style ?? "flashbots" })) : (chain.relays ?? []);
// MEVSHARE=1: trade behind the transactions MEV-Share announces (Ethereum, or wherever these two point).
const mevshare =
  env.MEVSHARE === "1"
    ? { stream: env.MEVSHARE_STREAM ?? chain.mevshare?.stream, relays: env.MEVSHARE_RELAY ? endpoints(env.MEVSHARE_RELAY) : chain.mevshare?.relays }
    : null;
if (mevshare && !(mevshare.stream && mevshare.relays?.length)) {
  console.error(`MEVSHARE=1: MEV-Share is not on ${name}. It is on ethereum (or set MEVSHARE_STREAM and MEVSHARE_RELAY).`);
  process.exit(1);
}
const httpUrls = endpoints(env.RPC_HTTP ?? chain.http); // several nodes: the next one takes over when one is busy
const rpc = httpRpc(httpUrls);

// In a dry run there is no contract and no key: the node is asked to pretend
// the contract exists at this address, owned by this (unused) account.
let account = {
  executor: "0x00000000000000000000000000000000000a4b17",
  from: "0x1111111111111111111111111111111111111111",
  pretend: true,
};
let operator = null;
if (live) {
  if (!env.PRIVATE_KEY || !env.EXECUTOR) {
    console.error("--live needs PRIVATE_KEY (operator key) and EXECUTOR (contract address). See the README.");
    process.exit(1);
  }
  const key = privateKeyToAccount(env.PRIVATE_KEY);
  account = { executor: env.EXECUTOR.toLowerCase(), from: key.address.toLowerCase(), pretend: false };
  const sendUrl = env.RPC_SEND ?? chain.send;
  operator = operatorOf({
    account: key,
    rpc,
    executor: account.executor,
    sendRpc: sendUrl ? httpRpc(endpoints(sendUrl), { retries: 1 }) : rpc,
    relays,
    // Builders identify senders by a signature; a key of its own keeps the operator's out of it.
    identity: env.RELAY_KEY ? privateKeyToAccount(env.RELAY_KEY) : key,
    mevshare: mevshare?.relays,
  });
  if ((await rpc("eth_getCode", [account.executor, "latest"])).length <= 2) {
    console.error(`No contract at ${account.executor} on ${name}. Deploy it first: npm run arb:deploy ${name}`);
    process.exit(1);
  }
}

let busy = false; // live: one transaction at a time
let arrived = Date.now(); // when the events being worked on arrived
const bot = new Bot(rpc, chain, account, { minNetUsd, alsoOnNewest: live, multicall: chain.multicall });
// Trades through pools that have been rehearsed exactly before do not wait for another
// rehearsal: live, they are sent at once (the contract checks the pools again when it runs).
bot.onQuick = (candidate) => {
  candidate.quickMs = Date.now() - arrived;
  if (live && !busy && env.QUICK !== "0") send(candidate, bot.block);
};
// Why a trade the bot liked was turned down by the node. Trades are rehearsed
// on the block the bot was looking at, so a refusal means the bot had the pools
// wrong (a token that taxes transfers, a fee it did not know...). With a node
// that can only rehearse on its newest block, a dry run asks again later about
// the bot's block: "ok" then means that someone else took the trade first.
let current = "latest";
const verdicts = { tooLate: 0, misjudged: 0 };
bot.onReject = (c, why, result) => {
  const entry = { event: "rejected", why, block: bot.block, expectedNetUsd: +c.netUsd.toFixed(4), hops: c.cycle.length, pools: c.cycle.map((h) => h.pool.address) };
  // How far the trade fell short of what the bot expected it to end with, in millionths.
  if (result?.have !== undefined) entry.shortPpm = Number(((c.amountIn + c.profit - result.have) * 1_000_000n) / (c.amountIn + c.profit));
  if (env.DEBUG) say(`rejected ($${c.netUsd.toFixed(3)} expected): ${why}`);
  if (why.startsWith("pays")) return record(entry);
  if (result?.gone) {
    verdicts.tooLate++;
    watched(c, false, Date.now() - arrived);
    return record(entry);
  }
  if (live || result?.block !== "latest") {
    verdicts.misjudged++;
    return record(entry);
  }
  rehearse(rpc, account, c.cycle, c.amountIn, { withGas: false, block: current }).then((then) => {
    verdicts[then.error ? "misjudged" : "tooLate"]++;
    if (!then.error) watched(c, false, Date.now() - arrived);
    record({ ...entry, onOurBlock: then.error ?? "ok" });
  });
};
const kindOf = (pool) =>
  pool.infinity ? (pool.hooked ? "infinityhook" : "infinity") : pool.v4 ? (pool.hooked ? "v4hook" : "v4") : pool.algebra ? "algebra" : pool.v3 ? "v3" : "v2";
const say = (...parts) => console.log(`[${new Date().toISOString().slice(11, 23)}] ${name}`, ...parts);
const symbol = (token) => chain.bases[token]?.symbol ?? token.slice(0, 8);
const record = (entry) => env.ARB_LOG && appendFileSync(env.ARB_LOG, JSON.stringify({ chain: name, ...entry }) + "\n");

async function refreshGasPrice() {
  try {
    bot.engine.gasPrice = BigInt(await rpc("eth_gasPrice"));
  } catch (error) {
    say("gas price unavailable:", error.message);
  }
}
await refreshGasPrice();
setInterval(refreshGasPrice, 10_000).unref();

// ARB_CAPTURE=file records everything the bot sees, to replay it later (npm run bench).
const capture = env.ARB_CAPTURE ? new Capture(name, bot.engine.gasPrice) : null;
if (capture) bot.onPool = (address, meta) => capture.pool(address, meta);

// Learn the pools that traded recently, so the bot does not start blind.
const head = Number(await rpc("eth_blockNumber"));
const backfillBlocks = Math.ceil(Number(env.BACKFILL_SECONDS ?? 300) / chain.blockSeconds);
const started = Date.now();
try {
  const past = await fetchLogs(rpc, ALL_TOPICS, Math.max(0, head - backfillBlocks), head, chain.logChunk);
  for (const log of past) bot.book.apply(log);
  await bot.onLogs([]); // reads what those pools are and their current state
  bot.stats.blocks = 0;
} catch (error) {
  say("could not read recent history, starting empty:", error.message);
}
const ready = [...bot.book.pools.values()].filter((p) => !p.ignored && !p.early).length;
say(`${live ? "LIVE" : "dry run"}: ${ready} pools known after ${Date.now() - started} ms, min profit $${minNetUsd}`);
if (live) {
  const offering = env.TIP_SHARE || !learner ? `offering ${tipShare * 100}% of the profit` : `offering what has been enough so far (now ${Math.round(learner.share({ sure: true }) * 100)}% of the profit)`;
  say(relays.length ? `trades go as private bundles to ${relays.length} block builders, ${offering}` : `trades go to ${env.RPC_SEND ?? chain.send ?? "the node"}, ${offering}`);
  if (learner) say(`${learner.summary()}; it stops for the day at $${learner.maxDailyLossUsd} lost`);
}

const FEE_SWEEP_MS = 30_000;
let newest = head;
let blocksSeen = 0;

// Opportunities being followed: how long does each one stay available?
const open = new Map();

async function onBlock(number, logs, arrivedAt) {
  const seenAt = Date.now();
  arrived = arrivedAt;
  if (number > newest) {
    newest = number;
    blocksSeen++;
  }
  current = "0x" + number.toString(16);
  capture?.block(number, logs);
  if (mevshare) announcedIn(number);
  const confirmed = await bot.onLogs(logs);
  for (const trade of confirmed) {
    const route = trade.cycle.map((h) => h.pool.address.slice(0, 8) + `(${kindOf(h.pool)})`).join(" > ");
    const entry = {
      block: number,
      key: trade.key,
      base: symbol(trade.base),
      hops: trade.cycle.length,
      kinds: trade.cycle.map((h) => kindOf(h.pool)),
      netUsd: +trade.netUsd.toFixed(4),
      profitUsd: +trade.profitUsd.toFixed(4),
      gasUsd: +trade.gasUsd.toFixed(4),
      decideMs: Date.now() - seenAt, // working it out and rehearsing it
      reactMs: Date.now() - arrivedAt, // since the first of the events arrived
    };
    // Its pools were known to be sound: live, it left this long after the events, without waiting for the rehearsal.
    if (trade.quick) entry.quickMs = trade.quickMs;
    if (learner) entry.chance = +learner.chance(trade, { reactMs: entry.reactMs }).toFixed(3);
    if (!open.has(trade.key)) {
      say(`#${number} +$${entry.netUsd} in ${entry.base} (gas $${entry.gasUsd}) ${route}, ${entry.reactMs} ms after the events arrived`);
      open.set(trade.key, { ...entry, trade, firstSeen: seenAt, lastOk: seenAt });
      record({ event: "found", ...entry });
    }
    if (live && !busy && !(trade.quick && env.QUICK !== "0")) await send(trade, number);
  }
}

async function send(trade, number) {
  busy = true;
  try {
    const { engine } = bot;
    // The contract trades only if the gap still covers the gas of trading; otherwise it stops at the look.
    const gasGuess = engine.gasGuess(trade.cycle);
    const usdOfGas = (gas) => (Number(gas) * Number(engine.gasPrice) * engine.nativeUsd) / 1e18;
    const gasUsd = usdOfGas(trade.gas ?? BigInt(gasGuess));
    // Is it worth sending? Arriving late costs a look at the pools; through block builders, nothing.
    const reactMs = Date.now() - arrived;
    // (Measured: 45,000 to 55,000 gas for two pools. The tip is paid per unit of gas, so a look pays its part of it.)
    const lookGas = 21_000 + 15_000 * trade.cycle.length;
    const allowed = Number(LOOK_GAS_PER_POOL) * trade.cycle.length;
    const paidFor = trade.gas ? Number(trade.gas) + allowed : (gasGuess + allowed) * 1.5; // the gas the tip is spread over: see sendTrade
    const [lossUsd, tipLost] = relays.length ? [0, 0] : [usdOfGas(lookGas), lookGas / paidFor];
    const plan = learner?.decide(trade, { lossUsd, tipLost, share: env.TIP_SHARE ? tipShare : undefined, reactMs }) ?? { send: true, share: tipShare };
    if (!plan.send) {
      say(`#${number} not sent ($${trade.netUsd.toFixed(4)} expected): ${plan.why}`);
      record({ event: "skipped", why: plan.why, chance: +plan.chance.toFixed(3), expectedNetUsd: +trade.netUsd.toFixed(4) });
      return;
    }
    const sent = await sendTrade(operator, trade, {
      gasPrice: engine.gasPrice,
      nativeUsd: engine.nativeUsd,
      tipShare: plan.share,
      // What the trade must leave to be worth making: its gas and the tip offered.
      minProfit: engine.fromUsd(trade.base, gasUsd + Math.max(0, trade.netUsd) * plan.share),
      gasGuess,
      block: number,
      waitMs: Math.max(100, chain.blockSeconds * 500),
      tries: relays.length ? Math.ceil(8 + 6 / chain.blockSeconds) : 60,
    });
    const outcome =
      sent.ok ? `SUCCEEDED in block ${sent.block}`
      : sent.missed ? `no builder included it (cost nothing; ${sent.relays.length} took the bundle)`
      : sent.late ? `in block ${sent.block}, the gap was already gone (${sent.gasUsed} gas)`
      : sent.ok === undefined ? "not seen in a block yet"
      : `reverted in block ${sent.block} (${sent.gasUsed} gas${trade.gas ? `, ${trade.gas} in the rehearsal` : ""})`;
    say(`#${number} sent ${sent.hash}${trade.gas ? "" : " without rehearsal"}: ${outcome}`);
    record({ event: "sent", hash: sent.hash, ok: sent.ok, late: sent.late, missed: sent.missed, quick: !trade.gas, block: sent.block, gasUsed: sent.gasUsed?.toString(), expectedNetUsd: +trade.netUsd.toFixed(4), share: plan.share, chance: plan.chance });
    // What it teaches. A revert says nothing about the share offered: the pools were not what they seemed.
    if (sent.ok !== undefined || sent.missed) {
      const cost = sent.missed ? 0 : (Number(sent.feeWei ?? 0n) * engine.nativeUsd) / 1e18;
      const reverted = sent.ok === false && !sent.late && !sent.missed;
      learner?.learn(trade, { made: sent.ok === true, usd: sent.ok ? trade.profitUsd - cost : -cost, share: reverted ? undefined : plan.share, reactMs });
    }
    // A trade that reverts although the contract had just looked: its pools are not what they seemed.
    if (sent.ok === false && !sent.late && !sent.missed) bot.distrust(trade.cycle);
  } catch (error) {
    say("send failed:", error.shortMessage ?? error.message);
  } finally {
    busy = false;
  }
}

// ---- MEV-Share: a trade right behind each announced transaction (backrun.mjs) ----
// With a key and a contract of their own, backruns never wait for the ordinary trades nor void them.
const ownKey = live && mevshare && Boolean(env.BACKRUN_KEY || env.BACKRUN_EXECUTOR);
const backrunner = ownKey
  ? operatorOf({ account: privateKeyToAccount(env.BACKRUN_KEY ?? env.PRIVATE_KEY), rpc, executor: (env.BACKRUN_EXECUTOR ?? env.EXECUTOR).toLowerCase(), identity: operator.identity, mevshare: mevshare.relays })
  : operator;
if (ownKey && (await rpc("eth_getCode", [backrunner.executor, "latest"])).length <= 2) {
  console.error(`No contract at ${backrunner.executor} on ${name} (BACKRUN_EXECUTOR). Deploy it first: npm run arb:deploy ${name}`);
  process.exit(1);
}
const backrunShare = Number(env.BACKRUN_SHARE ?? 0.7);
const backrunMinUsd = Number(env.BACKRUN_MIN_USD ?? 0.5);
const backruns = { hints: 0, sized: 0, blind: 0, offered: 0, made: 0 };
const planned = new Map(); // hint -> the last block it was planned on (a hint is repeated while its transaction waits)
const awaited = new Map(); // hint -> what we planned or offered behind it, until its transaction lands or it is too old

async function onHint(event) {
  backruns.hints++;
  if (planned.get(event.hash) === newest) return;
  planned.set(event.hash, newest);
  const heardAt = Date.now();
  let plan;
  try {
    plan = await planBackrun(bot, event);
  } catch (error) {
    return say("could not plan behind a hint:", error.shortMessage ?? error.message);
  }
  if (!plan || (plan.sight === "pool" && env.BACKRUN_BLIND === "0")) return;
  const call = backrunCall(plan, bot.engine, { share: backrunShare });
  if (!call) return;
  const { expected } = call;
  if (expected && expected.keepUsd + expected.tipUsd < backrunMinUsd) return;
  backruns[plan.sight === "pool" ? "blind" : "sized"]++;
  const route = plan.cycles[0].map((h) => h.pool.address.slice(0, 8) + `(${kindOf(h.pool)})`).join(" > ");
  const percent = Math.round(backrunShare * 100);
  const what = expected
    ? `a gap of $${expected.gainUsd.toFixed(2)} (gas $${expected.gasUsd.toFixed(2)}): ${percent}% offered, $${expected.tipUsd.toFixed(2)}, keeping $${expected.keepUsd.toFixed(2)}`
    : `only its pool is known: ${plan.cycles.length} cycles for the contract to choose from, ${percent}% of what it makes offered`;
  const entry = { hint: event.hash, sight: plan.sight, base: symbol(plan.base), cycles: plan.cycles.length, pools: plan.cycles[0].map((h) => h.pool.address), block: newest, planMs: Date.now() - heardAt, share: backrunShare };
  if (expected) Object.assign(entry, { gainUsd: +expected.gainUsd.toFixed(4), gasUsd: +expected.gasUsd.toFixed(4), tipUsd: +expected.tipUsd.toFixed(4), keepUsd: +expected.keepUsd.toFixed(4) });
  // Hints that name only a pool come by the dozen a minute: they are counted, not printed.
  if (expected || live) say(`hint ${event.hash.slice(0, 10)} ${route}: ${what}`);
  record({ event: "backrun-plan", ...entry });
  const waiting = { ...entry, until: newest + 25, ours: null };
  awaited.set(event.hash, waiting);
  if (!live) return;
  // One key signs one transaction per block: while an ordinary trade is on its way, a backrun with the same key would void it.
  if (!ownKey && busy) return say(`hint ${event.hash.slice(0, 10)}: not offered, the operator's key is busy with another trade (see BACKRUN_KEY)`);
  // A builder drops, without a word, a transaction its sender cannot pay for: all the gas it may
  // use at the most it may pay (twice today's price), and what goes along for the builder.
  const need = call.gas * bot.engine.gasPrice * 2n + call.value;
  if (need > 0n) {
    const holds = await rpc("eth_getBalance", [backrunner.account.address, "latest"]).then(BigInt, () => null);
    if (holds !== null && holds < need) {
      const coin = (wei) => (Number(wei) / 1e18).toFixed(5);
      return say(`hint ${event.hash.slice(0, 10)}: not offered, the operator holds ${coin(holds)} of the coin and this bundle needs ${coin(need)}${call.value > 0n ? `, ${coin(call.value)} of it for the builder` : ""}`);
    }
  }
  try {
    waiting.offering = offerBackrun(backrunner, plan, call, { gasPrice: bot.engine.gasPrice, block: newest });
    const offer = await waiting.offering;
    backruns.offered++;
    waiting.ours = offer.hash;
    const sent = await awaitBackrun(backrunner, offer, { waitMs: Math.max(100, chain.blockSeconds * 500), tries: Math.ceil(8 + 6 / chain.blockSeconds) });
    if (sent.ok) backruns.made++;
    const outcome = sent.ok ? `SUCCEEDED in block ${sent.block}, place ${sent.index}` : sent.missed ? "not included (it cost nothing)" : `reverted in block ${sent.block}`;
    say(`hint ${event.hash.slice(0, 10)} bundle ${offer.hash.slice(0, 10)}: ${outcome}`);
    record({ event: "backrun-sent", hint: event.hash, hash: offer.hash, ok: sent.ok, missed: sent.missed, block: sent.block, index: sent.index, gasUsed: sent.gasUsed?.toString() });
  } catch (error) {
    say("backrun not sent:", error.shortMessage ?? error.message);
  }
}

/**
 * Which of the announced transactions we planned behind are in this block, where, and
 * who is right behind them. A hint is the hash of its transaction's hash, so every
 * transaction of the block can be checked against the hints.
 */
async function announcedIn(number) {
  for (const [id, waiting] of awaited) if (waiting.until < number) awaited.delete(id);
  for (const [id, block] of planned) if (block < number - 30) planned.delete(id);
  if (awaited.size === 0) return;
  let block;
  try {
    block = await rpc("eth_getBlockByNumber", ["0x" + number.toString(16), false]);
  } catch {
    return;
  }
  for (const [index, hash] of (block?.transactions ?? []).entries()) {
    const id = keccak256(hash);
    const waiting = awaited.get(id);
    if (!waiting) continue;
    awaited.delete(id);
    await waiting.offering?.catch(() => {}); // a bundle being sent this very moment: wait to know which is ours
    const behind = block.transactions[index + 1] ?? null;
    const oursBehind = waiting.ours !== null && behind === waiting.ours;
    say(`announced ${hash.slice(0, 10)} is in #${number}, place ${index}, ${number - waiting.block} blocks after the plan; right behind it: ${oursBehind ? "ours" : (behind?.slice(0, 10) ?? "nothing")}`);
    record({ event: "backrun-landed", hint: id, hash, block: number, index, blocksAfterPlan: number - waiting.block, behind, oursBehind, expectedUsd: waiting.gainUsd, sight: waiting.sight });
  }
}

// Find the pools whose fee moves, wherever they are, and keep up with them.
setInterval(() => bot.readFees(), FEE_SWEEP_MS).unref();

// Dry run: check every second whether each opportunity is still there. One
// that survives a few blocks is one a bot at this distance could have taken.
if (!live) {
  setInterval(async () => {
    for (const [key, item] of open) {
      const result = await rehearse(rpc, account, item.trade.cycle, item.trade.amountIn, { withGas: false });
      const stillPays = !result.error && bot.engine.usd(item.trade.base, result.profit) > item.gasUsd;
      if (stillPays && Date.now() - item.firstSeen < 120_000) {
        item.lastOk = Date.now();
        continue;
      }
      open.delete(key);
      const lastedMs = item.lastOk - item.firstSeen;
      say(`opportunity of $${item.netUsd} lasted ${(lastedMs / 1000).toFixed(1)} s (${Math.round(lastedMs / 1000 / chain.blockSeconds)} blocks)`);
      // Still there a block later: a bot at this distance would have had it.
      watched(item.trade, lastedMs >= Math.max(900, chain.blockSeconds * 1000), item.reactMs);
      record({ event: "closed", key, block: item.block, netUsd: item.netUsd, lastedMs });
    }
  }, 1000).unref();
}

const summary = () => {
  const s = bot.stats;
  const late = verdicts.tooLate ? `, ${verdicts.tooLate} taken by someone faster` : "";
  say(`${blocksSeen} blocks, ${s.logs} events, ${bot.book.pools.size} pools, ${s.candidates} candidates, ${s.confirmed} confirmed, ${s.failed} refused by the node${late}`);
  if (mevshare) say(`MEV-Share: ${backruns.hints} hints, ${backruns.sized} gaps planned from announced amounts, ${backruns.blind} from a pool alone${live ? `, ${backruns.offered} bundles offered, ${backruns.made} made` : ""}`);
  if (learner?.results) {
    const weighs = learner.explain().slice(0, 3).map(([what, weight]) => `${what} ${weight > 0 ? "+" : ""}${weight.toFixed(2)}`);
    say(learner.summary() + (learner.results >= 20 ? `. What weighs most: ${weighs.join(", ")}` : ""));
  }
};
setInterval(summary, 60_000).unref();
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    summary();
    record({ event: "stats", ...bot.stats, blocks: blocksSeen, ...verdicts, pools: bot.book.pools.size, seconds: (Date.now() - started) / 1000 });
    capture?.save(env.ARB_CAPTURE);
    process.exit(0);
  });
}

if (mevshare) {
  say(
    live
      ? `MEV-Share: bundles behind announced transactions go to ${mevshare.relays.join(", ")}, offering ${Math.round(backrunShare * 100)}% of what each makes above its gas${ownKey ? ", with a key and a contract of their own" : ""}`
      : "MEV-Share: listening, and saying what would be offered behind each announced transaction (nothing is sent)",
  );
  listen(onHint, { url: mevshare.stream, onStatus: (status) => say("MEV-Share stream", status) });
}

watchBlocks({
  ws: env.RPC_WS ?? chain.ws,
  settleMs: Number(env.SETTLE_MS ?? chain.settleMs ?? 40),
  rpc,
  topics: ALL_TOPICS,
  logChunk: chain.logChunk,
  onBlock,
  onStatus: (status) => say(status),
});
