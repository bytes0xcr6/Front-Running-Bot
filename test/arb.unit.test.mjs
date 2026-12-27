// The bot's arithmetic and bookkeeping, checked without any network.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { encodeAbiParameters, pad, toHex } from "viem";
import { Book, setV3State, usable } from "../arb/book.mjs";
import { benchTime } from "../arb/bot.mjs";
import { bestTrade, cyclesThrough, simulate } from "../arb/cycles.mjs";
import { Engine } from "../arb/engine.mjs";
import { TOPIC } from "../arb/events.mjs";
import { encodePath } from "../arb/executor.mjs";
import { infinityPoolId, v4Fees, v4PoolId } from "../arb/loader.mjs";
import { sqrtPriceAtTick, v2ImpliedFee, v2Out, v3ImpliedFee, v3Swap } from "../arb/math.mjs";

const E18 = 10n ** 18n;
const address = (n) => "0x" + n.toString(16).padStart(40, "0");
const [W, USDC, X, Y] = [address(0xa1), address(0xa2), address(0xa3), address(0xa4)];

const words = (...values) => encodeAbiParameters(values.map(() => ({ type: "uint256" })), values);
let logIndex = 0;
const log = (pool, topic, data, block = 1, extraTopics = []) => ({
  address: pool,
  topics: [topic, ...extraTopics],
  data,
  logIndex: toHex(logIndex++),
  blockNumber: toHex(block),
});
const sync = (pool, reserve0, reserve1, block) => log(pool, TOPIC.v2Sync, words(reserve0, reserve1), block);
const swap = (pool, in0, in1, out0, out1, block, topic = TOPIC.v2Swap) => log(pool, topic, words(in0, in1, out0, out1), block);
const tickTopic = (tick) => pad(toHex(BigInt.asUintN(24, BigInt(tick))), { size: 32 });

/** A V3 pool priced in the middle of the interval that starts at `tick`. */
const v3Meta = (token0, token1, tick, liquidity, fee = 500n, spacing = 10) => {
  const meta = { token0, token1, factory: address(0xf), block: 0, v3: true, fee, spacing };
  setV3State(meta, (sqrtPriceAtTick(tick) + sqrtPriceAtTick(tick + spacing)) / 2n, tick, liquidity);
  return meta;
};

const v2Meta = (token0, token1, reserve0, reserve1, fee = 3000n) => ({
  token0,
  token1,
  factory: address(0xf),
  block: 0,
  v3: false,
  fee,
  reserve0,
  reserve1,
  float0: Number(reserve0),
  float1: Number(reserve1),
});

describe("V2 pair arithmetic", () => {
  test("gives the same output as a Uniswap V2 pair", () => {
    const [amountIn, reserveIn, reserveOut] = [E18, 100n * E18, 200_000n * 10n ** 6n];
    const uniswap = (amountIn * 997n * reserveOut) / (reserveIn * 1000n + amountIn * 997n);
    assert.equal(v2Out(amountIn, reserveIn, reserveOut, 3000n), uniswap);
  });

  test("works out a pair's fee from one of its swaps", () => {
    for (const fee of [3000n, 2500n, 500n]) {
      const [amountIn, reserveIn, reserveOut] = [5n * E18, 1000n * E18, 3_000_000n * E18];
      const out = v2Out(amountIn, reserveIn, reserveOut, fee);
      const implied = v2ImpliedFee(amountIn, out, reserveIn + amountIn, reserveOut - out);
      assert.ok(implied >= fee && implied <= fee + 3n, `fee ${fee} read as ${implied}`);
    }
  });

  test("does the same for pairs that send the fee away (Aerodrome, Velodrome)", () => {
    const [amountIn, reserveIn, reserveOut] = [50n * E18, 1000n * E18, 3_000_000n * E18]; // a large trade, 5% of the pair
    const feePaid = (amountIn * 30n) / 10_000n;
    const counted = amountIn - feePaid;
    const out = (counted * reserveOut) / (reserveIn + counted);
    const [inAfter, outAfter] = [reserveIn + counted, reserveOut - out];
    const implied = v2ImpliedFee(amountIn, out, inAfter, outAfter, true);
    assert.ok(implied >= 3000n && implied <= 3003n, `read as ${implied}`);
    assert.ok(v2ImpliedFee(amountIn, out, inAfter, outAfter, false) > 3100n, "the plain formula would overstate it");
  });

  test("does not trust dust: a swap of a few units says nothing about the fee", () => {
    assert.equal(v2ImpliedFee(100n, 63_790_341_361n, 10n ** 12n, 10n ** 21n), null);
    assert.equal(v2ImpliedFee(E18, 1n, 100n * E18, 100n * E18), null);
  });
});

