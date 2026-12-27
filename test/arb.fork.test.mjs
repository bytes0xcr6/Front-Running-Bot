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
    { name: "Aerodrome V2 and Slipstream, WETH/USDC", v2: "0xcdac0d6c6c59727a65f871236188350531885c43", v3: "0xb2cc224c1c9fee385f8ad6a55b4d94e92359dc59", v2Fee: 3000n, feeMoves: true },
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

    // A pool that sets its fee again in each block (Slipstream) can pay a hair more or less than the rehearsal did.
    const near = (gained, rehearsed) => gained * 1000n >= rehearsed * 995n && gained * 1000n <= rehearsed * 1005n;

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
            const gained = (await balance(base, owner)) - had;
            if (market.feeMoves) assert.ok(near(gained, trade.profit), `the owner receives the rehearsed profit (${gained} of ${trade.profit})`);
            else assert.equal(gained, trade.profit, "the owner receives exactly the rehearsed profit");
          } else {
            // As live mode sends it everywhere else: the contract decides when it runs.
            receipt = await chain.send(OPERATOR, { to: executor, data: attemptData(trade.cycle, trade.amountIn, 0n) });
            const gained = (await balance(base, owner)) - had;
            const asRehearsed = market.feeMoves ? near(gained, trade.profit) : gained * 1000n >= trade.profit * 999n && gained <= trade.profit + 1000n;
            assert.ok(asRehearsed, `the owner receives the rehearsed profit (${gained} of ${trade.profit})`);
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

// ---- Uniswap V4, on the real PoolManagers ----
// Each market is a real V4 pool that holds ETH itself, and another real pool on the same pair.
// A trader sells ETH into the first one; the bot must find the gap, and collect exactly what it predicted.
const NO_HOOK = "0x0000000000000000000000000000000000000000";
const V4_MARKETS = {
  ethereum: [
    { name: "V4 ETH/USDC 0.05% and V3 WETH/USDC", v4: "0x21c67e77068de97969ba93d4aab21826d33ca12bb9f565d8496e8fda8a82ca27", other: "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640" },
    { name: "V4 ETH/USDC 0.05% and V4 ETH/USDC 0.3%", v4: "0x21c67e77068de97969ba93d4aab21826d33ca12bb9f565d8496e8fda8a82ca27", other: "0xdce6394339af00981949f5f3baf27e3610c76326a700af57e4b3e3ae4977f78d" },
    { name: "V4 ETH/USDC 0.05% and V4 WETH/USDC 0.05%", v4: "0x21c67e77068de97969ba93d4aab21826d33ca12bb9f565d8496e8fda8a82ca27", other: "0x4f88f7c99022eace4740c6898f59ce6a2e798a1e64ce54589720b7153eb224a7" },
    { name: "V4 ETH/USDT 0.05% and V2 WETH/USDT", v4: "0x72331fcb696b0151904c03584b66dc8365bc63f8a144d89a773384e3a579ca73", other: "0x0d4a11d5eeaac28ec3f61d100daf4d40471f1852", v2Fee: 3000n },
  ],
  base: [
    { name: "V4 ETH/USDC 0.3% and V3 WETH/USDC", v4: "0xe070797535b13431808f8fc81fdbe7b41362960ed0b55bc2b6117c49c51b7eb9", other: "0xd0b53d9277642d899df5c87a3966a349a798f224" },
    { name: "V4 ETH/USDC 0.3% and V4 WETH/USDC 0.3%", v4: "0xe070797535b13431808f8fc81fdbe7b41362960ed0b55bc2b6117c49c51b7eb9", other: "0x1d8c55f347727c0fb4f5e1b65cdb93639e0c7102580a7d345e1144cd5a718f54" },
  ],
  unichain: [
    { name: "V4 ETH/USDC 0.05% and V4 ETH/USDC 0.3%", v4: "0x3258f413c7a88cda2fa8709a589d221a80f6574f63df5a5b6774485d8acc39d9", other: "0x25939956ef14a098d95051d86c75890cfd623a9eeba055e46d8dd9135980b37c" },
  ],
};
const V4_COPY_FROM = { ...COPY_FROM, unichain: "https://mainnet.unichain.org" };

for (const [name, markets] of Object.entries(V4_MARKETS)) {
  const skip = wanted.includes("all") || wanted.includes(name) ? false : `set FORK=${name} or run npm run test:fork`;

  describe(`Uniswap V4 on a copy of ${name}`, { skip }, () => {
    const settings = CHAINS[name];
    const native = settings.native;
    let chain, executor, helper;
    const balance = (token, holder) => chain.read(token, ABI.token, "balanceOf", [holder]);

    const setUp = async () => {
      if (chain) return;
      chain = await startChain({ forkUrl: process.env[`FORK_RPC_${name.toUpperCase()}`] ?? V4_COPY_FROM[name] });
      executor = await chain.deploy(contracts().executor, [chain.addresses[OWNER], chain.addresses[OPERATOR]]);
      // The trader: a contract that swaps on the PoolManager, with plenty of ETH to sell.
      helper = await chain.deploy(contracts().v4Helper, [settings.v4.manager]);
      await chain.rpc("anvil_setBalance", [helper, "0x" + (10n ** 24n).toString(16)]);
    };
    after(() => chain?.stop());

    const smallTrade = async (pair, fee) => {
      const [reserve0, reserve1] = await chain.read(pair, pairAbi, "getReserves");
      const nativeIs0 = (await chain.read(pair, pairAbi, "token0")).toLowerCase() === native;
      const [reserveIn, reserveOut] = nativeIs0 ? [reserve0, reserve1] : [reserve1, reserve0];
      const amount = 10n ** 16n;
      const kept = amount * (MILLION - fee);
      const out = (kept * reserveOut) / (reserveIn * MILLION + kept);
      await chain.send(0, { to: native, value: amount }); // wraps it
      await chain.write(0, native, ABI.token, "transfer", [pair, amount]);
      await chain.write(0, pair, pairAbi, "swap", [nativeIs0 ? 0n : out, nativeIs0 ? out : 0n, chain.addresses[0], "0x"]);
    };

    for (const market of markets) {
      for (const start of ["the wrapped coin", "the stablecoin"]) {
        test(`${market.name}: starting from ${start}`, async () => {
          await setUp();
          const account = { executor, from: chain.addresses[OPERATOR], pretend: false };
          // What the bot makes of the V4 pool, before anything moves: its price says what ETH is worth.
          const scout = new Bot(chain.rpc, settings, account, {});
          const [pool] = await scout.learn([market.v4]);
          assert.ok(pool?.v4 && pool.native, "the bot can trade this V4 pool");
          const quote = pool.token1;
          const nativeUsd = (Number(pool.sqrtPrice) / 2 ** 96) ** 2 * 10 ** (18 - settings.bases[quote].decimals);
          assert.ok(nativeUsd > 100 && nativeUsd < 100_000, `ETH at $${nativeUsd}`);

          // The trader sells enough ETH to move this pool's price by about 1.5%.
          const from = Number(await chain.client.getBlockNumber());
          const amount = (pool.liquidity * 2n ** 96n * 76n) / (pool.sqrtPrice * 10_000n);
          const key = { currency0: NO_HOOK, currency1: quote, fee: Number(pool.keyFee), tickSpacing: pool.spacing, hooks: pool.hooks };
          await chain.write(0, helper, contracts().v4Helper.abi, "swap", [key, true, amount]);
          // A V2 pair says what it charges only when somebody trades on it: a small trade there.
          if (market.v2Fee) await smallTrade(market.other, market.v2Fee);

          const base = start === "the wrapped coin" ? native : quote;
          const only = { ...settings, bases: { [base]: settings.bases[base] }, nativeUsdHint: nativeUsd };
          const bot = new Bot(chain.rpc, only, account, { minNetUsd: 0.01 });
          bot.engine.gasPrice = BigInt(await chain.rpc("eth_gasPrice"));
          await bot.learn([market.v4, market.other]);
          const refusals = [];
          bot.onReject = (candidate, why) => refusals.push(why);
          let confirmed = [];
          const ours = new Set([settings.v4.manager, market.other]);
          for (const logs of await logsByBlock(chain, ALL_TOPICS, from + 1)) {
            const found = await bot.onLogs(logs.filter((log) => ours.has(log.address.toLowerCase())));
            if (found.length) confirmed = found;
          }
          assert.equal(confirmed.length, 1, `the bot sees the gap between the two pools (refusals: ${refusals.join("; ") || "none"}; ${JSON.stringify(bot.stats)})`);
          const trade = confirmed[0];
          assert.ok(trade.netUsd > 0.01, "the trade pays for its gas");
          assert.equal(trade.profit, trade.predicted, "the bot's own math matches the real pools to the last unit");

          // The contract's own forecast takes each pool as one curve, and undoing a 1.5% move in a
          // pool of 0.05% crosses a dozen ticks: near the exact figure, not on it. It only decides
          // whether to try; what the trade must leave is checked on the real pools afterwards.
          const seen = await outlook(chain.rpc, account, trade.cycle, trade.amountIn);
          assert.ok(seen.gain * 100n > trade.profit * 70n && seen.gain * 100n < trade.profit * 130n, `the contract's own forecast (${seen.gain}) is within 30% of the exact profit (${trade.profit})`);

          const owner = chain.addresses[OWNER];
          const had = await balance(base, owner);
          let receipt;
          let extra = "";
          if (start === "the wrapped coin") {
            receipt = await chain.send(OPERATOR, { to: executor, data: executeData(trade.cycle, trade.amountIn, 0n) });
            assert.equal((await balance(base, owner)) - had, trade.profit, "the owner receives exactly the rehearsed profit");
          } else {
            receipt = await chain.send(OPERATOR, { to: executor, data: attemptData(trade.cycle, trade.amountIn, 0n) });
            const gained = (await balance(base, owner)) - had;
            assert.ok(gained * 1000n >= trade.profit * 990n && gained <= trade.profit + 1000n, `the owner receives the rehearsed profit (${gained} of ${trade.profit})`);
            // The contract sized that trade itself, taking each pool as one curve: across many
            // ticks it can stop a little short, and a second look then picks up the crumbs.
            const late = await chain.send(OPERATOR, { to: executor, data: attemptData(trade.cycle, trade.amountIn, trade.profit / 100n) });
            const crumbs = (await balance(base, owner)) - had - gained;
            assert.ok(crumbs * 20n <= gained, `a second look finds little or nothing left (${crumbs} after ${gained})`);
            if (crumbs === 0n) assert.ok(late.gasUsed < 80_000n, `and costs ${late.gasUsed} gas`);
            extra = crumbs === 0n ? `, a look that finds nothing ${late.gasUsed} gas` : `, a second look took ${((Number(crumbs) / Number(gained)) * 100).toFixed(1)}% more`;
          }
          assert.equal(await balance(native, executor), 0n, "the contract keeps nothing");
          assert.equal(await balance(quote, executor), 0n, "the contract keeps nothing");
          assert.equal(await chain.client.getBalance({ address: executor }), 0n, "the contract keeps no coins");
          const order = trade.cycle.map(({ pool: p }) => (p.v4 ? (p.native ? "V4(ETH)" : "V4") : p.v3 ? "V3" : "V2")).join(" > ");
          console.log(`    ${name}, ${market.name}: $${trade.profitUsd.toFixed(2)} in ${settings.bases[base].symbol}, ${order}, ${receipt.gasUsed} gas${extra}`);
        });
      }
    }
  });
}

// ---- Algebra and PancakeSwap Infinity, on the real pools ----
// In each market a trader sells the chain's coin into the first pool, a real Algebra or
// Infinity pool, and the bot must find the gap with the other pool and collect it.
const DEX_MARKETS = {
  polygon: [
    { name: "QuickSwap V3 (Algebra, first version) and Uniswap V3, WPOL/USDT", moved: "0x5b41eedcfc8e0ae47493d4945aa1ae4fe05430ff", other: "0x9b08288c3be4f62bbf8d1c20ac9c5e6f9467d8b7" },
    { name: "QuickSwap V3 (Algebra, first version) and Uniswap V3, WPOL/WETH", moved: "0x479e1b71a702a595e19b6d5932cd5c863ab57ee0", other: "0x86f1d8390222a3691c28938ec7404a1661e618e0" },
  ],
  arbitrum: [
    { name: "Camelot (Algebra, a fee for each direction) and Uniswap V3, WETH/USDC", moved: "0xb1026b8e7276e7ac75410f1fcbbe21796e8f7526", other: "0xc6962004f452be9203591991d15f6b388e09e8d0" },
  ],
  bsc: [
    { name: "PancakeSwap Infinity BNB/USDT and PancakeSwap V3 WBNB/USDT", moved: "0xd37aa0f0d66ad670279f6b89325c88bdff17d0265144762fb01f54fca9779944", other: "0x172fcd41e0913e95784454622d1c3724f546f849" },
  ],
  base: [
    // On Base, Infinity's deepest pool with the coin is ETH/cbBTC (its ETH/USDC pools hold a few thousand dollars).
    { name: "PancakeSwap Infinity ETH/cbBTC and Uniswap V3 WETH/cbBTC", moved: "0x25424bf60fbb8b43bdf2efee7bb9b89b1ff991f0256f8e1e5206fd23cd6fe2db", other: "0x7aea2e8a3843516afa07293a10ac8e49906dabd1" },
    // Both pools live inside a house that keeps the accounts, and not the same one: the Vault is opened inside the PoolManager, or the other way round.
    { name: "PancakeSwap Infinity ETH/cbBTC and Uniswap V4 ETH/cbBTC", moved: "0x25424bf60fbb8b43bdf2efee7bb9b89b1ff991f0256f8e1e5206fd23cd6fe2db", other: "0x2fbe93bf7177596c5d04675bdcef7bacaf98bd954dc26829fcda39f122239459" },
  ],
};
// Where the other token is not a dollar: a pool of the chain's coin against a dollar token, to know what the coin is worth.
const PRICED_BY = { polygon: "0x9b08288c3be4f62bbf8d1c20ac9c5e6f9467d8b7", base: "0xd0b53d9277642d899df5c87a3966a349a798f224" };
const DEX_COPY_FROM = { ...COPY_FROM, polygon: "https://polygon-bor-rpc.publicnode.com", arbitrum: "https://arb1.arbitrum.io/rpc" };

for (const [name, markets] of Object.entries(DEX_MARKETS)) {
  const skip = wanted.includes("all") || wanted.includes(name) ? false : `set FORK=${name} or run npm run test:fork`;

  describe(`Algebra and PancakeSwap Infinity on a copy of ${name}`, { skip }, () => {
    const settings = CHAINS[name];
    const native = settings.native;
    let chain, executor, algebraTrader, infinityTrader;
    const balance = (token, holder) => chain.read(token, ABI.token, "balanceOf", [holder]);

    const setUp = async () => {
      if (chain) return;
      chain = await startChain({ forkUrl: process.env[`FORK_RPC_${name.toUpperCase()}`] ?? DEX_COPY_FROM[name] });
      executor = await chain.deploy(contracts().executor, [chain.addresses[OWNER], chain.addresses[OPERATOR]]);
      // The traders: contracts that swap on the pools, with plenty of the chain's coin to sell.
      await chain.rpc("anvil_setBalance", [chain.addresses[0], "0x" + (10n ** 25n).toString(16)]);
      algebraTrader = await chain.deploy(contracts().algebraHelper);
      await chain.send(0, { to: native, value: 4n * 10n ** 24n }); // wraps it
      await chain.write(0, native, ABI.token, "transfer", [algebraTrader, 4n * 10n ** 24n]);
      if (settings.infinity) {
        infinityTrader = await chain.deploy(contracts().infinityHelper, [settings.infinity.vault, settings.infinity.manager]);
        await chain.rpc("anvil_setBalance", [infinityTrader, "0x" + (10n ** 25n).toString(16)]);
      }
    };
    after(() => chain?.stop());

    for (const market of markets) {
      test(market.name, async () => {
        await setUp();
        const account = { executor, from: chain.addresses[OPERATOR], pretend: false };
        // What the bot makes of the pool, before anything moves.
        const scout = new Bot(chain.rpc, settings, account, {});
        const [pool] = await scout.learn([market.moved]);
        assert.ok(pool?.algebra || pool?.infinity, "the bot can trade this pool");
        const nativeIs0 = pool.token0 === native;
        const quote = nativeIs0 ? pool.token1 : pool.token0;
        // What the coin is worth: from this pool when it trades the coin against a dollar token, else from one that does.
        const [priced] = settings.bases[quote]?.stable ? [pool] : await scout.learn([PRICED_BY[name]]);
        const dollar = priced.token0 === native ? priced.token1 : priced.token0;
        assert.ok(settings.bases[dollar]?.stable, "priced against a dollar token");
        const price = (Number(priced.sqrtPrice) / 2 ** 96) ** 2;
        const nativeUsd = (priced.token0 === native ? price : 1 / price) * 10 ** (18 - settings.bases[dollar].decimals);
        assert.ok(nativeUsd > 0.01 && nativeUsd < 100_000, `the coin at $${nativeUsd}`);

        // The trader sells enough of the coin to move this pool's price by about 1.5%.
        const from = Number(await chain.client.getBlockNumber());
        const amount = nativeIs0 ? (pool.liquidity * 2n ** 96n * 76n) / (pool.sqrtPrice * 10_000n) : (pool.liquidity * pool.sqrtPrice * 76n) / (2n ** 96n * 10_000n);
        if (pool.infinity) {
          assert.ok(pool.native, "this market's Infinity pool holds the coin itself");
          const key = { currency0: NO_HOOK, currency1: quote, hooks: pool.hooks, poolManager: pool.manager, fee: Number(pool.keyFee), parameters: pool.parameters };
          await chain.write(0, infinityTrader, contracts().infinityHelper.abi, "swap", [key, true, amount]);
        } else {
          await chain.write(0, algebraTrader, contracts().algebraHelper.abi, "swap", [market.moved, nativeIs0, amount]);
        }

        const only = { ...settings, bases: { [native]: settings.bases[native] }, nativeUsdHint: nativeUsd };
        const bot = new Bot(chain.rpc, only, account, { minNetUsd: 0.01 });
        bot.engine.gasPrice = BigInt(await chain.rpc("eth_gasPrice"));
        await bot.learn([market.moved, market.other]);
        const refusals = [];
        bot.onReject = (candidate, why) => refusals.push(why);
        let confirmed = [];
        const ours = new Set([market.moved, market.other, settings.infinity?.manager, settings.v4?.manager]);
        for (const logs of await logsByBlock(chain, ALL_TOPICS, from + 1)) {
          const found = await bot.onLogs(logs.filter((log) => ours.has(log.address.toLowerCase())));
          if (found.length) confirmed = found;
        }
        assert.equal(confirmed.length, 1, `the bot sees the gap between the two pools (refusals: ${refusals.join("; ") || "none"}; ${JSON.stringify(bot.stats)})`);
        const trade = confirmed[0];
        assert.ok(trade.netUsd > 0.01, "the trade pays for its gas");
        const off = Number(trade.profit - trade.predicted) / Number(trade.profit);
        if (pool.infinity) {
          assert.equal(trade.profit, trade.predicted, "the bot's own math matches the real pools to the last unit");
        } else {
          // An Algebra pool sets its fee again at each swap, from how the price has been moving:
          // the bot goes by the last fee charged, and the rehearsal on the node has the last word.
          assert.ok(Math.abs(off) < 0.05, `the bot's forecast (${trade.predicted}) is within 5% of what the node rehearsed (${trade.profit})`);
        }

        const owner = chain.addresses[OWNER];
        const had = await balance(native, owner);
        const receipt = await chain.send(OPERATOR, { to: executor, data: executeData(trade.cycle, trade.amountIn, 0n) });
        const gained = (await balance(native, owner)) - had;
        if (pool.infinity) assert.equal(gained, trade.profit, "the owner receives exactly the rehearsed profit");
        // The Algebra pool works out its fee anew in the block the trade lands in: a hair more or less.
        else assert.ok(gained * 1000n >= trade.profit * 995n && gained * 1000n <= trade.profit * 1005n, `the owner receives the rehearsed profit, give or take the pool's new fee (${gained} of ${trade.profit})`);
        assert.equal(await balance(native, executor), 0n, "the contract keeps nothing");
        assert.equal(await balance(quote, executor), 0n, "the contract keeps nothing");
        assert.equal(await chain.client.getBalance({ address: executor }), 0n, "the contract keeps no coins");
        const order = trade.cycle.map(({ pool: p }) => (p.infinity ? "Infinity" : p.v4 ? "V4" : p.algebra ? "Algebra" : p.v3 ? "V3" : "V2")).join(" > ");
        const forecast = pool.infinity ? "forecast exact" : `forecast off by ${(off * 100).toFixed(3)}%, received ${((Number(gained) / Number(trade.profit)) * 100).toFixed(3)}% of the rehearsed profit`;
        console.log(`    ${name}, ${market.name}: $${trade.profitUsd.toFixed(2)} in ${settings.bases[native].symbol}, ${order}, ${receipt.gasUsed} gas, ${forecast}`);
      });
    }
  });
}
