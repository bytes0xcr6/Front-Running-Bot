// Turns a block's events into a ranked list of trades worth rehearsing.
import { usable } from "./book.mjs";
import { bestTrade, eachCycle, markShallow, outlook } from "./cycles.mjs";

// Rough gas per trade, used only to rank; the rehearsal measures the real figure.
const GAS_BASE = 90_000;
const GAS_V2_HOP = 80_000;
const GAS_V3_HOP = 110_000;
// Uniswap V4 keeps every pool in one contract and moves no tokens between its own pools:
// a swap there is cheaper (measured: two V4 swaps 174,000 gas, V2 then V4 228,000).
const GAS_V4_HOP = 70_000;
const GAS_NATIVE = 15_000; // wrapping or unwrapping the native coin on the way
const GAS_ALGEBRA = 60_000; // an Algebra pool calls its plugin before and after every swap
const hopGas = (pool) =>
  pool.v4 ? GAS_V4_HOP + (pool.native ? GAS_NATIVE : 0) : pool.v3 ? GAS_V3_HOP + (pool.algebra ? GAS_ALGEBRA : 0) : GAS_V2_HOP;

/** Finds the trades: for the pools that changed, the cycles through them, sized, priced in dollars, best first. */
export class Engine {
  /**
   * @param book   the Book of pools
   * @param chain  { native, bases: { [token]: { symbol, decimals, stable } } }
   * @param options { minNetUsd } smallest profit after gas worth acting on
   */
  constructor(book, chain, { minNetUsd = 0.01 } = {}) {
    this.book = book;
    this.chain = chain;
    this.bases = Object.keys(chain.bases);
    this.minNetUsd = minNetUsd;
    this.gasPrice = 0n; // wei, set by the runner
    this.thirsty = new Set(); // V3 pools whose ticks would let us trade further
    // Dollar price of one whole token, for every base token. Stablecoins are 1.
    this.prices = new Map(this.bases.map((token) => [token, chain.bases[token].stable ? 1 : null]));
    if (chain.nativeUsdHint) this.prices.set(chain.native, chain.nativeUsdHint);
  }

  get nativeUsd() {
    return this.prices.get(this.chain.native);
  }

  /** Prices the base tokens that are not stablecoins from their deepest pool against one. */
  updatePrices() {
    const { bases } = this.chain;
    for (const token of this.bases) {
      if (bases[token].stable) continue;
      let best = null;
      for (const stable of this.bases) {
        if (!bases[stable].stable) continue;
        for (const pool of this.book.pair(token, stable)) {
          if (!usable(pool)) continue;
          const tokenIs0 = pool.token0 === token;
          const tokenSide = (tokenIs0 ? pool.float0 : pool.float1) / 10 ** bases[token].decimals;
          const stableSide = (tokenIs0 ? pool.float1 : pool.float0) / 10 ** bases[stable].decimals;
          if (!(tokenSide > 0 && stableSide > 0)) continue; // empty or unreadable: it would price the token at nothing
          if (!best || tokenSide > best.depth) best = { depth: tokenSide, price: stableSide / tokenSide };
        }
      }
      if (best) this.prices.set(token, best.price);
    }
  }

  /** Dollar value of `amount` of a base token, or null while its price is unknown. */
  usd(token, amount) {
    const price = this.prices.get(token);
    return price == null ? null : (Number(amount) / 10 ** this.chain.bases[token].decimals) * price;
  }

  /** Rough gas of a trade around this cycle: enough for a gas limit when there is no rehearsal to go by. */
  gasGuess(cycle) {
    let gas = GAS_BASE;
    for (const { pool } of cycle) gas += hopGas(pool);
    return gas;
  }

  gasUsd(cycle) {
    return this.#usdOfGas(this.gasGuess(cycle));
  }

  /** How much of a base token is worth `usd` dollars (0n while its price is unknown). */
  fromUsd(token, usd) {
    const price = this.prices.get(token);
    if (price == null || !(usd > 0)) return 0n;
    return BigInt(Math.floor((usd / price) * 10 ** this.chain.bases[token].decimals));
  }

