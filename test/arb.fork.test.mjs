// The same end-to-end check as arb.e2e.test.mjs, but on local copies of the
// real chains: real WETH, USDC and USDT, real Uniswap, PancakeSwap and
// Aerodrome pools. A trader moves one pool's price away from the other's,
// and the bot must find the gap, rehearse it and collect it.
//
// Needs the network, so it only runs when asked:
//   npm run test:fork                    every chain below
//   FORK=base,bsc node --test test/      chosen chains
//   FORK_RPC_BASE=https://...            a node of your own for a chain
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { parseAbi } from "viem";
import { Bot } from "../arb/bot.mjs";
import { CHAINS } from "../arb/chains.mjs";
import { ALL_TOPICS } from "../arb/events.mjs";
import { attemptData, executeData, outlook } from "../arb/executor.mjs";
import { ABI, contracts, logsByBlock, startChain } from "./helpers/chain.mjs";

const wanted = (process.env.FORK ?? "").split(",").filter(Boolean);

// Per chain, two pools on the same pair: one V2 style (with its fee in millionths), one V3 style.
const MARKETS = {
  ethereum: [
    { name: "Uniswap V2 and V3, WETH/USDC", v2: "0xb4e16d0168e52d35cacd2c6185b44281ec28c9dc", v3: "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640", v2Fee: 3000n },
    { name: "Uniswap V2 and V3, WETH/USDT", v2: "0x0d4a11d5eeaac28ec3f61d100daf4d40471f1852", v3: "0x4e68ccd3e89f51c3074ca5072bbac773960dfa36", v2Fee: 3000n },
  ],
  bsc: [
    { name: "PancakeSwap V2 and V3, WBNB/USDT", v2: "0x16b9a82891338f9ba80e2d6970fdda79d1eb0dae", v3: "0x172fcd41e0913e95784454622d1c3724f546f849", v2Fee: 2500n },
  ],
  base: [
    { name: "Aerodrome V2 and Uniswap V3, WETH/USDC", v2: "0xcdac0d6c6c59727a65f871236188350531885c43", v3: "0xd0b53d9277642d899df5c87a3966a349a798f224", v2Fee: 3000n },
    { name: "Aerodrome V2 and Slipstream, WETH/USDC", v2: "0xcdac0d6c6c59727a65f871236188350531885c43", v3: "0xb2cc224c1c9fee385f8ad6a55b4d94e92359dc59", v2Fee: 3000n },
  ],
};

const pairAbi = parseAbi([
  "function getReserves() view returns (uint256, uint256, uint256)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function swap(uint256, uint256, address, bytes)",
]);
const OWNER = 1;
const OPERATOR = 2;
const MILLION = 1_000_000n;

// Public nodes that let a chain be copied (they answer questions about its state quickly enough).
const COPY_FROM = {
  ethereum: "https://eth.drpc.org",
  bsc: "https://bsc-dataseed.bnbchain.org",
  base: "https://mainnet.base.org",
};

