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
// `v4` is Uniswap V4 on the chain: its PoolManager, the one contract that holds
// every V4 pool, and its PositionManager, which is asked what a pool is made of.
//
// `infinity` is PancakeSwap Infinity on the chain: the manager of its
// concentrated-liquidity pools and the Vault that holds their tokens. Algebra
// pools (QuickSwap, Camelot, THENA...) need no setting: they are recognised by
// how they answer.
//
// `settleMs` is how long to wait for more events of a block before acting on
// those that arrived: the longest pause seen between events of the same block
// in 99 blocks out of 100, measured on the public WebSocket nodes. Acting on
// half a block means judging a market that does not exist yet. A block that
// still arrives in two parts is handled in two parts.

const token = (symbol, decimals, stable = false) => ({ symbol, decimals, stable });

/** The chains the bot knows, by the name given on the command line. The fields are explained above. */
export const CHAINS = {
  ethereum: {
    id: 1,
    v4: { manager: "0x000000000004444c5dc75cb358380d2e3de08a90", positions: "0xbd216513d74c8cf14cf4747e6aaa6420ff64ee9e" },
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
    // MEV-Share: where transactions that ask to be backrun are announced, and where bundles behind them go.
    mevshare: { stream: "https://mev-share.flashbots.net", relays: ["https://relay.flashbots.net"] },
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
    v4: { manager: "0x28e2ea090877bf75740558f6bfb36a5ffee9e9df", positions: "0x7a4a5c919ae2541aed11041a1aeee68f1287f95b" },
    infinity: { manager: "0xa0ffb9c1ce1fe56963b0321b32e7a0302114058b", vault: "0x238a358808379702088667322f80ac48bad5e6c4" },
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
    v4: { manager: "0x498581ff718922c3f8e6a244956af099b2652b2b", positions: "0x7c5f5a4bbd8fd63184577525326123b519429bdc" },
    infinity: { manager: "0xa0ffb9c1ce1fe56963b0321b32e7a0302114058b", vault: "0x238a358808379702088667322f80ac48bad5e6c4" },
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
    v4: { manager: "0x360e68faccca8ca495c1b759fd9eee466db9fb32", positions: "0xd88f38f930b7952f2db2432cb002e7abbf3dd869" },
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
    v4: { manager: "0x9a13f98cb987694c9f086b1f5eb990eea8264ec3", positions: "0x3c3ea4b57a46241e54610e5f022e5c45859a1017" },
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
    v4: { manager: "0x67366782805870060151383f4bbff9dab53e5cd6", positions: "0x1ec2ebf4f37e7363fdfe3551602425af0b3ceef9" },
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
    v4: { manager: "0x06380c0e0912312b5150364b9dc4542ba0dbbc85", positions: "0xb74b1f14d2754acfcbbe1a221023a5cf50ab8acd" },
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
    v4: { manager: "0x1f98400000000000000000000000000000000004", positions: "0x4529a01c7a0410167c5740c487a8de60232617bf" },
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

  // Added after the survey of less crowded chains (December 2026). Their public nodes were checked
  // with npm run check:chains; none of them has been measured for long.
  monad: {
    id: 143,
    v4: { manager: "0x188d586ddcf52439676ca21a244753fa19f9ea8e", positions: "0x5b7ec4a94ff9bedb700fb82ab09d5846972f4016" },
    http: ["https://rpc2.monad.xyz", "https://monad-rpc.huginn.tech", "https://monad-mainnet-rpc.spidernode.net"],
    ws: "wss://rpc.monad.xyz",
    logChunk: 500,
    blockSeconds: 0.3,
    native: "0x3bd359c1119da7da1d913d1c4d2b7c461115433a",
    bases: {
      "0x3bd359c1119da7da1d913d1c4d2b7c461115433a": token("WMON", 18),
      "0x754704bc059f8c67012fed69bc8a327a5aafb603": token("USDC", 6, true),
      "0x00000000efe302beaa2b3e6e1b18d08d69a9012a": token("AUSD", 6, true),
    },
  },
  hyperevm: {
    id: 999,
    v4: { manager: "0x12d4fd9c5dedd00ab8a0bce2cf0167bbf94b6b1f", positions: "0x0d7ab5b3db668128aff6f70c4ebc71d7d4da9bf9" },
    http: ["https://rpc.hyperliquid.xyz/evm", "https://rpc.hypurrscan.io", "https://hyperliquid-json-rpc.stakely.io"],
    ws: "wss://hyperliquid.drpc.org",
    logChunk: 500,
    blockSeconds: 1,
    native: "0x5555555555555555555555555555555555555555",
    bases: {
      "0x5555555555555555555555555555555555555555": token("WHYPE", 18),
      "0xb88339cb7199b77e23db6e890353e22632ba630f": token("USDC", 6, true),
      "0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb": token("USDT0", 6, true),
    },
  },
  robinhood: {
    id: 4663,
    v4: { manager: "0x8366a39cc670b4001a1121b8f6a443a643e40951", positions: "0x58daec3116aae6d93017baaea7749052e8a04fa7" },
    http: ["https://rpc-robinhood.blockmachine.io", "https://robinhood.api.pocket.network"],
    ws: "wss://robinhood-rpc.publicnode.com",
    logChunk: 1000,
    blockSeconds: 0.1,
    native: "0x0bd7d308f8e1639fab988df18a8011f41eacad73",
    bases: {
      "0x0bd7d308f8e1639fab988df18a8011f41eacad73": token("WETH", 18),
      "0x5fc5360d0400a0fd4f2af552add042d716f1d168": token("USDG", 6, true),
    },
  },
  cronos: {
    id: 25,
    http: ["https://evm.cronos.org", "https://rpc.vvs.finance"],
    ws: "wss://cronos-evm-rpc.publicnode.com",
    logChunk: 2000,
    blockSeconds: 0.5,
    native: "0x5c7f8a570d578ed84e63fdfa7b1ee72deae1ae23",
    bases: {
      "0x5c7f8a570d578ed84e63fdfa7b1ee72deae1ae23": token("WCRO", 18),
      "0xc21223249ca28397b4b6541dffaecc539bff0c59": token("USDC", 6, true),
      "0x66e428c3f67a68878562e79a0234c1f83c208770": token("USDT", 6, true),
    },
  },
  mantle: {
    id: 5000,
    http: "https://rpc.mantle.xyz",
    ws: "wss://mantle-rpc.publicnode.com",
    logChunk: 2000,
    blockSeconds: 2,
    native: "0x78c1b0c915c4faa5fffa6cabf0219da63d7f4cb8",
    bases: {
      "0x78c1b0c915c4faa5fffa6cabf0219da63d7f4cb8": token("WMNT", 18),
      "0x779ded0c9e1022225f8e0630b35a9b54be713736": token("USDT0", 6, true),
      "0x09bc4e0d864854c6afb6eb9a9cdf58ac190d0df9": token("USDC", 6, true),
      "0x201eba5cc46d216ce6dc03f6a759e8e766e956ae": token("USDT", 6, true),
      "0xdeaddeaddeaddeaddeaddeaddeaddeaddead1111": token("WETH", 18),
    },
  },
  xlayer: {
    id: 196,
    v4: { manager: "0x360e68faccca8ca495c1b759fd9eee466db9fb32", positions: "0xcf1eafc6928dc385a342e7c6491d371d2871458b" },
    http: ["https://xlayerrpc.okx.com", "https://rpc.xlayer.tech", "https://xlayer.drpc.org"],
    ws: "wss://xlayer.drpc.org",
    logChunk: 100,
    blockSeconds: 1,
    native: "0xe538905cf8410324e03a5a23c1c177a474d59b2b",
    bases: {
      "0xe538905cf8410324e03a5a23c1c177a474d59b2b": token("WOKB", 18),
      "0x4ae46a509f6b1d9056937ba4500cb143933d2dc8": token("USDG", 6, true),
      "0x779ded0c9e1022225f8e0630b35a9b54be713736": token("USDT0", 6, true),
      "0xb6ceceab302e2e4948951ee7843fc24e92933061": token("USDC", 6, true),
    },
  },
  arc: {
    id: 5042,
    v4: { manager: "0x8366a39cc670b4001a1121b8f6a443a643e40951", positions: "0x6049c9a0e26405c0985f9e3685c87d0ae917f82b" },
    infinity: { manager: "0xa0ffb9c1ce1fe56963b0321b32e7a0302114058b", vault: "0x238a358808379702088667322f80ac48bad5e6c4" },
    http: ["https://rpc.mainnet.arc.io", "https://rpc.quicknode.mainnet.arc.io", "https://rpc-arc.blockmachine.io"],
    ws: "wss://rpc.mainnet.arc.io",
    logChunk: 2000,
    blockSeconds: 0.5,
    native: "0x3600000000000000000000000000000000000000",
    bases: {
      "0x3600000000000000000000000000000000000000": token("USDC", 6, true),
    },
  },
  ink: {
    id: 57073,
    v4: { manager: "0x360e68faccca8ca495c1b759fd9eee466db9fb32", positions: "0x1b35d13a2e2528f192637f14b05f0dc0e7deb566" },
    http: ["https://rpc-qnd.inkonchain.com", "https://rpc-gel.inkonchain.com"],
    ws: "wss://ink-rpc.publicnode.com",
    logChunk: 1000,
    blockSeconds: 1,
    native: "0x4200000000000000000000000000000000000006",
    bases: {
      "0x4200000000000000000000000000000000000006": token("WETH", 18),
      "0x0200c29006150606b650577bbe7b6248f58470c1": token("USDT0", 6, true),
      "0xe343167631d89b6ffc58b88d6b7fb0228795491d": token("USDG", 6, true),
      "0x2d270e6886d130d724215a266106e6832161eaed": token("USDC", 6, true),
      "0xf1815bd50389c46847f0bda824ec8da914045d14": token("USDC.e", 6, true),
    },
  },
  gnosis: {
    id: 100,
    http: ["https://rpc.gnosischain.com", "https://rpc.gnosis.gateway.fm"],
    ws: "wss://rpc.gnosischain.com/wss",
    logChunk: 1000,
    blockSeconds: 5,
    native: "0xe91d153e0b41518a2ce8dd3d7944fa863463a97d",
    bases: {
      "0xe91d153e0b41518a2ce8dd3d7944fa863463a97d": token("WXDAI", 18, true),
      "0xddafbb505ad214d7b80b1f830fccc89b60fb7a83": token("USDC", 6, true),
      "0x6a023ccd1ff6f2045c3309768ead9e68f978f6e1": token("WETH", 18),
    },
  },
  flare: {
    id: 14,
    http: ["https://flare-api.flare.network/ext/C/rpc", "https://rpc.ankr.com/flare"],
    ws: "wss://flare-api.flare.network/ext/C/ws",
    logChunk: 2000,
    blockSeconds: 1.1,
    native: "0x1d80c49bbbcd1c0911346656b529df9e5c2f783d",
    bases: {
      "0x1d80c49bbbcd1c0911346656b529df9e5c2f783d": token("WFLR", 18),
      "0xe7cd86e13ac4309349f30b3435a9d337750fc82d": token("USDT0", 6, true),
      "0xfbda5f676cb37624f28265a144a48b0d6e87d3b6": token("USDC.e", 6, true),
    },
  },
  celo: {
    id: 42220,
    v4: { manager: "0x288dc841a52fca2707c6947b3a777c5e56cd87bc", positions: "0xf7965f3981e4d5bc383bfbcb61501763e9068ca9" },
    http: "https://forno.celo.org",
    ws: "wss://forno.celo.org/ws",
    logChunk: 2000,
    blockSeconds: 1,
    native: "0x471ece3750da237f93b8e339c536989b8978a438",
    bases: {
      "0x471ece3750da237f93b8e339c536989b8978a438": token("CELO", 18),
      "0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e": token("USDT", 6, true),
      "0xceba9300f2b948710d2653dd7b07f33a8b32118c": token("USDC", 6, true),
      "0x765de816845861e75a25fca122bb6898b8b1282a": token("USDm", 18, true),
    },
  },
  berachain: {
    id: 80094,
    http: "https://rpc.berachain.com",
    ws: "wss://berachain-rpc.publicnode.com",
    logChunk: 2000,
    blockSeconds: 2,
    native: "0x6969696969696969696969696969696969696969",
    bases: {
      "0x6969696969696969696969696969696969696969": token("WBERA", 18),
      "0x549943e04f40284185054145c6e4e9568c1d3241": token("USDC.e", 6, true),
      "0xfcbd14dc51f0a4d49d5e53c2e0950e0bc26d0dce": token("BUSD", 18, true),
      "0x779ded0c9e1022225f8e0630b35a9b54be713736": token("USDT0", 6, true),
    },
  },
  plasma: {
    id: 9745,
    http: "https://rpc.plasma.to",
    ws: "wss://rpc.plasma.to",
    logChunk: 2000,
    blockSeconds: 1,
    native: "0x6100e367285b01f48d07953803a2d8dca5d19873",
    bases: {
      "0x6100e367285b01f48d07953803a2d8dca5d19873": token("WXPL", 18),
      "0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb": token("USDT0", 6, true),
    },
  },
  sei: {
    id: 1329,
    http: ["https://evm-rpc.sei-apis.com", "https://sei-evm-rpc.stakeme.pro"],
    ws: "wss://evm-ws.sei-apis.com",
    logChunk: 1000,
    blockSeconds: 0.47,
    native: "0xe30fedd158a2e3b13e9badaeabafc5516e95e8c7",
    bases: {
      "0xe30fedd158a2e3b13e9badaeabafc5516e95e8c7": token("WSEI", 18),
      "0xe15fc38f6d8c56af07bbcbe3baf5708a2bf42392": token("USDC", 6, true),
      "0x9151434b16b9763660705744891fa906f660ecc5": token("USDT0", 6, true),
    },
  },
  kaia: {
    id: 8217,
    http: ["https://public-en.node.kaia.io", "https://kaia.api.pocket.network"],
    ws: "wss://public-en.node.kaia.io/ws",
    logChunk: 2000,
    blockSeconds: 1,
    native: "0x19aac5f612f524b754ca7e7c41cbfa2e981a4432",
    bases: {
      "0x19aac5f612f524b754ca7e7c41cbfa2e981a4432": token("WKLAY", 18),
      "0xd077a400968890eacc75cdc901f0356c943e4fdb": token("USDT", 6, true),
    },
  },
  ronin: {
    id: 2020,
    http: ["https://ronin.gateway.tenderly.co", "https://api.roninchain.com/rpc"],
    ws: "wss://ronin.gateway.tenderly.co",
    logChunk: 100,
    blockSeconds: 2,
    native: "0xe514d9deb7966c8be0ca922de8a064264ea6bcd4",
    bases: {
      "0xe514d9deb7966c8be0ca922de8a064264ea6bcd4": token("WRON", 18),
      "0x0b7007c13325c48911f73a2dad5fa5dcbf808adc": token("USDC", 6, true),
    },
  },
  morph: {
    id: 2818,
    http: ["https://rpc-quicknode.morphl2.io", "https://rpc.morphl2.io"],
    ws: "wss://rpc-quicknode.morphl2.io",
    logChunk: 2000,
    blockSeconds: 1.8,
    native: "0x5300000000000000000000000000000000000011",
    bases: {
      "0x5300000000000000000000000000000000000011": token("WETH", 18),
      "0xcfb1186f4e93d60e60a8bdd997427d1f33bc372b": token("USDC", 6, true),
      "0xc7d67a9cbb121b3b0b9c053dd9f469523243379a": token("USDT", 6, true),
      "0xe7cd86e13ac4309349f30b3435a9d337750fc82d": token("USDT0", 6, true),
    },
  },
  fraxtal: {
    id: 252,
    http: ["https://rpc.frax.com", "https://fraxtal.gateway.tenderly.co"],
    ws: "wss://fraxtal-rpc.publicnode.com",
    logChunk: 1000,
    blockSeconds: 2,
    native: "0xfc00000000000000000000000000000000000002",
    bases: {
      "0xfc00000000000000000000000000000000000002": token("WFRAX", 18),
      "0xfc00000000000000000000000000000000000001": token("frxUSD", 18, true),
    },
  },
  worldchain: {
    id: 480,
    v4: { manager: "0xb1860d529182ac3bc1f51fa2abd56662b7d13f33", positions: "0xc585e0f504613b5fbf874f21af14c65260fb41fa" },
    http: "https://worldchain-mainnet.g.alchemy.com/public",
    ws: "wss://worldchain-mainnet.g.alchemy.com/public",
    logChunk: 50,
    blockSeconds: 2,
    native: "0x4200000000000000000000000000000000000006",
    bases: {
      "0x4200000000000000000000000000000000000006": token("WETH", 18),
      "0x79a02482a880bce3f13e09da970dc34db4cd24d1": token("USDC", 6, true),
    },
  },
};
