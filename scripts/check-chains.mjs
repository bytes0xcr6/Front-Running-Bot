// Checks every chain in arb/chains.mjs against the live network: chain id,
// each base token's symbol and decimals, Multicall3, the log range the node
// accepts, state overrides (needed for dry runs) and the event stream.
// Run with: npm run check:chains
import { decodeFunctionResult, encodeFunctionData, parseAbi } from "viem";
import { CHAINS } from "../arb/chains.mjs";
import { ALL_TOPICS } from "../arb/events.mjs";
import { artifact, codeFor } from "../arb/executor.mjs";
import { fetchLogs, httpRpc, watchBlocks } from "../arb/node.mjs";

const erc20 = parseAbi(["function symbol() view returns (string)", "function decimals() view returns (uint8)"]);
const PRETEND = "0x00000000000000000000000000000000000a4b17";
const OWNER = "0x1111111111111111111111111111111111111111";
const only = process.argv.slice(2);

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
