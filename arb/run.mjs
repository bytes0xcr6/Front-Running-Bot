// Runs the arbitrage bot on one chain.
//
//   node arb/run.mjs base            dry run: finds trades and rehearses them on
//                                    the node, sends nothing, needs no key
//   node arb/run.mjs base --live     sends the trades. Needs PRIVATE_KEY (the
//                                    operator) and EXECUTOR (the deployed contract)
//
// Settings (environment): RPC_HTTP, RPC_WS, MIN_NET_USD (default 0.02),
// BACKFILL_SECONDS (default 300), TIP_SHARE (default 0.3), ARB_LOG (file for
// one JSON line per opportunity).
import { appendFileSync } from "node:fs";
import { createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { Bot } from "./bot.mjs";
import { CHAINS } from "./chains.mjs";
import { ALL_TOPICS } from "./events.mjs";
import { Capture } from "./capture.mjs";
import { executeData, rehearse } from "./executor.mjs";
import { fetchLogs, httpRpc, watchBlocks } from "./node.mjs";

const args = process.argv.slice(2);
const live = args.includes("--live");
const name = args.find((a) => !a.startsWith("--")) ?? process.env.CHAIN;
const chain = CHAINS[name];
if (!chain) {
  console.error(`Usage: node arb/run.mjs <chain> [--live]\nChains: ${Object.keys(CHAINS).join(", ")}`);
  process.exit(1);
}
const env = process.env;
const minNetUsd = Number(env.MIN_NET_USD ?? 0.02);
const tipShare = Number(env.TIP_SHARE ?? 0.3);
const httpUrl = env.RPC_HTTP ?? chain.http;
const rpc = httpRpc(httpUrl);

// In a dry run there is no contract and no key: the node is asked to pretend
// the contract exists at this address, owned by this (unused) account.
let account = {
  executor: "0x00000000000000000000000000000000000a4b17",
  from: "0x1111111111111111111111111111111111111111",
  pretend: true,
};
let wallet = null;
if (live) {
  if (!env.PRIVATE_KEY || !env.EXECUTOR) {
    console.error("--live needs PRIVATE_KEY (operator key) and EXECUTOR (contract address). See the README.");
    process.exit(1);
  }
  const operator = privateKeyToAccount(env.PRIVATE_KEY);
  wallet = createWalletClient({ account: operator, transport: http(env.RPC_SEND ?? httpUrl) });
  account = { executor: env.EXECUTOR.toLowerCase(), from: operator.address.toLowerCase(), pretend: false };
  if ((await rpc("eth_getCode", [account.executor, "latest"])).length <= 2) {
    console.error(`No contract at ${account.executor} on ${name}. Deploy it first: npm run arb:deploy ${name}`);
    process.exit(1);
  }
}

const bot = new Bot(rpc, chain, account, { minNetUsd });
// Why a trade the bot liked was turned down by the node. In a dry run, also ask
// whether it would have worked on the block the bot was looking at: "ok" means
// someone else took it first, anything else means the bot misjudged the pools.
let current = "latest";
const verdicts = { tooLate: 0, misjudged: 0 };
bot.onReject = (c, why) => {
  const entry = { event: "rejected", why, expectedNetUsd: +c.netUsd.toFixed(4), hops: c.cycle.length, pools: c.cycle.map((h) => h.pool.address) };
  if (env.DEBUG) say(`rejected ($${c.netUsd.toFixed(3)} expected): ${why}`);
  if (live || why.startsWith("pays")) return record(entry);
  rehearse(rpc, account, c.cycle, c.amountIn, { withGas: false, block: current }).then((then) => {
    verdicts[then.error ? "misjudged" : "tooLate"]++;
    record({ ...entry, onOurBlock: then.error ?? "ok" });
  });
};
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
  const past = await fetchLogs(rpc, ALL_TOPICS, head - backfillBlocks, head, chain.logChunk);
  for (const log of past) bot.book.apply(log);
  await bot.onLogs([]); // reads what those pools are and their current state
  bot.stats.blocks = 0;
} catch (error) {
  say("could not read recent history, starting empty:", error.message);
}
const ready = [...bot.book.pools.values()].filter((p) => !p.ignored && !p.early).length;
say(`${live ? "LIVE" : "dry run"}: ${ready} pools known after ${Date.now() - started} ms, min profit $${minNetUsd}`);