  #usdOfGas(gas) {
    if (this.nativeUsd == null) return null;
    return (gas * Number(this.gasPrice) * this.nativeUsd) / 1e18;
  }

  /**
   * True when the cycle cannot pay for its gas whatever the size of the
   * trade, and has been dealt with: nearly every cycle that wins anything at
   * all ends here, without any exact math. `sized` is its `outlook`.
   */
  #hopeless(base, sized, a, aZeroForOne, b, bZeroForOne, c, cZeroForOne) {
    // With loaded ticks a trade can do better than the outlook says.
    if (a.ticks || b.ticks || (c !== null && c.ticks)) return false;
    const mostUsd = this.usd(base, sized.atMost);
    const gasUsd = this.#usdOfGas(GAS_BASE + hopGas(a) + hopGas(b) + (c === null ? 0 : hopGas(c)));
    if (mostUsd !== null && gasUsd !== null && !(mostUsd - gasUsd < this.minNetUsd)) return false;
    return markShallow(a, aZeroForOne, b, bZeroForOne, c, cZeroForOne, sized.input);
  }

  /**
   * Applies a block's logs and returns the trades that look profitable after
   * gas, best first, never two through the same pool.
   */
  onBlock(logs) {
    const changed = new Set();
    for (const log of logs) {
      const pool = this.book.apply(log);
      if (pool) changed.add(pool);
    }
    return this.evaluate(changed);
  }

  evaluate(changed) {
    if (changed.size === 0) return [];
    this.updatePrices();
    const seen = new Set();
    const found = [];
    let base;
    const consider = (a, aZeroForOne, b, bZeroForOne, c, cZeroForOne) => {
      const sized = outlook(a, aZeroForOne, b, bZeroForOne, c, cZeroForOne);
      if (sized !== null && !this.#hopeless(base, sized, a, aZeroForOne, b, bZeroForOne, c, cZeroForOne)) {
        const cycle = [{ pool: a, zeroForOne: aZeroForOne }, { pool: b, zeroForOne: bZeroForOne }];
        if (c !== null) cycle.push({ pool: c, zeroForOne: cZeroForOne });
        const key = cycle.map((h) => h.pool.address + (h.zeroForOne ? "0" : "1")).join("");
        if (!seen.has(key)) {
          seen.add(key);
          const trade = bestTrade(cycle);
          if (trade) {
            const profitUsd = this.usd(base, trade.profit);
            const gasUsd = this.gasUsd(cycle);
            if (profitUsd !== null && gasUsd !== null) {
              const netUsd = profitUsd - gasUsd;
              if (!(netUsd < this.minNetUsd)) {
                found.push({ key, cycle, base, ...trade, profitUsd, gasUsd, netUsd });
                // A paying trade that stops at the edge of what is known of a pool: read further out.
                if (trade.capped) for (const { pool } of cycle) if (pool.ticks && pool.wantsTicks) pool.wantsWider = true;
              }
            }
          }
        }
      }
      // A trade ran out of what we know of these pools. Once one of them is in the way, the
      // next one will be as soon as it is out of it: ask for all that have none, in one go.
      if (a.wantsTicks || b.wantsTicks || (c !== null && c.wantsTicks)) {
        for (const pool of c === null ? [a, b] : [a, b, c]) {
          if (pool.wantsTicks || (pool.v3 && !pool.ticks && !pool.noTicks)) this.thirsty.add(pool);
        }
      }
    };
    for (const pool of changed) {
      for (base of this.bases) eachCycle(this.book, pool, base, consider);
    }
    found.sort((a, b) => b.netUsd - a.netUsd);
    const taken = new Set();
    return found.filter(({ cycle }) => {
      if (cycle.some((h) => taken.has(h.pool))) return false;
      for (const h of cycle) taken.add(h.pool);
      return true;
    });
  }
}
