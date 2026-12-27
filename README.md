<div align="center">

# Arbitrage Bot and Sandwich Detector

**Atomic DEX arbitrage on 29 EVM chains.**<br>
One transaction, no trading capital, and the trade is undone unless it profits.

[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)
![Node 22.9+](https://img.shields.io/badge/node-22.9%2B-brightgreen)
![Solidity 0.8.28](https://img.shields.io/badge/solidity-0.8.28-363636)
![29 chains](https://img.shields.io/badge/chains-29-blue)
![174 tests](https://img.shields.io/badge/tests-174%20passing-brightgreen)
[![Stars](https://img.shields.io/github/stars/bytes0xcr6/Front-Running-Bot?style=social)](https://github.com/bytes0xcr6/Front-Running-Bot/stargazers)

[Quick start](#quick-start) · [Features](#features) · [How it works](#how-it-works) · [Go live](#go-live) · [Docs](#docs)

</div>

## Quick start

```bash
git clone https://github.com/bytes0xcr6/Front-Running-Bot
cd Front-Running-Bot
npm install
npm start base
```

That is a **simulation**: no key, no contract, no money. The bot follows the chain and rehearses every trade it would make against the real pools:

```
base dry run: 625 pools known after 4917 ms, min profit $0.02
base #75977571 +$0.1244 in USDC (gas $0.006) 0xff8626(v3) > 0xfa3d38(v3), 348 ms after the events arrived
```

Needs [Node.js](https://nodejs.org/) 22.9 or newer. Swap `base` for any of the [29 chains](#supported).

## Features

| | Feature | What it means |
| :-: | --- | --- |
| 🔁 | **Atomic arbitrage** | Finds the same tokens priced differently in 2 or 3 pools and closes the gap in a single transaction: all of it happens, or none. |
| 💸 | **No trading capital** | The first pool lends what the trade needs and is repaid inside the same transaction. You only fund gas. |
| 🛡️ | **Undone unless it profits** | The contract checks the profit on chain and reverts the trade if it is not there. |
| 🧪 | **Simulation by default** | Nothing is sent until you add `--live`. |
| 🔒 | **Private sending** | Bundles to block builders on Ethereum and BSC (a late trade costs nothing), straight to the sequencer on Base, Arbitrum and Optimism. |
| 🎯 | **MEV-Share backruns** | On Ethereum, trades right behind transactions announced by MEV-Share. Always behind, never in front. |
| 🧠 | **Learns from its results** | Tunes how much it offers to be ordered first, and stops at a daily loss limit you set. |
| ⚡ | **Fast** | About 1 ms to decide per block on Ethereum, 0.04 ms on Base. |
| 📼 | **Record and replay** | Record what the bot sees, then study who won each gap or benchmark your changes offline. |
| 🕵️ | **Sandwich detector** | A second, read-only program that reports sandwich attacks on PancakeSwap as they land. |

## How it works

```mermaid
flowchart LR
    A([New block]) --> B[Read every<br>pool's events]
    B --> C[Find price gaps<br>in cycles of 2-3 pools]
    C --> D[Rehearse the trade<br>on the node]
    D --> E{Profit<br>after gas?}
    E -- no --> F([Skip])
    E -- yes --> G[Contract: borrow,<br>trade, repay]
    G --> H([Profit to the owner])
```

The bot acts on **confirmed** blocks: it does not read the public mempool and does not trade in front of or around anybody. More in [How it works](docs/how-it-works.md).

## Supported

| Exchange family | Examples |
| --- | --- |
| Uniswap V2 style | Uniswap V2, PancakeSwap V2 and their forks |
| Uniswap V3 style | Uniswap V3, PancakeSwap V3, Aerodrome Slipstream |
| Uniswap V4 | Pools without hooks, and with hooks that only watch |
| Algebra | QuickSwap, Camelot, THENA |
| PancakeSwap Infinity | Concentrated liquidity pools |

<details>
<summary><b>The 29 chains</b></summary>

<br>

V2, V3 and Algebra style pools are followed on every chain.

| Chain | Uniswap V4 | PancakeSwap Infinity | How trades are sent |
| --- | :-: | :-: | --- |
| `ethereum` | ✅ |  | 🔒 private bundles |
| `bsc` | ✅ | ✅ | 🔒 private bundles |
| `base` | ✅ | ✅ | ⚡ straight to the sequencer |
| `arbitrum` | ✅ |  | ⚡ straight to the sequencer |
| `optimism` | ✅ |  | ⚡ straight to the sequencer |
| `polygon` | ✅ |  | public |
| `avalanche` | ✅ |  | public |
| `sonic` |  |  | public |
| `linea` |  |  | public |
| `unichain` | ✅ |  | public |
| `monad` | ✅ |  | public |
| `hyperevm` | ✅ |  | public |
| `robinhood` | ✅ |  | public |
| `cronos` |  |  | public |
| `mantle` |  |  | public |
| `xlayer` | ✅ |  | public |
| `arc` | ✅ | ✅ | public |
| `ink` | ✅ |  | public |
| `gnosis` |  |  | public |
| `flare` |  |  | public |
| `celo` | ✅ |  | public |
| `berachain` |  |  | public |
| `plasma` |  |  | public |
| `sei` |  |  | public |
| `kaia` |  |  | public |
| `ronin` |  |  | public |
| `morph` |  |  | public |
| `fraxtal` |  |  | public |
| `worldchain` | ✅ |  | public |

Another chain? `npm start my-chain.json`, with the fields of an entry in `arb/chains.mjs`.

</details>

## Go live

```bash
PRIVATE_KEY=0x... OWNER=0x... npm run arb:deploy base   # 1. deploy your contract
cp .env.example .env                                    # 2. put PRIVATE_KEY and EXECUTOR in it
npm start base -- --live                                # 3. trade
```

| Key | What it does | Where to keep it |
| --- | --- | --- |
| `OWNER` | Receives every profit | Offline, in a hardware wallet |
| `PRIVATE_KEY` (operator) | Signs the trades. Holds gas money only | On the machine that runs the bot |

Outside private bundles, a trade that arrives late costs its gas: `MAX_DAILY_LOSS_USD` (default 5) stops the bot there. Use a node of your own (`RPC_HTTP`, `RPC_WS`) and read [SECURITY.md](SECURITY.md) before you fund a key. Step by step in [Using the bot](docs/usage.md#going-live).

<details>
<summary><b>Backruns through MEV-Share (Ethereum)</b></summary>

<br>

```bash
MEVSHARE=1 npm start ethereum              # says what it would offer, sends nothing
MEVSHARE=1 npm start ethereum -- --live    # sends the bundles
```

```
ethereum hint 0x3ba5e08a 0x3cccdb(v3) > 0x0ea25c(v2): a gap of $26.10 (gas $0.85): 70% offered, $17.68, keeping $7.57
```

Each bundle is the announced transaction first and the bot's trade behind it. A bundle that loses its place is not included and costs nothing. `BACKRUN_SHARE` (default 0.7) sets how much of the gain is offered for the place. Details in [Using the bot](docs/usage.md#backruns-through-mev-share).

</details>

<details>
<summary><b>Commands</b></summary>

<br>

| Command | What it does |
| --- | --- |
| `npm start <chain>` | The bot, in simulation |
| `npm start <chain> -- --live` | The bot, sending trades |
| `npm run arb:deploy <chain>` | Deploys the contract |
| `npm run detect` | The sandwich detector |
| `npm test` | 174 tests on local chains, no network needed |
| `npm run test:fork` | The tests on local copies of six real chains |
| `npm run check:chains` | Checks every chain's public nodes and addresses |
| `npm run study <recording>` | Who won each gap of a recording |
| `npm run bench [recording]` | Time to decide per block |

All of them in the [reference](docs/reference.md#commands-and-settings).

</details>

<details>
<summary><b>Settings you will use most</b></summary>

<br>

Environment variables, in `.env` or before the command. All optional in simulation.

| Setting | Meaning | Default |
| --- | --- | --- |
| `RPC_HTTP`, `RPC_WS` | Your own node | the chain's public nodes |
| `MIN_NET_USD` | Smallest profit after gas worth acting on | 0.02 |
| `PRIVATE_KEY`, `EXECUTOR` | Operator key and contract address, for `--live` | none |
| `TIP_SHARE` | Share of the profit offered to be ordered first | learned |
| `MAX_DAILY_LOSS_USD` | Gas lost in 24 hours after which nothing more is sent | 5 |
| `ARB_LOG` | A file with one JSON line per opportunity and transaction | none |
| `ARB_CAPTURE` | Record what the bot sees, for `study` and `bench` | none |
| `MEVSHARE=1` | Plan backruns behind MEV-Share hints | off |

Every setting in the [reference](docs/reference.md#commands-and-settings) and in `.env.example`.

</details>

<details>
<summary><b>Sandwich detector</b></summary>

<br>

```bash
npm run detect
```

```
Sandwich in block 141817560, WBNB -> POPCZ
  Attacker  0x07d9fe3e5f317c1facb985e1dee13fcec59777a3
  Buys      0.183311 WBNB
  Victim    0.62763 WBNB
```

Read-only: it watches PancakeSwap on BNB Smart Chain and never sends a transaction. More in [How it works](docs/how-it-works.md#sandwich-detector).

</details>

## Docs

| Guide | What is inside |
| --- | --- |
| 📘 [Using the bot](docs/usage.md) | Simulation, going live, MEV-Share backruns |
| ⚙️ [How it works](docs/how-it-works.md) | The bot block by block, the contract, learning, speed |
| 📑 [Reference](docs/reference.md) | Every command, setting, file and test |
| 📊 [Measurements](docs/measurements.md) | What was measured on real chains, with the commands to measure again |
| 🔐 [Security](SECURITY.md) | Keys, and how to report a vulnerability |
| 🤝 [Contributing](CONTRIBUTING.md) | How to set up and what a change needs |

## Contributing

Issues and pull requests are welcome: start with [CONTRIBUTING.md](CONTRIBUTING.md). If the project is useful to you, a ⭐ helps others find it.

## License

[MIT](LICENSE)
