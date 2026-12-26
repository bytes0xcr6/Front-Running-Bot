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
import { appendFileSync, readFileSync } from "node:fs";
import { privateKeyToAccount } from "viem/accounts";
import { Bot } from "./bot.mjs";
import { CHAINS } from "./chains.mjs";
import { ALL_TOPICS } from "./events.mjs";
import { Capture } from "./capture.mjs";
import { rehearse } from "./executor.mjs";
import { endpoints, fetchLogs, httpRpc, watchBlocks } from "./node.mjs";
import { Learner } from "./learn.mjs";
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
let newest = 0;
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

watchBlocks({
  ws: env.RPC_WS ?? chain.ws,
  settleMs: Number(env.SETTLE_MS ?? chain.settleMs ?? 40),
  rpc,
  topics: ALL_TOPICS,
  logChunk: chain.logChunk,
  onBlock,
  onStatus: (status) => say(status),
});