describe("V3 pool arithmetic", () => {
  test("converts ticks to prices like Uniswap's TickMath", () => {
    assert.equal(sqrtPriceAtTick(0), 1n << 96n);
    assert.equal(sqrtPriceAtTick(-887272), 4295128739n);
    assert.equal(sqrtPriceAtTick(887272), 1461446703485210103287273052203988822378723970342n);
  });

  const pool = () => v3Meta(W, X, 0, 10n ** 24n); // price 1

  test("prices a swap inside the current interval, in both directions", () => {
    for (const zeroForOne of [true, false]) {
      const p = pool();
      const result = v3Swap(p, zeroForOne, E18);
      assert.ok(result.out > (E18 * 998n) / 1000n && result.out < (E18 * 1002n) / 1000n, "close to price 1: a 0.05% fee and little slippage");
      assert.equal(result.sqrtPrice < p.sqrtPrice, zeroForOne, "selling token0 lowers the price");
    }
  });

  test("refuses to guess beyond the interval or without liquidity", () => {
    assert.equal(v3Swap(pool(), true, 10n ** 24n), null);
    assert.equal(v3Swap({ ...pool(), liquidity: 0n }, true, E18), null);
  });

  describe("with the pool's ticks loaded", () => {
    // Spacing 10, price in the interval that starts at tick 1000, and what we know reaches 50 ticks each side.
    const loaded = (list = [], at = new Map()) => ({ ...v3Meta(W, X, 1000, 10n ** 24n), ticks: { list, at, first: 95, last: 106, block: 0, readUntil: 0 } });
    const amount = 15n * 10n ** 20n; // moves the price some 30 ticks

    test("crosses ticks where nothing changes as if they were not there", () => {
      const wide = v3Meta(W, X, 1000, 10n ** 24n, 500n, 2000); // the same pool seen as one wide interval
      const narrow = loaded();
      wide.sqrtPrice = narrow.sqrtPrice;
      for (const zeroForOne of [true, false]) {
        const got = v3Swap(narrow, zeroForOne, amount);
        assert.deepEqual(got, v3Swap(wide, zeroForOne, amount));
        assert.ok(Math.abs(Number(got.sqrtPrice - narrow.sqrtPrice)) / Number(narrow.sqrtPrice) > 0.001, "the price left its interval");
      }
    });

    test("counts the liquidity that starts or stops at each tick it crosses", () => {
      const plain = v3Swap(loaded(), true, amount).out;
      // Going down through tick 990 the pool gains as much liquidity again, or loses half of it.
      const deeper = v3Swap(loaded([990], new Map([[990, { gross: 10n ** 24n, net: -(10n ** 24n) }]])), true, amount).out;
      const thinner = v3Swap(loaded([990], new Map([[990, { gross: 5n * 10n ** 23n, net: 5n * 10n ** 23n }]])), true, amount).out;
      assert.ok(deeper > plain && plain > thinner);
      // Going up the same tick is never met.
      assert.deepEqual(v3Swap(loaded([990], new Map([[990, { gross: 1n, net: 1n }]])), false, amount), v3Swap(loaded(), false, amount));
    });

    test("stops where what it knows ends, and asks for more", () => {
      const p = loaded();
      assert.equal(v3Swap(p, true, 10n ** 23n), null);
      assert.equal(p.wantsTicks, true);
      assert.ok(v3Swap(p, true, 2n * 10n ** 21n), "but still trades up to there");
    });
  });

  test("a round trip always loses", () => {
    const p = pool();
    const there = v3Swap(p, true, E18);
    const back = v3Swap({ ...p, sqrtPrice: there.sqrtPrice }, false, there.out);
    assert.ok(back.out < E18);
  });
});

