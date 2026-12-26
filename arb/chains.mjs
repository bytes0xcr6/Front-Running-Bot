// Settings per chain. The RPC endpoints are public ones that work without an
// account; set RPC_HTTP and RPC_WS to use your own (faster) node. `http` may
// list several nodes: the next one takes over when one says it is busy.
//
// `bases` are the tokens a cycle may start and end in, so profit is always
// taken in one of them. `stable` ones count as one dollar; the others are
// priced from the pools themselves.
//
// `relays` are block builders that take private bundles (send.mjs): a trade sent
// to them is only included if it succeeds. `send` is where to send transactions
// when it is not the node the bot reads from (a sequencer's own endpoint: one
// hop less). `tipShare` is the part of the expected profit offered to be ordered
// first; where losing costs nothing (relays) the going rate is high.
//
// `settleMs` is how long to wait for more events of a block before acting on
// those that arrived: the longest pause seen between events of the same block
// in 99 blocks out of 100, measured on the public WebSocket nodes. Acting on
// half a block means judging a market that does not exist yet. A block that
// still arrives in two parts is handled in two parts.

const token = (symbol, decimals, stable = false) => ({ symbol, decimals, stable });

export const CHAINS = {
  ethereum: {
    id: 1,
    http: "https://eth.drpc.org",
    ws: "wss://ethereum-rpc.publicnode.com",
    logChunk: 20,
    blockSeconds: 12,
    settleMs: 30,
    relays: [
      { url: "https://relay.flashbots.net", style: "flashbots" },
      { url: "https://rpc.titanbuilder.xyz", style: "flashbots" },
      { url: "https://rpc.buildernet.org", style: "flashbots" },
    ],
    tipShare: 0.7,
    native: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
    bases: {
      "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2": token("WETH", 18),
      "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": token("USDC", 6, true),
      "0xdac17f958d2ee523a2206206994597c13d831ec7": token("USDT", 6, true),
      "0x6b175474e89094c44da98b954eedeac495271d0f": token("DAI", 18, true),
    },
  },
  bsc: {
    id: 56,
    http: "https://bsc.blockrazor.xyz",
    ws: "wss://bsc-rpc.publicnode.com",
    logChunk: 20,
    blockSeconds: 0.45,
    settleMs: 35,
    relays: [
      { url: "https://puissant-builder.48.club", style: "bsc" },
      { url: "https://bsc.blockrazor.xyz", style: "bsc" },
      { url: "https://rpc.bsc.jetbldr.xyz", style: "bsc" },
    ],
    tipShare: 0.7,
    native: "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c",
    bases: {
      "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c": token("WBNB", 18),
      "0x55d398326f99059ff775485246999027b3197955": token("USDT", 18, true),
      "0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d": token("USDC", 18, true),
    },
  },
  base: {
    id: 8453,
    http: ["https://base.gateway.tenderly.co", "https://base.drpc.org", "https://1rpc.io/base"],
    ws: "wss://base.drpc.org",
    logChunk: 100,
    blockSeconds: 0.2,
    settleMs: 20,
    send: "https://mainnet-sequencer.base.org",
    native: "0x4200000000000000000000000000000000000006",
    bases: {
      "0x4200000000000000000000000000000000000006": token("WETH", 18),
      "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913": token("USDC", 6, true),
    },
  },
  arbitrum: {
    id: 42161,
    http: "https://arb1.arbitrum.io/rpc",
    ws: "wss://arbitrum-one-rpc.publicnode.com",
    logChunk: 200,
    blockSeconds: 0.25,
    settleMs: 10,
    send: "https://arb1-sequencer.arbitrum.io/rpc",
    native: "0x82af49447d8a07e3bd95bd0d56f35241523fbab1",
    bases: {
      "0x82af49447d8a07e3bd95bd0d56f35241523fbab1": token("WETH", 18),
      "0xaf88d065e77c8cc2239327c5edb3a432268e5831": token("USDC", 6, true),
      "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9": token("USDT", 6, true),
      "0xff970a61a04b1ca14834a43f5de4533ebddb5cc8": token("USDC.e", 6, true),
    },
  },
  optimism: {
    id: 10,
    http: "https://mainnet.optimism.io",
    ws: "wss://optimism-rpc.publicnode.com",
    logChunk: 100,
    blockSeconds: 2,
    settleMs: 15,
    send: "https://mainnet-sequencer.optimism.io",
    native: "0x4200000000000000000000000000000000000006",
    bases: {
      "0x4200000000000000000000000000000000000006": token("WETH", 18),
      "0x0b2c639c533813f4aa9d7837caf62653d097ff85": token("USDC", 6, true),
      "0x94b008aa00579c1307b0ef2c499ad98a8ce58e58": token("USDT", 6, true),
      "0x7f5c764cbc14f9669b88837ca1490cca17c31607": token("USDC.e", 6, true),
    },
  },
  polygon: {
    id: 137,
    http: "https://polygon.gateway.tenderly.co",
    ws: "wss://polygon-bor-rpc.publicnode.com",
    logChunk: 100,
    blockSeconds: 1.5,
    settleMs: 30,
    native: "0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270",
    bases: {
      "0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270": token("WPOL", 18),
      "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359": token("USDC", 6, true),
      "0x2791bca1f2de4661ed88a30c99a7a9449aa84174": token("USDC.e", 6, true),
      "0xc2132d05d31c914a87c6611c10748aeb04b58e8f": token("USDT", 6, true),
      "0x7ceb23fd6bc0add59e62ac25578270cff1b9f619": token("WETH", 18),
    },
  },
  avalanche: {
    id: 43114,
    http: "https://api.avax.network/ext/bc/C/rpc",
    ws: "wss://avalanche-c-chain-rpc.publicnode.com",
    logChunk: 40,
    blockSeconds: 1,
    native: "0xb31f66aa3c1e785363f0875a1b74e27b85fd66c7",
    bases: {
      "0xb31f66aa3c1e785363f0875a1b74e27b85fd66c7": token("WAVAX", 18),
      "0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e": token("USDC", 6, true),
      "0x9702230a8ea53601f5cd2dc00fdbc13d4df4a8c7": token("USDt", 6, true),
    },
  },
  sonic: {
    id: 146,
    http: "https://rpc.soniclabs.com",
    ws: "wss://sonic-rpc.publicnode.com",
    logChunk: 200,
    blockSeconds: 2,
    native: "0x039e2fb66102314ce7b64ce5ce3e5183bc94ad38",
    bases: {
      "0x039e2fb66102314ce7b64ce5ce3e5183bc94ad38": token("wS", 18),
      "0x29219dd400f2bf60e5a23d13be72b486d4038894": token("USDC", 6, true),
    },
  },
  linea: {
    id: 59144,
    http: "https://rpc.linea.build",
    ws: "wss://linea-rpc.publicnode.com",
    logChunk: 200,
    blockSeconds: 12,
    native: "0xe5d7c2a44ffddf6b295a15c148167daaaf5cf34f",
    bases: {
      "0xe5d7c2a44ffddf6b295a15c148167daaaf5cf34f": token("WETH", 18),
      "0x176211869ca2b568f2a7d4ee941e073a821ee1ff": token("USDC", 6, true),
      "0xa219439258ca9da29e9cc4ce5596924745e12b93": token("USDT", 6, true),
    },
  },
  unichain: {
    id: 130,
    http: "https://mainnet.unichain.org",
    ws: "wss://unichain-rpc.publicnode.com",
    logChunk: 200,
    blockSeconds: 1,
    native: "0x4200000000000000000000000000000000000006",
    bases: {
      "0x4200000000000000000000000000000000000006": token("WETH", 18),
      "0x078d782b760474a361dda0af3839290b0ef57ad6": token("USDC", 6, true),
    },
  },
};
