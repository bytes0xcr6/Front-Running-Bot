// The pool events the bot follows, and how to read them.
import { toEventSelector } from "viem";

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
};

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
};

const word = (data, i) => BigInt("0x" + data.slice(2 + i * 64, 66 + i * 64));
const signed = (data, i) => BigInt.asIntN(256, word(data, i));
const tickOf = (hex) => Number(BigInt.asIntN(24, BigInt(hex)));

/** Turns a raw log into a small object, or null if it is not one of ours. */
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
    }
  } catch {
    // Malformed data from a contract that only looks like a pool.
  }
  return null;
}