describe("how much to trade", () => {
  const book = new Book();
  const cheap = book.add(address(1), v2Meta(W, X, 100n * E18, 100_000n * E18));
  const dear = book.add(address(2), v2Meta(W, X, 100n * E18, 105_000n * E18, 2500n));
  const cycles = cyclesThrough(book, cheap, W);

  test("finds the cycle in both directions and only one of them pays", () => {
    assert.equal(cycles.length, 2);
    assert.equal(cycles.map(bestTrade).filter(Boolean).length, 1);
  });

  test("picks the amount that earns the most", () => {
    const cycle = cycles.find(bestTrade);
    const { amountIn, profit } = bestTrade(cycle);
    assert.equal(simulate(cycle, amountIn) - amountIn, profit);
    // Search for the true best amount step by step and compare.
    const profitAt = (x) => (simulate(cycle, x) ?? 0n) - x;
    let [low, high] = [1n, 100n * E18];
    while (high - low > 2n) {
      const [a, b] = [low + (high - low) / 3n, high - (high - low) / 3n];
      if (profitAt(a) < profitAt(b)) low = a;
      else high = b;
    }
    const best = profitAt(low);
    const gap = profit > best ? profit - best : best - profit;
    assert.ok(gap <= best / 1_000_000n, `earns ${profit}, the search found ${best}`);
  });

  test("shrinks the trade to what a V3 pool can take inside its interval", () => {
    const b = new Book();
    const pair = b.add(address(1), v2Meta(W, X, 1000n * E18, 1_100_000n * E18));
    // Price about 1000 X per W, with little liquidity: the interval ends long before the gap closes.
    b.add(address(2), v3Meta(W, X, 69080, 10n ** 21n));
    const trades = cyclesThrough(b, pair, W).map((cycle) => ({ cycle, trade: bestTrade(cycle) })).filter((t) => t.trade);
    assert.equal(trades.length, 1);
    const { cycle, trade } = trades[0];
    assert.ok(trade.profit > 0n);
    assert.equal(simulate(cycle, trade.amountIn * 2n), null, "twice as much would leave the interval");
  });

  test("says when a trade stopped at the edge of what is known and was still gaining", () => {
    const b = new Book();
    const pair = b.add(address(1), v2Meta(W, X, 1000n * E18, 1_100_000n * E18));
    b.add(address(2), v3Meta(W, X, 69080, 10n ** 21n));
    const capped = cyclesThrough(b, pair, W).map(bestTrade).find(Boolean);
    assert.equal(capped.capped, true, "with more of the pool's ticks the trade would be bigger");
    // A pool deep enough to close the gap inside its interval: the trade is whole.
    const deep = new Book();
    const other = deep.add(address(1), v2Meta(W, X, 1000n * E18, 1_020_000n * E18));
    deep.add(address(2), v3Meta(W, X, 69080, 10n ** 26n));
    const whole = cyclesThrough(deep, other, W).map(bestTrade).find(Boolean);
    assert.ok(whole.profit > 0n);
    assert.equal(whole.capped, undefined);
  });
});

