// The program itself (arb/run.mjs --live), started as a user would start it,
// against a local chain: it must follow the chain over its WebSocket, find the
// gap a trader opens, send the trade with the operator's key and leave the
// profit with the owner. Once directly, once through a stand-in block builder.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseTransaction, recoverTransactionAddress } from "viem";
import { ABI, KEYS, market, startChain, units } from "./helpers/chain.mjs";

const OWNER = 1;
const OPERATOR = 2;
const RUNNER = fileURLToPath(new URL("../arb/run.mjs", import.meta.url));

let chain, m, W, X, executor, cheap, dear, folder, chainFile;

before(async () => {
  chain = await startChain();
  m = await market(chain);
  W = await m.token("WETH");
  X = await m.token("X");
  executor = await m.executor();
  cheap = await m.v2Pair(W, X, units(100), units(100_000), 0);
  dear = await m.v2Pair(W, X, units(100), units(100_000), 1);
  await m.v2Swap(cheap, W, units(0.01));
  await m.v2Swap(dear, W, units(0.01));
  folder = mkdtempSync(join(tmpdir(), "arb-live-"));
  chainFile = join(folder, "local.json");
  // A chain described in a file, as a user would add one of their own.
  writeFileSync(
    chainFile,
    JSON.stringify({
      name: "local",
      id: 31337,
      http: chain.url,
      ws: chain.url.replace("http", "ws"),
      logChunk: 1000,
      blockSeconds: 1,
      settleMs: 20,
      multicall: m.multicall,
      native: W,
      nativeUsdHint: 2000,
      bases: { [W]: { symbol: "WETH", decimals: 18, stable: false } },
    }),
  );
});
after(() => {
  chain?.stop();
  if (folder) rmSync(folder, { recursive: true, force: true });
});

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

/** Starts the runner live and returns what it prints, a way to wait for a line, and a way to stop it. */
function run(extra = {}) {
  const log = join(folder, `run-${Date.now()}.jsonl`);
  const env = { ...process.env, PRIVATE_KEY: KEYS[OPERATOR], EXECUTOR: executor, MIN_NET_USD: "0.5", ARB_LOG: log, ...extra };
  const child = spawn(process.execPath, [RUNNER, chainFile, "--live"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const until = async (pattern, ms = 20_000) => {
    for (const deadline = Date.now() + ms; Date.now() < deadline; await new Promise((r) => setTimeout(r, 25))) {
      const found = output.match(pattern);
      if (found) return found;
    }
    throw new Error(`the runner never printed ${pattern}. It printed:\n${output}`);
  };
  const stop = () =>
    new Promise((resolve) => {
      child.once("exit", resolve);
      child.kill("SIGINT");
    });
  const events = () => readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  return { until, stop, events, printed: () => output };
}

test("live: finds a gap a trader opens, sends the trade and the owner is paid", async () => {
  const owner = chain.addresses[OWNER];
  const runner = run();
  try {
    await runner.until(/LIVE: 2 pools known/);
    await runner.until(/connected/);
    const had = await balance(W, owner);

    await m.v2Swap(dear, W, units(3)); // a trader moves one pair 6%
    await runner.until(/sent 0x[0-9a-f]{64}: SUCCEEDED/);
    const first = (await balance(W, owner)) - had;
    assert.ok(first > units(0.02), `the owner gained ${first}`);
    assert.equal(await balance(W, executor), 0n);
    assert.equal(await balance(X, executor), 0n);

    // The same pairs again: they are known to be sound, so the trade leaves without waiting for a rehearsal.
    await m.v2Swap(dear, W, units(3));
    await runner.until(/sent 0x[0-9a-f]{64} without rehearsal: SUCCEEDED/);
    assert.ok((await balance(W, owner)) - had > first);
  } finally {
    await runner.stop();
  }
  const sent = runner.events().filter((e) => e.event === "sent");
  assert.equal(sent.length, 2);
  assert.ok(sent.every((e) => e.ok === true));
  assert.deepEqual(sent.map((e) => e.quick), [false, true]);
  assert.match(runner.printed(), /blocks, \d+ events, 2 pools/, "it says what it did when it is stopped");
});

test("live: with block builders configured, the trade goes to them as a private bundle", async () => {
  const bundles = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", async () => {
      const { id, params } = JSON.parse(body);
      bundles.push({ ...params[0], signed: request.headers["x-flashbots-signature"]?.split(":")[0] });
      for (const raw of params[0].txs) {
        const tx = parseTransaction(raw);
        const from = await recoverTransactionAddress({ serializedTransaction: raw });
        const works = await wouldSucceed({ from, to: tx.to, data: tx.data });
        if (works) await chain.rpc("eth_sendRawTransaction", [raw]).catch(() => {}); // the second copy is already in
      }
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ jsonrpc: "2.0", id, result: { bundleHash: "0x" + "00".repeat(32) } }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const owner = chain.addresses[OWNER];
  // A key of its own for talking to builders (anvil's fourth test key).
  const runner = run({ RELAYS: `http://127.0.0.1:${server.address().port}`, RELAY_KEY: KEYS[3], TIP_SHARE: "0.7", QUICK: "0" });
  try {
    await runner.until(/LIVE: 2 pools known/);
    await runner.until(/private bundles to 1 block builders, offering 70% of the profit/);
    await runner.until(/connected/);
    const had = await balance(W, owner);
    await m.v2Swap(dear, W, units(3));
    await runner.until(/sent 0x[0-9a-f]{64}: SUCCEEDED/);
    assert.ok((await balance(W, owner)) - had > units(0.02));
    assert.equal(bundles.length, 2, "offered for the next two blocks");
    assert.ok(bundles.every((b) => b.signed?.toLowerCase() === chain.addresses[3]), "signed with the key kept for the builders");
  } finally {
    await runner.stop();
    server.close();
  }
});