// Opportunities being followed: how long does each one stay available?
const open = new Map();
let busy = false; // live: one transaction at a time

async function onBlock(number, logs) {
  const seenAt = Date.now();
  current = "0x" + number.toString(16);
  capture?.block(number, logs);
  const confirmed = await bot.onLogs(logs);
  for (const trade of confirmed) {
    const route = trade.cycle.map((h) => h.pool.address.slice(0, 8) + (h.pool.v3 ? "(v3)" : "(v2)")).join(" > ");
    const entry = {
      block: number,
      key: trade.key,
      base: symbol(trade.base),
      hops: trade.cycle.length,
      netUsd: +trade.netUsd.toFixed(4),
      profitUsd: +trade.profitUsd.toFixed(4),
      gasUsd: +trade.gasUsd.toFixed(4),
      decideMs: Date.now() - seenAt,
    };
    if (!open.has(trade.key)) {
      say(`#${number} +$${entry.netUsd} in ${entry.base} (gas $${entry.gasUsd}) ${route}, decided in ${entry.decideMs} ms`);
      open.set(trade.key, { ...entry, trade, firstSeen: seenAt, lastOk: seenAt });
      record({ event: "found", ...entry });
    }
    if (live && !busy) await send(trade, number);
  }
}

async function send(trade, number) {
  busy = true;
  try {
    const gas = ((trade.gas ?? 400_000n) * 13n) / 10n;
    // Offer part of the expected profit as a tip, to be ordered ahead of rivals.
    const tipWei = BigInt(Math.floor(((trade.netUsd * tipShare) / bot.engine.nativeUsd) * 1e18));
    const tip = tipWei / gas;
    const hash = await wallet.sendTransaction({
      chain: null,
      to: account.executor,
      data: executeData(trade.cycle, trade.amountIn, 0n),
      gas,
      maxPriorityFeePerGas: tip,
      maxFeePerGas: bot.engine.gasPrice * 2n + tip,
    });
    say(`#${number} sent ${hash}`);
    for (let i = 0; i < 60; i++) {
      const receipt = await rpc("eth_getTransactionReceipt", [hash]);
      if (receipt) {
        const ok = receipt.status === "0x1";
        say(`${hash} ${ok ? "SUCCEEDED" : "reverted (someone was faster)"} in block ${Number(receipt.blockNumber)}`);
        record({ event: "sent", hash, ok, block: Number(receipt.blockNumber), expectedNetUsd: trade.netUsd });
        break;
      }
      await new Promise((r) => setTimeout(r, Math.max(200, chain.blockSeconds * 500)));
    }
  } catch (error) {
    say("send failed:", error.shortMessage ?? error.message);
  } finally {
    busy = false;
  }
}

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
      record({ event: "closed", key, block: item.block, netUsd: item.netUsd, lastedMs });
    }
  }, 1000).unref();
}

const summary = () => {
  const s = bot.stats;
  const lost = live ? "" : ` (${verdicts.tooLate} taken by someone faster, ${verdicts.misjudged} misjudged)`;
  say(`${s.blocks} blocks, ${s.logs} events, ${bot.book.pools.size} pools, ${s.candidates} candidates, ${s.confirmed} confirmed, ${s.failed} failed rehearsals${lost}`);
};
setInterval(summary, 60_000).unref();
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    summary();
    record({ event: "stats", ...bot.stats, ...verdicts, pools: bot.book.pools.size, seconds: (Date.now() - started) / 1000 });
    capture?.save(env.ARB_CAPTURE);
    process.exit(0);
  });
}

watchBlocks({
  ws: env.RPC_WS ?? chain.ws,
  rpc,
  topics: ALL_TOPICS,
  logChunk: chain.logChunk,
  onBlock,
  onStatus: (status) => say(status),
});