describe("the book of pools", () => {
  test("learns a pair's fee from its swaps and keeps the lowest seen", () => {
    const book = new Book();
    const pair = address(1);
    const pool = book.add(pair, { ...v2Meta(W, X, 1000n * E18, 1000n * E18), fee: null });
    assert.equal(usable(pool), false, "not tradable until its fee is known");

    const trade = (fee, block) => {
      const out = v2Out(E18, pool.reserve0, pool.reserve1, fee);
      book.apply(sync(pair, pool.reserve0 + E18, pool.reserve1 - out, block));
      return book.apply(swap(pair, E18, 0n, 0n, out, block));
    };
    assert.equal(trade(5000n, 1), pool, "a trader who overpaid still shows an upper limit");
    assert.ok(pool.fee >= 5000n && pool.fee <= 5003n);
    trade(3000n, 2);
    assert.ok(pool.fee >= 3000n && pool.fee <= 3003n, "a better-priced swap lowers it");
    trade(5000n, 3);
    assert.ok(pool.fee <= 3003n, "and a worse one does not raise it");
    assert.equal(usable(pool), true);
  });

  test("learns the fee from a swap that carries stray units of the token it pays out", () => {
    // Real pairs hold a little more than their reserves (somebody sent them dust): the
    // pair then reports it as input, next to the real input (seen on Uniswap V2 WETH/USDT).
    const book = new Book();
    const pair = address(2);
    const pool = book.add(pair, { ...v2Meta(W, X, 1000n * E18, 1000n * E18), fee: null });
    const out = v2Out(E18, pool.reserve0, pool.reserve1, 3000n);
    book.apply(sync(pair, pool.reserve0 + E18, pool.reserve1 - out + 130n, 1));
    assert.equal(book.apply(swap(pair, E18, 130n, 0n, out, 1)), pool);
    assert.ok(pool.fee >= 3000n && pool.fee <= 3003n, `fee read as ${pool.fee}`);

    // Paid for in both tokens in earnest: nothing to learn.
    const other = book.add(address(3), { ...v2Meta(W, X, 1000n * E18, 1000n * E18), fee: null });
    book.apply(sync(address(3), 1001n * E18, 1000n * E18, 1));
    assert.equal(book.apply(swap(address(3), E18, E18 / 2n, 0n, E18, 1)), null);
    assert.equal(other.fee, null);
  });

  test("keeps events of pools it does not know yet and applies them once it does", () => {
    const book = new Book();
    const pair = address(7);
    assert.equal(book.apply(sync(pair, 500n * E18, 500n * E18, 9)), null);
    assert.deepEqual([...book.unknown], [pair]);
    const pool = book.add(pair, { ...v2Meta(W, X, 1n, 1n), block: 5 }); // the chain state we read is older than the event
    assert.equal(pool.reserve0, 500n * E18);
    assert.equal(book.unknown.size, 0);
    assert.equal(book.add(address(8), null), null, "an address that is not a pool is remembered as ignored");
    assert.equal(book.apply(sync(address(8), 1n, 1n, 10)), null);
  });

  test("follows a V3 pool's liquidity when positions around the price change", () => {
    const book = new Book();
    const address3 = address(3);
    const pool = book.add(address3, v3Meta(W, X, 0, 1000n));
    const mint = (lower, upper, amount) => log(address3, TOPIC.v3Mint, words(0n, amount, 0n, 0n), 1, [tickTopic(0), tickTopic(lower), tickTopic(upper)]);
    const burn = (lower, upper, amount) => log(address3, TOPIC.v3Burn, words(amount, 0n, 0n), 1, [tickTopic(0), tickTopic(lower), tickTopic(upper)]);
    book.apply(mint(-100, 100, 500n));
    assert.equal(pool.liquidity, 1500n);
    book.apply(mint(100, 200, 999n));
    book.apply(mint(-200, 0, 999n));
    assert.equal(pool.liquidity, 1500n, "positions that do not cover the price do not count");
    book.apply(burn(-100, 100, 400n));
    assert.equal(pool.liquidity, 1100n);
  });
});

