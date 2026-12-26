// Checks every chain in arb/chains.mjs against the live network: chain id,
// each base token's symbol and decimals, Multicall3, the log range the node
// accepts, state overrides (needed for dry runs), PancakeSwap Infinity's
// contracts where the chain has them, the event stream, and that
// the places trades would be sent to (sequencers, block builders) are there.
// Run with: npm run check:chains
import { decodeFunctionResult, encodeFunctionData, keccak256, parseAbi, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { bundleRequest } from "../arb/send.mjs";
import { CHAINS } from "../arb/chains.mjs";
import { ALL_TOPICS } from "../arb/events.mjs";
import { artifact, codeFor } from "../arb/executor.mjs";
import { fetchLogs, httpRpc, watchBlocks } from "../arb/node.mjs";

const erc20 = parseAbi(["function symbol() view returns (string)", "function decimals() view returns (uint8)"]);
const PRETEND = "0x00000000000000000000000000000000000a4b17";
const OWNER = "0x1111111111111111111111111111111111111111";
const only = process.argv.slice(2);
const identity = privateKeyToAccount(generatePrivateKey()); // made up for this run: builders want requests signed by some key

async function check(name, chain) {
  const rpc = httpRpc(chain.http, { retries: 1, timeoutMs: 10_000 });
  const problems = [];
  const expect = (ok, what) => ok || problems.push(what);
  try {
    expect(Number(await rpc("eth_chainId")) === chain.id, "wrong chain id");
    for (const [address, token] of Object.entries(chain.bases)) {
      const read = async (functionName) =>
        decodeFunctionResult({
          abi: erc20,
          functionName,
          data: await rpc("eth_call", [{ to: address, data: encodeFunctionData({ abi: erc20, functionName }) }, "latest"]),
        });
      const [symbol, decimals] = await Promise.all([read("symbol"), read("decimals")]);
      expect(decimals === token.decimals, `${token.symbol}: decimals are ${decimals}`);
      // Bridged and renamed tokens differ in punctuation and case (USD₮0, USDC.e, USDbC).
      const plain = (s) => s.toLowerCase().replace(/[^a-z]/g, "").replace("usdt", "usd");
      expect(plain(symbol).startsWith(plain(token.symbol).slice(0, 3)), `${token.symbol}: on chain it is called ${symbol}`);
    }
    expect(address(chain.native) in chain.bases, "the native token is not among the bases");
    const code = await rpc("eth_getCode", ["0xcA11bde05977b3631167028862bE2a173976CA11", "latest"]);
    expect(code.length > 10, "no Multicall3");
    if (chain.infinity) {
      // PancakeSwap Infinity: the pool manager is there, and the Vault it settles with is the one in the settings.
      const vault = await rpc("eth_call", [{ to: chain.infinity.manager, data: "0xfbfa77cf" }, "latest"]).catch(() => ""); // vault()
      expect(vault.slice(-40) === address(chain.infinity.vault).slice(2), "PancakeSwap Infinity: the pool manager does not answer, or names another Vault");
      expect((await rpc("eth_getCode", [chain.infinity.vault, "latest"])).length > 10, "PancakeSwap Infinity: no Vault at that address");
    }
    const head = Number(await rpc("eth_blockNumber"));
    await fetchLogs(rpc, ALL_TOPICS, head - chain.logChunk - 5, head - 5, chain.logChunk).catch((e) => expect(false, "log range refused: " + e.message.slice(0, 80)));
    const owner = await rpc("eth_call", [
      { to: PRETEND, data: encodeFunctionData({ abi: artifact.abi, functionName: "owner" }) },
      "latest",
      { [PRETEND]: { code: codeFor(OWNER) } },
    ]).catch((e) => "refused: " + e.message.slice(0, 60));
    expect(owner.endsWith(OWNER.slice(2)), "state override " + owner.slice(0, 70));
    // Quiet chains can go many seconds without a swap: an accepted subscription is enough.
    const subscribed = await new Promise((resolve) => {
      const stop = watchBlocks({
        ws: chain.ws,
        rpc,
        topics: ALL_TOPICS,
        onBlock: () => {},
        onStatus: (status) => status === "connected" && (stop(), resolve(true)),
      });
      setTimeout(() => (stop(), resolve(false)), 8000);
    });
    expect(subscribed, "the WebSocket did not accept the subscription");
    // Where trades are sent: nothing is sent here, the endpoints only have to be there and
    // speak the method. A sequencer must refuse a transaction that is not one; a block
    // builder must refuse a bundle with nothing in it.
    const refusal = async (url, method, params, headers = {}) => {
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
      const reply = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body, signal: AbortSignal.timeout(10_000) });
      return (await reply.json()).error?.message ?? "";
    };
    if (chain.send) {
      const said = await refusal(chain.send, "eth_sendRawTransaction", ["0x00"]).catch((e) => "no answer: " + e.message);
      expect(/transaction|rlp|decode|invalid/i.test(said) && !said.startsWith("no answer"), `${chain.send} does not take transactions: ${said.slice(0, 60)}`);
    }
    for (const relay of chain.relays ?? []) {
      const { body, headers } = await bundleRequest(relay, "0x00", 1, identity);
      const empty = body.replace('"txs":["0x00"]', '"txs":[]');
      if (headers["X-Flashbots-Signature"]) headers["X-Flashbots-Signature"] = `${identity.address}:${await identity.signMessage({ message: keccak256(toHex(empty)) })}`;
      const said = await fetch(relay.url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: empty, signal: AbortSignal.timeout(10_000) })
        .then(async (reply) => (await reply.json()).error?.message ?? "accepted an empty bundle")
        .catch((e) => "no answer: " + e.message);
      expect(/bundle|txs|params/i.test(said) && !said.startsWith("no answer"), `${relay.url} does not take bundles: ${said.slice(0, 60)}`);
    }
  } catch (error) {
    problems.push(error.message.slice(0, 100));
  }
  console.log(problems.length ? "FAIL" : "ok  ", name.padEnd(10), problems.join("; "));
  return problems.length === 0;
}
const address = (a) => a.toLowerCase();

const results = await Promise.all(
  Object.entries(CHAINS).filter(([name]) => only.length === 0 || only.includes(name)).map(([name, chain]) => check(name, chain)),
);
process.exit(results.every(Boolean) ? 0 : 1);
