# Reference

Every command, every setting, every file and every test.

Back to the [README](../README.md).

- [Commands and settings](#commands-and-settings)
- [Repository layout](#repository-layout)
- [Tests](#tests)

## Commands and settings

| Command | What it does | Touches a real network? |
| --- | --- | --- |
| `npm start <chain>` | The arbitrage bot, in simulation. | Reads only |
| `npm run arb <chain>` | The same as `npm start <chain>`. | Reads only |
| `npm start <chain> -- --live` | The same, sending trades. Needs `PRIVATE_KEY` and `EXECUTOR`. | **Sends transactions** |
| `MEVSHARE=1 npm start ethereum` | Also plans backruns behind MEV-Share hints; add `-- --live` to send the bundles. | Reads only; **sends** with `--live` |
| `npm run arb:deploy <chain>` | Deploys the contract. Needs `PRIVATE_KEY`; `OWNER` and `OPERATOR` default to it. | **Sends one transaction** |
| `npm run detect` | The sandwich detector. | Reads only |
| `npm test` | The tests, on local chains. Needs no network. | No |
| `npm run test:fork` | The tests on local copies of six real chains (`FORK=base node --test test/arb.fork.test.mjs` for one). | Reads only |
| `npm run check:chains` | Checks that every chain's public nodes and addresses are what `arb/chains.mjs` says. | Reads only |
| `npm run build:contract` | Compiles `contracts/` and writes `arb/ArbExecutor.json`. Run it after changing the contract. | No |
| `npm run study <recording>` | The census of a recording made with `ARB_CAPTURE`. | No |
| `npm run bench [recording]` | Time to decide per block, on a recording. | No |
| `npm run mevshare -- listen <file> [minutes]` | Writes down the MEV-Share hints heard. | Reads only |
| `npm run mevshare -- report <hints> <recording>` | What those hints offered. `--replay N` tries the N largest gaps on local copies of their blocks; `--bundle` and `--blind` build the bundle from the hint. | Reads only |
| `npm run learn:eval <logs>` | How good the bot's learning was, on the logs of past runs. | No |

Settings are environment variables. Put them in `.env` (copy `.env.example`), or before the command. All are optional in simulation.

| Setting | For | Meaning | Default |
| --- | --- | --- | --- |
| `RPC_HTTP`, `RPC_WS` | the bot and its scripts | Your own node. `RPC_HTTP` may list several, separated by commas. | the chain's public nodes |
| `CHAIN` | `npm start` | The chain, when it is not given on the command line. | none |
| `MIN_NET_USD` | `npm start` | Smallest profit after gas worth acting on. | 0.02 |
| `ARB_LOG` | `npm start` | A file that gets one JSON line per opportunity, rejection, transaction and backrun. | none |
| `ARB_CAPTURE` | `npm start` | A file to record what the bot sees, for `npm run study` and `npm run bench`. Written when the bot stops. | none |
| `ARB_MODEL` | `npm start` | Where what the bot learns is kept. `0`: learn nothing. | `.arb/model-<chain>.json` |
| `V4=0`, `INFINITY=0` | `npm start`, `study`, `bench` | Leave Uniswap V4 or PancakeSwap Infinity out. | on where the chain has them |
| `BACKFILL_SECONDS` | `npm start` | How far back to read events at the start, to know the pools before the first block. | 300 |
| `SETTLE_MS` | `npm start` | How long to wait for the rest of a block's events before acting on them. | per chain, else 40 |
| `DEBUG=1` | `npm start` | Also print the trades the node refused, and why. | off |
| `PRIVATE_KEY` | `--live`, `arb:deploy` | The operator's key (for `arb:deploy`, the key that pays for the deployment). It only ever needs gas money. | none |
| `EXECUTOR` | `--live` | The address of the contract you deployed. | none |
| `OWNER`, `OPERATOR` | `arb:deploy` | Who receives the profits, and who may run trades. | the deployer |
| `TIP_SHARE` | `--live` | Share of the expected profit offered to be ordered first. Setting it stops the bot from learning it. | learned, from 0.7 with builders, else 0.3 |
| `MAX_DAILY_LOSS_USD` | `--live` | Gas lost on late trades in 24 hours after which nothing more is sent. | 5 |
| `PRIVATE=0` | `--live` | Send in public even where builders take bundles. | bundles where available |
| `RELAYS`, `RELAY_STYLE` | `--live` | Your own list of builders (`RELAY_STYLE=bsc` for BSC ones). | the chain's list |
| `RELAY_KEY` | `--live` | Key that signs requests to builders and to MEV-Share. Needs no funds. | the operator key |
| `RPC_SEND` | `--live` | Where to send transactions when not in bundles. | the chain's sequencer, else `RPC_HTTP` |
| `QUICK=0` | `--live` | Always wait for the node's rehearsal before sending. | off |
| `MEVSHARE=1` | `npm start ethereum` | Listen to MEV-Share and plan backruns. | off |
| `BACKRUN_SHARE` | `MEVSHARE=1` | Part of what a backrun makes above its gas offered for the place. | 0.7 |
| `BACKRUN_MIN_USD` | `MEVSHARE=1` | The least a gap of known size must be worth to bid for it. | 0.5 |
| `BACKRUN_BLIND=0` | `MEVSHARE=1` | Leave alone the hints that name only a pool. | on |
| `BACKRUN_KEY`, `BACKRUN_EXECUTOR` | `MEVSHARE=1 --live` | An operator key and a contract only for backruns. | the same as the ordinary trades |
| `MEVSHARE_STREAM`, `MEVSHARE_RELAY` | `MEVSHARE=1`, `npm run mevshare` | Another stream of hints, another node to send bundles to. | Flashbots' |
| `FORK_RPC` | `npm run mevshare -- report --replay` | Nodes that still hold the recorded blocks, separated by commas. | `RPC_HTTP`, else the chain's |
| `LOSS_USD`, `SHARE` | `npm run learn:eval` | What a late look costs, and the share offered, when scoring the learning. | 0.01, 0.3 |
| `WSS` | `npm run detect` | A BNB Smart Chain WebSocket node. | a public one |
| `FORK` | `npm run test:fork` | Which chain to copy: `ethereum`, `base`, `bsc`, `unichain`, `polygon`, `arbitrum` or `all`. | none: the fork tests are skipped |

A test (`test/docs.test.mjs`) fails when the code reads a setting that these documents or `.env.example` do not name, when a command is missing, or when a link in them leads nowhere.

## Repository layout

```
arb/                 the arbitrage bot
contracts/           ArbExecutor.sol, and helper contracts for the tests in contracts/test/
scripts/             commands: deploy, build, measure
test/                the tests, their local chain (helpers/) and a recording of Base (fixtures/)
docs/                measurements.md: everything that was measured, with the commands
bot.js, detector.js  the sandwich detector (read-only)
.env.example         every setting, commented
```

| File | What it is |
| --- | --- |
| `arb/run.mjs` | The program: `npm start <chain>`. Reads the settings, follows the chain, prints and logs, and in live mode sends. |
| `arb/chains.mjs` | The 29 chains: public nodes, base tokens, block builders, V4 and Infinity addresses. |
| `arb/node.mjs` | The connection: JSON-RPC over HTTP, and pool events grouped by block over WebSocket or by polling. |
| `arb/events.mjs` | The pool events the bot follows and how to read them. |
| `arb/book.mjs` | Every pool seen, with its price, liquidity and fee, kept current from events. |
| `arb/loader.mjs` | Reads from the chain what a pool is (tokens, fee, state, ticks), many pools per request. |
| `arb/math.mjs` | The pools' own integer arithmetic: V2, and V3 step by step across ticks. |
| `arb/cycles.mjs` | Cycles of two and three pools, and how much to put through each. |
| `arb/engine.mjs` | Turns a block's events into a ranked list of trades. |
| `arb/bot.mjs` | The bot without networking of its own: give it a block's events, it answers with the trades the node confirmed. |
| `arb/executor.mjs` | Builds the calls to the contract and rehearses them on the node. |
| `arb/send.mjs` | Sends a trade (private bundle, sequencer or public) and reports how it ended. |
| `arb/learn.mjs` | What the bot learns from its results, and the daily loss limit. |
| `arb/mevshare.mjs` | Reads the MEV-Share stream and its hints. |
| `arb/backrun.mjs` | Plans a trade behind an announced transaction, builds the bundle and sends it. |
| `arb/capture.mjs` | Records what the bot sees and plays it back without a network. |
| `arb/study.mjs` | The census: follows every gap of a recording from the trade that opened it to the one that closed it. |
| `arb/mevshare-report.mjs` | What MEV-Share offered, worked out from the hints heard and a recording. |
| `arb/ArbExecutor.json` | The compiled contract (ABI and bytecode). Written by `npm run build:contract`; committed, so that running the bot needs no compiler. |
| `contracts/ArbExecutor.sol` | [The contract](how-it-works.md#the-contract). |
| `scripts/` | One file per command: see [Commands and settings](#commands-and-settings). |
| `test/helpers/chain.mjs` | A throwaway local chain with the real Uniswap V2, V3 and V4, Algebra and PancakeSwap Infinity contracts. |
| `test/helpers/mevshare.mjs` | A stand-in for the MEV-Share node and its builder, with the real node's rules. |

Every file starts with a comment that says what it is for. To add a chain, add an entry to `arb/chains.mjs` (or pass a JSON file with the same fields: `npm start my-chain.json`) and run `npm run check:chains`.

## Tests

```
npm test
```

| File | What it proves |
| --- | --- |
| `test/arb.e2e.test.mjs` | On a local chain with the real Uniswap V2 and V3 contracts: the bot finds each kind of cycle, the profit received equals the profit predicted to the last unit (also across several V3 ticks), `attempt` sizes the trade as the bot does and stops cheaply when the gap is gone, trusted pools are traded without a rehearsal, the deploy script works, and the contract resists hostile pools and a stolen key. |
| `test/arb.v4.test.mjs` | On a local chain with the real Uniswap V4 PoolManager: V4 against V2, V3 and another V4 pool, pools that hold ETH itself, a V4 pool in the middle of three swaps, trades across ticks read from the PoolManager's storage, a protocol fee that differs each way, a pool learned from its creation event alone, a hook that watches (traded, never on trust, set aside when it refuses), hooks that change amounts (left out), `attempt` with V4, a false PoolManager and look-alike events. Each trade ends with the profit predicted, to the last unit. |
| `test/arb.dex.test.mjs` | On a local chain with Algebra's own contracts (today's version and the first one) and PancakeSwap Infinity's (its Vault and pool manager, compiled from PancakeSwap's source): each against V2 and V3 pools, trades across ticks kept each version's way, a fee that moves and is learned from the swaps, Infinity pools that hold the coin itself, a hook that watches, two Infinity pools, cycles through Uniswap V4 and Infinity in every combination, three pools of three kinds, `attempt`, and paths that name a wrong Vault. Each trade ends with the profit predicted, to the last unit. |
| `test/arb.learn.test.mjs` | The learning: it finds a rule it was never told and applies it to routes it has not seen, finds the share of the profit that is enough against a rival, refuses trades expected to lose, stops at the day's limit and starts again a day later, and remembers between runs. |
| `test/arb.live.test.mjs` | The program itself, started with `--live` against a local chain as a user would start it: it follows the chain, finds the gap a trader opens, sends the trade and the owner is paid. Once sending directly, once through a stand-in block builder. And against a rival that is always faster: each loss costs a look, the day's limit stops it after the losses it allows, and after a restart it still does not send. |
| `test/arb.send.test.mjs` | Private bundles: a winning trade is included with the agreed tip; a trade that lost the race is never included and costs not a wei; requests are signed with the identity key; BSC builders get their own format. |
| `test/arb.study.test.mjs` | The census tells arbitrage from ordinary trades and the same block from the next. |
| `test/arb.mevshare.test.mjs` | MEV-Share, without sending: hints are read as the stream gives them (one checked against the real transaction it announced), the stream is picked up again when it drops, hints are matched to the transactions that landed and to the gaps they opened, and a sandwich is told apart from a gap left for the taking. On a local chain: the contract trades right behind a transaction of which it knows only the pool, in the same block, with the cycle that runs the wrong way costing a look. |
| `test/arb.backrun.test.mjs` | Sending to MEV-Share, on a local chain with a stand-in for its node: the announced transaction is always first and gets the price it would have got alone; the builder is paid the agreed share of what the trade made and the sender is refunded; a bundle that finds nothing is left out and costs nothing; a rival who offers more wins; only bundles with the announced transaction first can be built, and unsigned or forged requests are refused; the contract refuses a backrun that would not pay for its own gas; liquidity the bot has not seen does not inflate a plan; the program itself, dry, with `--live`, with a key of its own for backruns, and with an operator that cannot pay. |
| `test/arb.unit.test.mjs` | The pool math, fee learning, sizing and the engine's choices; V4 and Infinity pool ids (each checked against a real one), fees and path encoding; the fee an Algebra swap was charged. |
| `test/arb.replay.test.mjs` | A recording of the real Base market always produces the same trades. |
| `test/arb.node.test.mjs` | The connection: moving to another node when one is busy, following blocks by polling, and asking for events in smaller groups when a node takes few kinds at once. |
| `test/detector.test.js` | The sandwich detector, on swaps recorded from BSC. |
| `test/docs.test.mjs` | The documents: every setting the code reads is explained here and in `.env.example`, every command is listed, every link leads somewhere, every file named exists. |

```
npm run test:fork
```

Copies Ethereum, BSC, Base, Unichain, Polygon and Arbitrum as they are right now (needs network), has a trader move a real pool, and checks that the bot closes the gap between real pools (Uniswap V2, V3 and V4, PancakeSwap V2, V3 and Infinity, Aerodrome, QuickSwap, Camelot) with the exact profit it predicted, both ways of sending. One of the Base markets is a real Infinity pool against a real Uniswap V4 pool. Use `FORK=base` for one chain; public nodes are slow, so one chain at a time is the reliable way.

`npm run check:chains` checks that every chain's public nodes answer and can do what the bot asks of them, that PancakeSwap Infinity's contracts are where the settings say, and that the sequencers and block builders it would send to are there (nothing is sent).

Results on 27 December 2026: `npm test` 174 of 174; and on the 26th, copies of Ethereum 12 of 12, Base 10 of 10, BSC 3 of 3, Unichain 2 of 2, Polygon 2 of 2 and Arbitrum 1 of 1, each with the profit received equal to the profit predicted (through pools that set their fee again in each block, Algebra and Slipstream, within 0.05% of it); `check:chains` 29 of 29 in one run, and in three others Arc's public WebSocket or BSC's history did not answer in time: use your own nodes.

Nothing has been sent to a real network: no contract deployed, no bundle, no transaction. That first step is yours.