describe("choosing trades", () => {
  const chain = { native: W, bases: { [W]: { symbol: "WETH", decimals: 18, stable: false }, [USDC]: { symbol: "USDC", decimals: 6, stable: true } } };
  const market = () => {
    const book = new Book();
    book.add(address(1), v2Meta(W, USDC, 1000n * E18, 2_000_000n * 10n ** 6n)); // prices WETH at $2000
    const pools = [
      book.add(address(2), v2Meta(W, X, 100n * E18, 100_000n * E18)),
      book.add(address(3), v2Meta(W, X, 100n * E18, 103_000n * E18)),
      book.add(address(4), v2Meta(W, X, 100n * E18, 106_000n * E18)),
      book.add(address(5), v2Meta(W, Y, 100n * E18, 100_000n * E18)),
      book.add(address(6), v2Meta(W, Y, 100n * E18, 102_000n * E18)),
    ];
    const engine = new Engine(book, chain, { minNetUsd: 0.01 });
    engine.gasPrice = 10n ** 9n;
    return { book, engine, pools };
  };

  test("proposes the best trades first and never two through the same pool", () => {
    const { engine, pools } = market();
    const found = engine.evaluate(new Set(pools));
    assert.equal(found.length, 2);
    assert.deepEqual(found[0].cycle.map((h) => h.pool.address).sort(), [address(2), address(4)], "the widest gap wins the X pools");
    assert.deepEqual(found[1].cycle.map((h) => h.pool.address).sort(), [address(5), address(6)]);
    assert.ok(found[0].netUsd > found[1].netUsd);
    assert.ok(Math.abs(engine.nativeUsd - 2000) < 1, "WETH is priced from its deepest stablecoin pool");
  });

  test("leaves alone what would not pay for its gas", () => {
    const { engine, pools } = market();
    engine.gasPrice = 10n ** 13n; // absurdly expensive gas
    assert.equal(engine.evaluate(new Set(pools)).length, 0);
  });

  test("ignores pools that were set aside", () => {
    const { engine, pools } = market();
    pools[2].banned = true;
    const found = engine.evaluate(new Set(pools.filter(usable)));
    assert.equal(found.length, 2);
    assert.ok(found.every((t) => t.cycle.every((h) => h.pool !== pools[2])));
  });
});

test("encodes the route the way the contract reads it: 44 bytes per swap", () => {
  const cycle = [
    { pool: { address: address(0xaa), token0: W, token1: X, v3: true, fee: 500n }, zeroForOne: true },
    { pool: { address: address(0xbb), token0: W, token1: X, v3: false, fee: 3003n }, zeroForOne: false },
  ];
  const path = encodePath(cycle).slice(2);
  assert.equal(path.length, 2 * 44 * 2);
  const hop = (i) => path.slice(i * 88, (i + 1) * 88);
  assert.equal(hop(0), address(0xaa).slice(2) + W.slice(2) + "03" + (500).toString(16).padStart(6, "0"), "V3, token0 in, fee 0.05%");
  assert.equal(hop(1), address(0xbb).slice(2) + X.slice(2) + "00" + (3003).toString(16).padStart(6, "0"), "V2, token1 in, fee 0.3003%");
});