for (const [name, markets] of Object.entries(MARKETS)) {
  const skip = wanted.includes("all") || wanted.includes(name) ? false : `set FORK=${name} or run npm run test:fork`;

  describe(`on a copy of ${name}`, { skip }, () => {
    const settings = CHAINS[name];
    const native = settings.native;
    let chain, executor;
    const balance = (token, holder) => chain.read(token, ABI.token, "balanceOf", [holder]);

    const setUp = async () => {
      if (chain) return;
      chain = await startChain({ forkUrl: process.env[`FORK_RPC_${name.toUpperCase()}`] ?? COPY_FROM[name] });
      executor = await chain.deploy(contracts().executor, [chain.addresses[OWNER], chain.addresses[OPERATOR]]);
      // Give the trader plenty of the wrapped native coin (sending coins to the wrapper wraps them).
      await chain.rpc("anvil_setBalance", [chain.addresses[0], "0x" + (10n ** 24n).toString(16)]);
      await chain.send(0, { to: native, value: 5n * 10n ** 23n });
    };
    after(() => chain?.stop());

    /** A trader sells the wrapped native coin into the V2 pair, 1.5% of what the pair holds. */
    const traderSells = async ({ v2, v2Fee }) => {
      const [reserve0, reserve1] = await chain.read(v2, pairAbi, "getReserves");
      const token0 = (await chain.read(v2, pairAbi, "token0")).toLowerCase();
      const token1 = (await chain.read(v2, pairAbi, "token1")).toLowerCase();
      const nativeIs0 = token0 === native;
      const [reserveIn, reserveOut] = nativeIs0 ? [reserve0, reserve1] : [reserve1, reserve0];
      const amount = (reserveIn * 15n) / 1000n;
      const kept = amount * (MILLION - v2Fee);
      const out = (kept * reserveOut) / (reserveIn * MILLION + kept);
      await chain.write(0, native, ABI.token, "transfer", [v2, amount]);
      await chain.write(0, v2, pairAbi, "swap", [nativeIs0 ? 0n : out, nativeIs0 ? out : 0n, chain.addresses[0], "0x"]);
      const quote = nativeIs0 ? token1 : token0;
      const nativeUsd = Number(reserveOut) / 10 ** settings.bases[quote].decimals / (Number(reserveIn) / 1e18);
      return { quote, nativeUsd };
    };

    for (const market of markets) {
      // Starting from the native coin the V3 pool lends; starting from the stablecoin the V2 pair does.
      // Each test moves the price again, so the second one meets the market the first one left.
      for (const lender of ["V3", "V2"]) {
        test(`${market.name}: borrowing from the ${lender} pool`, async () => {
          await setUp();
          const start = Number(await chain.client.getBlockNumber());
          const { quote, nativeUsd } = await traderSells(market);
          const base = lender === "V3" ? native : quote;

          const account = { executor, from: chain.addresses[OPERATOR], pretend: false };
          const only = { ...settings, bases: { [base]: settings.bases[base] }, nativeUsdHint: nativeUsd };
          const bot = new Bot(chain.rpc, only, account, { minNetUsd: 0.01 });
          bot.engine.gasPrice = BigInt(await chain.rpc("eth_gasPrice"));
          await bot.learn([market.v2, market.v3]); // as the bot does at start-up
          const refusals = [];
          bot.onReject = (candidate, why) => refusals.push(why);
          let confirmed = [];
          const ours = new Set([market.v2, market.v3]);
          for (const logs of await logsByBlock(chain, ALL_TOPICS, start + 1)) {
            const found = await bot.onLogs(logs.filter((log) => ours.has(log.address.toLowerCase())));
            if (found.length) confirmed = found;
          }
          assert.equal(confirmed.length, 1, `the bot sees the gap between the two pools (refusals: ${refusals.join("; ") || "none"}; ${JSON.stringify(bot.stats)})`);
          const trade = confirmed[0];
          assert.equal(trade.cycle[0].pool.address, lender === "V3" ? market.v3 : market.v2);
          assert.ok(trade.netUsd > 0.01, "the trade pays for its gas");
          assert.equal(trade.profit, trade.predicted, "the bot's own math matches the real pools to the last unit");

          // What the contract itself makes of these real pools, read on the spot.
          const seen = await outlook(chain.rpc, account, trade.cycle, trade.amountIn);
          assert.ok(seen.gain * 100n > trade.profit * 95n && seen.gain * 100n < trade.profit * 105n, `the contract's own forecast (${seen.gain}) is within 5% of the exact profit (${trade.profit})`);

          const owner = chain.addresses[OWNER];
          const had = await balance(base, owner);
          let receipt;
          let extra = "";
          if (lender === "V3") {
            // As a bundle sent to a block builder would run it.
            receipt = await chain.send(OPERATOR, { to: executor, data: executeData(trade.cycle, trade.amountIn, 0n) });
            assert.equal((await balance(base, owner)) - had, trade.profit, "the owner receives exactly the rehearsed profit");
          } else {
            // As live mode sends it everywhere else: the contract decides when it runs.
            receipt = await chain.send(OPERATOR, { to: executor, data: attemptData(trade.cycle, trade.amountIn, 0n) });
            const gained = (await balance(base, owner)) - had;
            assert.ok(gained * 1000n >= trade.profit * 999n && gained <= trade.profit + 1000n, `the owner receives the rehearsed profit (${gained} of ${trade.profit})`);
            // Told not to bother for less than a hundredth of that (in real use: for less than its gas).
            const late = await chain.send(OPERATOR, { to: executor, data: attemptData(trade.cycle, trade.amountIn, trade.profit / 100n) });
            assert.equal((await balance(base, owner)) - had, gained, "a second look finds nothing left and takes nothing");
            assert.ok(late.gasUsed < 80_000n, `and costs ${late.gasUsed} gas`);
            extra = `, a look that finds nothing ${late.gasUsed} gas`;
          }
          assert.equal(await balance(native, executor), 0n, "the contract keeps nothing");
          assert.equal(await balance(quote, executor), 0n, "the contract keeps nothing");
          console.log(`    ${name}, ${market.name}: $${trade.profitUsd.toFixed(2)} in ${settings.bases[base].symbol}, ${receipt.gasUsed} gas${extra}`);
        });
      }
    }
  });
}
