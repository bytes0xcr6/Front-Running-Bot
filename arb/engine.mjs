// Turns a block's events into a ranked list of trades worth rehearsing.
import { usable } from "./book.mjs";
import { bestTrade, cyclesThrough } from "./cycles.mjs";

// Rough gas per trade, used only to rank; the rehearsal measures the real figure.
const GAS_BASE = 90_000;
const GAS_V2_HOP = 80_000;
const GAS_V3_HOP = 110_000;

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

  gasUsd(cycle) {
    if (this.nativeUsd == null) return null;
    let gas = GAS_BASE;
    for (const { pool } of cycle) gas += pool.v3 ? GAS_V3_HOP : GAS_V2_HOP;
    return (gas * Number(this.gasPrice) * this.nativeUsd) / 1e18;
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
    for (const pool of changed) {
      for (const base of this.bases) {
        for (const cycle of cyclesThrough(this.book, pool, base)) {
          const key = cycle.map((h) => h.pool.address + (h.zeroForOne ? "0" : "1")).join("");
          if (seen.has(key)) continue;
          seen.add(key);
          const trade = bestTrade(cycle);
          for (const { pool: hop } of cycle) {
            if (hop.wantsTicks) this.thirsty.add(hop); // a paying trade ran out of what we know of this pool
          }
          if (!trade) continue;
          const profitUsd = this.usd(base, trade.profit);
          const gasUsd = this.gasUsd(cycle);
          if (profitUsd === null || gasUsd === null) continue;
          const netUsd = profitUsd - gasUsd;
          if (netUsd < this.minNetUsd) continue;
          found.push({ key, cycle, base, ...trade, profitUsd, gasUsd, netUsd });
        }
      }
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