describe("Uniswap V4", () => {
  const NONE = address(0);
  const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";

  test("a pool's id is the hash of what it is made of (checked against a real one)", () => {
    // Ethereum's pool of ETH and USDC at 0.05%, as the PoolManager itself names it.
    const id = v4PoolId({ currency0: NONE, currency1: USDC, fee: 500, spacing: 10, hooks: NONE });
    assert.equal(id, "0x21c67e77068de97969ba93d4aab21826d33ca12bb9f565d8496e8fda8a82ca27");
    assert.notEqual(v4PoolId({ currency0: NONE, currency1: USDC, fee: 500, spacing: 60, hooks: NONE }), id);
  });

  test("what a pool charges: its own fee plus the protocol's, which can differ each way", () => {
    // The first storage word of a pool: price, tick, protocol fee (12 bits each way), the pool's fee.
    const word = (own, zeroForOne, oneForZero) => (BigInt(own) << 208n) | (BigInt(oneForZero) << 196n) | (BigInt(zeroForOne) << 184n) | 12345n;
    assert.deepEqual(v4Fees(word(500, 0, 0)), { fee: 500n, feeBack: 500n });
    // As on Ethereum today: a quarter more on top. 500 + 125 - 500 x 125 / 1,000,000, rounded down.
    assert.deepEqual(v4Fees(word(500, 125, 125)), { fee: 625n, feeBack: 625n });
    assert.deepEqual(v4Fees(word(3000, 1000, 300)), { fee: 3997n, feeBack: 3300n });
  });

  test("encodes a V4 swap with what the PoolManager needs to find the pool: 67 bytes", () => {
    const manager = address(0x44);
    const hook = address(0x80);
    const cycle = [
      { pool: { address: "0x" + "ab".repeat(32), manager, token0: W, token1: X, v3: true, v4: true, native: true, keyFee: 3000n, spacing: 60, hooks: hook, fee: 3499n }, zeroForOne: false },
      { pool: { address: address(0xbb), token0: W, token1: X, v3: false, fee: 3000n }, zeroForOne: true },
    ];
    const path = encodePath(cycle).slice(2);
    assert.equal(path.length, (67 + 44) * 2);
    // The PoolManager, the token going in, the kind (V4 = 4, the coin itself = 8), then fee, hook and tick spacing.
    assert.equal(path.slice(0, 134), manager.slice(2) + X.slice(2) + "0c" + (3000).toString(16).padStart(6, "0") + hook.slice(2) + (60).toString(16).padStart(6, "0"));
    assert.equal(path.slice(134), address(0xbb).slice(2) + W.slice(2) + "01" + (3000).toString(16).padStart(6, "0"));
  });

  test("a swap event carries the fee it was charged, and the book keeps one per direction", () => {
    const manager = address(0x44);
    const id = "0x" + "cd".repeat(32);
    const book = new Book({ v4: manager });
    const pool = book.add(id, { token0: W, token1: X, v3: true, v4: true, manager, fee: 500n, spacing: 10, block: 1, sqrtPrice: sqrtPriceAtTick(5), tick: 5, liquidity: 10n ** 18n });
    const swap = (amount0, amount1, fee) => ({
      address: manager,
      topics: [TOPIC.v4Swap, id, pad(address(1))],
      data: encodeAbiParameters(
        [{ type: "int128" }, { type: "int128" }, { type: "uint160" }, { type: "uint128" }, { type: "int24" }, { type: "uint24" }],
        [amount0, amount1, sqrtPriceAtTick(5), 10n ** 18n, 5, fee],
      ),
      logIndex: "0x1",
      blockNumber: "0x2",
    });
    // The trader paid token0 (negative for them): the fee is the one for that direction.
    book.apply(swap(-1000n, 990n, 625));
    assert.deepEqual([pool.fee, pool.feeBack], [625n, 500n]);
    book.apply({ ...swap(990n, -1000n, 800), logIndex: "0x2" });
    assert.deepEqual([pool.fee, pool.feeBack], [625n, 800n]);
    // And each direction is priced with its own.
    const there = v3Swap(pool, true, 10n ** 12n).out;
    const back = v3Swap(pool, false, 10n ** 12n).out;
    assert.ok(there > back, `${there} against ${back}`);
  });
});

