// Sending trades in private to block builders (arb/send.mjs), end to end on a
// local chain, with a stand-in builder that behaves like the real ones: it takes
// bundles over HTTP and includes a transaction only if it does not revert.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { keccak256, parseTransaction, recoverMessageAddress, recoverTransactionAddress, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { Bot } from "../arb/bot.mjs";
import { ALL_TOPICS } from "../arb/events.mjs";
import { executeData } from "../arb/executor.mjs";
import { operatorOf, sendTrade } from "../arb/send.mjs";
import { ABI, logsByBlock, market, startChain, units } from "./helpers/chain.mjs";

const OWNER = 1;
const OPERATOR = 2;

let chain, m, W, executor;

before(async () => {
  chain = await startChain();
  m = await market(chain);
  W = await m.token("WETH");
  executor = await m.executor();
});
after(() => chain?.stop());

const balance = (token, holder) => chain.read(token, ABI.token, "balanceOf", [holder]);

/** What a builder checks before including a transaction. Only a revert counts as a no: a hiccup of the local node is asked again. */
async function wouldSucceed(call) {
  for (let tries = 0; ; tries++) {
    try {
      await chain.rpc("eth_call", [call, "latest"]);
      return true;
    } catch (error) {
      if (/revert/i.test(error.message) || tries === 3) return false;
    }
  }
}
const blockNumber = async () => Number(await chain.client.getBlockNumber());
const funds = (wallet) => chain.client.getBalance({ address: chain.addresses[wallet] });
const count = (wallet) => chain.client.getTransactionCount({ address: chain.addresses[wallet] });

async function builder() {
  const bundles = [];
  const included = new Set();
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", async () => {
      const { id, method, params } = JSON.parse(body);
      const [bundle] = params;
      const signature = request.headers["x-flashbots-signature"];
      const signer = signature && (await recoverMessageAddress({ message: keccak256(toHex(body)), signature: signature.split(":")[1] }));
      bundles.push({ method, bundle, claimed: signature?.split(":")[0], signer });
      for (const raw of bundle.txs) {
        const tx = parseTransaction(raw);
        const from = await recoverTransactionAddress({ serializedTransaction: raw });
        const works = await wouldSucceed({ from, to: tx.to, data: tx.data });
        if (works && !included.has(raw)) {
          included.add(raw);
          await chain.rpc("eth_sendRawTransaction", [raw]);
        }
      }
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ jsonrpc: "2.0", id, result: { bundleHash: keccak256(toHex(body)) } }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, bundles, stop: () => server.close() };
}

/** A 5% gap between two fresh pairs, found and rehearsed by the bot. */
async function gap() {
  const start = await blockNumber();
  const X = await m.token("X");
  const cheap = await m.v2Pair(W, X, units(100), units(100_000), 0);
  const dear = await m.v2Pair(W, X, units(100), units(105_000), 1);
  await m.v2Swap(cheap, W, units(0.01));
  await m.v2Swap(dear, W, units(0.01));
  const settings = { native: W, nativeUsdHint: 2000, bases: { [W]: { symbol: "WETH", decimals: 18, stable: false } } };
  const bot = new Bot(chain.rpc, settings, { executor, from: chain.addresses[OPERATOR], pretend: false }, { multicall: m.multicall });
  bot.engine.gasPrice = 1_000_000_000n;
  let confirmed = [];
  for (const logs of await logsByBlock(chain, ALL_TOPICS, start)) confirmed = await bot.onLogs(logs);
  assert.equal(confirmed.length, 1);
  return { trade: confirmed[0], block: await blockNumber(), how: { gasPrice: bot.engine.gasPrice, nativeUsd: bot.engine.nativeUsd }, usd: (wei) => (Number(wei) / 1e18) * bot.engine.nativeUsd };
}

const operatorWith = (relays, identity) => operatorOf({ account: chain.wallets[OPERATOR].account, rpc: chain.rpc, executor, relays, identity });

