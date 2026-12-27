// The pool events the bot follows, and how to read them.
import { toEventSelector } from "viem";

/** The first topic of every event the bot follows, by name. */
export const TOPIC = {
  // Uniswap V2 style pairs (and their many forks)
  v2Sync: toEventSelector("Sync(uint112,uint112)"),
  v2Swap: toEventSelector("Swap(address,uint256,uint256,uint256,uint256,address)"),
  // Solidly style pairs (Aerodrome, Velodrome...): same data, other signatures
  solidlySync: toEventSelector("Sync(uint256,uint256)"),
  solidlySwap: toEventSelector("Swap(address,address,uint256,uint256,uint256,uint256)"),
  // Uniswap V3 style pools; PancakeSwap V3 appends two fields to Swap
  v3Swap: toEventSelector("Swap(address,address,int256,int256,uint160,uint128,int24)"),
  pancakeV3Swap: toEventSelector("Swap(address,address,int256,int256,uint160,uint128,int24,uint128,uint128)"),
  v3Mint: toEventSelector("Mint(address,address,int24,int24,uint128,uint256,uint256)"),
  v3Burn: toEventSelector("Burn(address,int24,int24,uint128,uint256,uint256)"),
  // Uniswap V4: one PoolManager per chain holds every pool and emits their events, each naming its pool by id
  v4Swap: toEventSelector("Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)"),
  v4Liquidity: toEventSelector("ModifyLiquidity(bytes32,address,int24,int24,int256,bytes32)"),
  v4Initialize: toEventSelector("Initialize(bytes32,address,address,uint24,int24,address,uint160,int24)"),
  // PancakeSwap Infinity: the same idea with its own pool manager. Positions are reported
  // with the very event Uniswap V4 uses; swaps and new pools carry other fields.
  infinitySwap: toEventSelector("Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24,uint16)"),
  infinityInitialize: toEventSelector("Initialize(bytes32,address,address,address,uint24,bytes32,uint160,int24)"),
};
// Algebra pools (QuickSwap, Camelot, THENA and many more) report swaps and positions with
// the very events of Uniswap V3: they need no topics of their own.

/** All of them, for one subscription to everything. */
export const ALL_TOPICS = Object.values(TOPIC);

const KIND = {
  [TOPIC.v2Sync]: "sync",
  [TOPIC.solidlySync]: "sync",
  [TOPIC.v2Swap]: "v2swap",
  [TOPIC.solidlySwap]: "v2swap",
  [TOPIC.v3Swap]: "v3swap",
  [TOPIC.pancakeV3Swap]: "v3swap",
  [TOPIC.v3Mint]: "mint",
  [TOPIC.v3Burn]: "burn",
  [TOPIC.v4Swap]: "v4swap",
  [TOPIC.v4Liquidity]: "v4liquidity",
  [TOPIC.v4Initialize]: "v4init",
  [TOPIC.infinitySwap]: "v4swap",
  [TOPIC.infinityInitialize]: "infinityinit",
};

const word = (data, i) => BigInt("0x" + data.slice(2 + i * 64, 66 + i * 64));
const signed = (data, i) => BigInt.asIntN(256, word(data, i));
const tickOf = (hex) => Number(BigInt.asIntN(24, BigInt(hex)));

const addressOf = (topic) => "0x" + topic.slice(26);

/**
 * Turns a raw log into a small object, or null if it is not one of ours.
 * Events of Uniswap V4 and PancakeSwap Infinity pools carry `id`, the pool they
 * are about: the log's address is the pool manager, the same for all of them.
 */
export function decode(log) {
  const kind = KIND[log.topics[0]];
  const d = log.data;
  try {
    switch (kind) {
      case "sync":
        return { kind, reserve0: word(d, 0), reserve1: word(d, 1) };
      case "v2swap":
        return {
          kind,
          in0: word(d, 0),
          in1: word(d, 1),
          out0: word(d, 2),
          out1: word(d, 3),
          feeLeavesPool: log.topics[0] === TOPIC.solidlySwap,
        };
      case "v3swap":
        return {
          kind,
          amount0: signed(d, 0),
          amount1: signed(d, 1),
          sqrtPrice: word(d, 2),
          liquidity: word(d, 3),
          tick: Number(BigInt.asIntN(24, word(d, 4))),
        };
      case "mint":
        return { kind, lower: tickOf(log.topics[2]), upper: tickOf(log.topics[3]), amount: word(d, 1) };
      case "burn":
        return { kind, lower: tickOf(log.topics[2]), upper: tickOf(log.topics[3]), amount: word(d, 0) };
      case "v4swap":
        // Amounts are the trader's: what they paid is negative. The fee is the one this swap was charged.
        return {
          kind: "v3swap",
          id: log.topics[1],
          amount0: signed(d, 0),
          amount1: signed(d, 1),
          sqrtPrice: word(d, 2),
          liquidity: word(d, 3),
          tick: Number(BigInt.asIntN(24, word(d, 4))),
          fee: word(d, 5),
        };
      case "v4liquidity": {
        const change = signed(d, 2);
        return {
          kind: change < 0n ? "burn" : "mint",
          id: log.topics[1],
          lower: Number(BigInt.asIntN(24, word(d, 0))),
          upper: Number(BigInt.asIntN(24, word(d, 1))),
          amount: change < 0n ? -change : change,
        };
      }
      case "v4init":
        return {
          kind,
          id: log.topics[1],
          key: {
            currency0: addressOf(log.topics[2]),
            currency1: addressOf(log.topics[3]),
            fee: word(d, 0),
            spacing: Number(BigInt.asIntN(24, word(d, 1))),
            hooks: "0x" + d.slice(2 + 2 * 64 + 24, 2 + 3 * 64),
          },
        };
      case "infinityinit":
        return {
          kind: "v4init",
          id: log.topics[1],
          key: {
            infinity: true,
            currency0: addressOf(log.topics[2]),
            currency1: addressOf(log.topics[3]),
            hooks: "0x" + d.slice(2 + 24, 2 + 64),
            fee: word(d, 1),
            parameters: "0x" + d.slice(2 + 2 * 64, 2 + 3 * 64),
          },
        };
    }
  } catch {
    // Malformed data from a contract that only looks like a pool.
  }
  return null;
}