describe("Algebra", () => {
  const swapEvent = (pool, amount0, amount1, sqrtPrice, liquidity, tick, block) =>
    log(
      pool,
      TOPIC.v3Swap,
      encodeAbiParameters([{ type: "int256" }, { type: "int256" }, { type: "uint160" }, { type: "uint128" }, { type: "int24" }], [amount0, amount1, sqrtPrice, liquidity, tick]),
      block,
      [pad(address(1)), pad(address(2))],
    );

  test("a swap says what it was charged: what went in, less what it took to move the price", () => {
    const pool = v3Meta(W, X, 0, 10n ** 24n, 2345n, 60);
    for (const zeroForOne of [true, false]) {
      const amountIn = 10n ** 20n;
      const { sqrtPrice } = v3Swap(pool, zeroForOne, amountIn);
      const fee = v3ImpliedFee(pool.sqrtPrice, sqrtPrice, pool.liquidity, amountIn, zeroForOne);
      assert.ok(fee === 2345n || fee === 2344n, `charged 2345, worked out ${fee}`);
    }
    // Too small to tell, a price that went the wrong way, or more than any pool charges: no answer.
    assert.equal(v3ImpliedFee(pool.sqrtPrice, pool.sqrtPrice - 1n, pool.liquidity, 1000n, true), null);
    assert.equal(v3ImpliedFee(pool.sqrtPrice, pool.sqrtPrice + 10n ** 20n, pool.liquidity, 10n ** 20n, true), null);
    assert.equal(v3ImpliedFee(pool.sqrtPrice, pool.sqrtPrice - 10n, pool.liquidity, 10n ** 20n, true), null);
  });

  test("the book learns an Algebra pool's fee from its swaps, one direction at a time", () => {
    const book = new Book();
    const at = address(0xa19);
    const pool = book.add(at, { ...v3Meta(W, X, 0, 10n ** 24n, 500n, 60), algebra: true, grid: 1 });
    // A swap of token0 charged 0.3%: the pool as it was, and where the swap left it.
    const charged = { ...pool, fee: 3000n };
    const first = v3Swap(charged, true, 10n ** 20n);
    book.apply(swapEvent(at, 10n ** 20n, -first.out, first.sqrtPrice, pool.liquidity, 0, 2));
    assert.ok(pool.fee >= 2999n && pool.fee <= 3000n, `learned ${pool.fee}`);
    assert.equal(pool.feeBack, 500n, "the other direction keeps what was known");
    assert.equal(pool.sqrtPrice, first.sqrtPrice);
    // A swap of token1 charged 0.1%.
    const second = v3Swap({ ...pool, fee: 1000n, feeBack: 1000n }, false, 10n ** 20n);
    book.apply(swapEvent(at, -second.out, 10n ** 20n, second.sqrtPrice, pool.liquidity, 0, 3));
    assert.ok(pool.feeBack >= 999n && pool.feeBack <= 1000n, `learned ${pool.feeBack}`);
    assert.ok(pool.fee >= 2999n && pool.fee <= 3000n);
    // A swap that crossed into other liquidity does not say what it paid on each side: nothing is learned from it.
    const before = [pool.fee, pool.feeBack];
    book.apply(swapEvent(at, 10n ** 20n, -(10n ** 19n), pool.sqrtPrice - 10n ** 24n, pool.liquidity * 2n, -5, 4));
    assert.deepEqual([pool.fee, pool.feeBack], before);
    // And a pool whose fee is not known yet is not traded until a swap says it.
    const blank = book.add(address(0xa20), { ...v3Meta(W, X, 0, 10n ** 24n, null, 60), algebra: true, grid: 1 });
    assert.equal(usable(blank), false);
    const told = v3Swap({ ...blank, fee: 800n }, true, 10n ** 20n);
    book.apply(swapEvent(address(0xa20), 10n ** 20n, -told.out, told.sqrtPrice, blank.liquidity, 0, 5));
    assert.equal(usable(blank), true);
    assert.ok(blank.fee >= 799n && blank.fee <= 800n);
  });

  test("an Algebra swap is marked in the route, so the contract reads the pool's state by its other name", () => {
    const cycle = [
      { pool: { address: address(0xaa), token0: W, token1: X, v3: true, algebra: true, fee: 500n }, zeroForOne: true },
      { pool: { address: address(0xbb), token0: W, token1: X, v3: true, fee: 3000n }, zeroForOne: false },
    ];
    const path = encodePath(cycle).slice(2);
    assert.equal(path.length, 88 * 2);
    assert.equal(path.slice(80, 82), "13", "direction 1, V3 style 2, Algebra 16");
    assert.equal(path.slice(88 + 80, 88 + 82), "02");
  });
});