test("a winning trade is included, with part of the profit offered to the builder", async () => {
  const relay = await builder();
  try {
    const { trade, block, how, usd } = await gap();
    const identity = privateKeyToAccount(generatePrivateKey());
    const operator = operatorWith([{ url: relay.url, style: "flashbots" }], identity);
    const owner = chain.addresses[OWNER];
    const had = await balance(W, owner);

    const sent = await sendTrade(operator, trade, { ...how, tipShare: 0.7, block, waitMs: 20 });
    assert.equal(sent.ok, true);
    assert.deepEqual(sent.relays, [relay.url]);
    assert.equal((await balance(W, owner)) - had, trade.profit);

    const hex = (n) => "0x" + n.toString(16);
    assert.deepEqual(relay.bundles.map((b) => b.bundle.blockNumber), [hex(block + 1), hex(block + 2)], "offered for the next two blocks");
    assert.ok(relay.bundles.every((b) => b.method === "eth_sendBundle" && b.bundle.txs.length === 1));
    assert.ok(relay.bundles.every((b) => b.signer === identity.address && b.claimed === identity.address), "each request is signed by the identity key, not the operator's");
    const transaction = await chain.client.getTransaction({ hash: sent.hash });
    // The tip is offered per unit of gas, worked out on the gas of the rehearsal. A V2 pair writes
    // its price history the first time it trades in a new second, which the rehearsal (run on the
    // block before) does not see: the trade can use some 44,000 gas more, and pay that much more tip.
    const offeredUsd = usd(transaction.maxPriorityFeePerGas * trade.gas);
    assert.ok(offeredUsd > trade.netUsd * 0.5 && offeredUsd <= trade.netUsd * 0.7 + 1e-9, `the tip offered ($${offeredUsd.toFixed(4)}) is the agreed share of $${trade.netUsd.toFixed(4)}`);
    const paidUsd = usd(transaction.maxPriorityFeePerGas * sent.gasUsed);
    assert.ok(paidUsd <= offeredUsd * 1.25, `and what was paid ($${paidUsd.toFixed(4)}) is close to it (rehearsed with ${trade.gas} gas, used ${sent.gasUsed})`);
  } finally {
    relay.stop();
  }
});

test("a trade that lost the race is never included and costs nothing", async () => {
  const relay = await builder();
  try {
    const { trade, block, how } = await gap();
    await chain.send(OPERATOR, { to: executor, data: executeData(trade.cycle, trade.amountIn, 0n) }); // somebody takes it first
    const operator = operatorWith([{ url: relay.url, style: "flashbots" }]);
    const [hadFunds, hadCount] = [await funds(OPERATOR), await count(OPERATOR)];

    const sent = await sendTrade(operator, trade, { ...how, tipShare: 0.7, block, waitMs: 10, tries: 4 });
    assert.equal(sent.ok, false);
    assert.equal(sent.missed, true);
    assert.equal(relay.bundles.length, 2, "the builder was offered it");
    assert.equal(await funds(OPERATOR), hadFunds, "not a wei of gas was spent");
    assert.equal(await count(OPERATOR), hadCount);

    // The operator's next transaction still goes through: its count was not thrown off.
    const next = await gap();
    const again = await sendTrade(operator, next.trade, { ...next.how, block: next.block, waitMs: 20 });
    assert.equal(again.ok, true, JSON.stringify(again, (k, v) => (typeof v === "bigint" ? String(v) : v)));
  } finally {
    relay.stop();
  }
});

test("speaks to BSC builders their way, and reports when none takes the bundle", async () => {
  const relay = await builder();
  try {
    const { trade, block, how } = await gap();
    const nobody = { url: "http://127.0.0.1:9", style: "bsc" };
    await assert.rejects(sendTrade(operatorWith([nobody]), trade, { ...how, block, waitMs: 20 }), /no builder accepted the bundle/);

    const sent = await sendTrade(operatorWith([nobody, { url: relay.url, style: "bsc" }]), trade, { ...how, block, waitMs: 20 });
    assert.equal(sent.ok, true, `one builder out of reach does not stop the others (${JSON.stringify(sent, (k, v) => (typeof v === "bigint" ? String(v) : v))})`);
    assert.deepEqual(sent.relays, [relay.url]);
    assert.equal(relay.bundles.length, 1);
    assert.equal(relay.bundles[0].bundle.maxBlockNumber, block + 2, "good until two blocks from now");
    assert.equal(relay.bundles[0].signer, undefined, "no signature header");
  } finally {
    relay.stop();
  }
});