describe("PancakeSwap Infinity", () => {
  const NONE = address(0);
  const MANAGER = "0xa0ffb9c1ce1fe56963b0321b32e7a0302114058b";
  const USDT = "0x55d398326f99059ff775485246999027b3197955";
  const REAL_INFINITY_ID = "0xd37aa0f0d66ad670279f6b89325c88bdff17d0265144762fb01f54fca9779944";

  test("a pool's id is the hash of what it is made of, its pool manager included (checked against a real one)", () => {
    // BSC's pool of BNB and USDT with ticks one apart, as PancakeSwap's pool manager itself names it.
    const key = { currency0: NONE, currency1: USDT, hooks: NONE, fee: 67n, parameters: pad(toHex(1n << 16n), { size: 32 }) };
    assert.equal(infinityPoolId(key, MANAGER), REAL_INFINITY_ID);
    assert.notEqual(infinityPoolId(key, address(0x77)), REAL_INFINITY_ID, "the same pool under another manager is another pool");
  });

  test("encodes an Infinity swap with what its pool manager and Vault need: 116 bytes", () => {
    const vault = address(0x238a);
    const hook = address(0x80);
    const parameters = pad(toHex((10n << 16n) | 0x40n), { size: 32 });
    const cycle = [
      { pool: { address: "0x" + "ab".repeat(32), manager: MANAGER, vault, token0: W, token1: X, v3: true, v4: true, infinity: true, native: true, keyFee: 2500n, spacing: 10, hooks: hook, parameters, fee: 2500n }, zeroForOne: true },
      { pool: { address: address(0xbb), token0: W, token1: X, v3: false, fee: 3000n }, zeroForOne: false },
    ];
    const path = encodePath(cycle).slice(2);
    assert.equal(path.length, (116 + 44) * 2);
    // The pool manager, the token going in, the kind (direction 1, V4 style 4, the coin itself 8, Infinity 32), the fee, then Vault, hook and parameters.
    assert.equal(path.slice(0, 232), MANAGER.slice(2) + W.slice(2) + "2d" + (2500).toString(16).padStart(6, "0") + vault.slice(2) + hook.slice(2) + parameters.slice(2));
  });

  test("a swap event carries the fee it was charged, and events from anywhere but the pool manager are ignored", () => {
    const id = "0x" + "ef".repeat(32);
    const book = new Book({ v4: address(0x44), infinity: MANAGER });
    const pool = book.add(id, { token0: W, token1: X, v3: true, v4: true, infinity: true, manager: MANAGER, fee: 500n, spacing: 10, block: 1, sqrtPrice: sqrtPriceAtTick(5), tick: 5, liquidity: 10n ** 18n });
    const swap = (from, amount0, amount1, fee, index) => ({
      address: from,
      topics: [TOPIC.infinitySwap, id, pad(address(1))],
      data: encodeAbiParameters(
        [{ type: "int128" }, { type: "int128" }, { type: "uint160" }, { type: "uint128" }, { type: "int24" }, { type: "uint24" }, { type: "uint16" }],
        [amount0, amount1, sqrtPriceAtTick(7), 10n ** 18n, 7, fee, 0],
      ),
      logIndex: toHex(index),
      blockNumber: "0x2",
    });
    assert.equal(book.apply(swap(address(0x666), -1000n, 990n, 900, 1)), null);
    assert.deepEqual([pool.fee, pool.tick], [500n, 5]);
    book.apply(swap(MANAGER, -1000n, 990n, 625, 2));
    assert.deepEqual([pool.fee, pool.feeBack, pool.tick], [625n, 500n, 7]);
  });
});

describe("pools that keep failing", () => {
  test("are set aside for longer each time, until a rehearsal through them passes", () => {
    const MINUTE = 60_000;
    assert.equal(benchTime({}), 10 * MINUTE);
    assert.equal(benchTime({ benches: 1 }), 60 * MINUTE);
    assert.equal(benchTime({ benches: 2 }), 360 * MINUTE);
    assert.equal(benchTime({ benches: 9 }), 360 * MINUTE, "never longer than six hours");
    assert.equal(benchTime({ benches: 0 }), 10 * MINUTE, "a rehearsal that passed started the count again");
    assert.equal(benchTime({ hooked: true }), 360 * MINUTE, "a hook that refuses is not asked again soon");
  });
});
