# Arbitrage Bot and Sandwich Detector

Two programs for exchanges built like Uniswap V2, V3 and V4, Algebra (QuickSwap, Camelot, THENA...) and PancakeSwap Infinity, on 29 chains:

| Program | What it does | Sends transactions? |
| --- | --- | --- |
| **Arbitrage bot** (`npm start <chain>`) | Finds the same tokens priced differently in two or three pools and closes the gap in a single transaction. | Only with `--live`. By default it only simulates. |
| **Sandwich detector** (`npm run detect`) | Reports sandwich attacks on PancakeSwap as they land in a block. | Never. |

Version 1 of this repository was a sandwich bot. Version 2 does not attack anybody's trade: the arbitrage it does happens *after* trades are confirmed, and brings pool prices back in line.

> **Status.** Research software, MIT licensed, with no warranty. The contract has not been audited by a third party. Nothing in this repository has ever been deployed or sent to a real network: every result below comes from local chains, local copies of real chains and recordings. It is not known to make money, and live mode can lose the gas you give it. Read [Is it profitable?](#is-it-profitable) and [Security](#security) before you fund a key.

## Contents

- [Is it profitable?](#is-it-profitable): what was measured, [what it would have made and with how much money](#what-it-would-have-made-and-with-how-much-money), and [what it takes](#what-you-need-for-it-to-pay)
- [Quick start: simulation](#quick-start-simulation): no key, no contract, no money
- [How it works](#how-it-works), with [Uniswap V4](#uniswap-v4), [PancakeSwap Infinity](#pancakeswap-infinity) and [Algebra](#algebra)
- [Repository layout](#repository-layout): which file does what
- [The contract](#the-contract)
- [Going live](#going-live), and [backruns through MEV-Share](#backruns-through-mev-share)
- [Commands and settings](#commands-and-settings): every command and every setting in one place
- [Learning](#learning)
- [Tests](#tests)
- [Measurements](#measurements) (in full: [docs/measurements.md](docs/measurements.md))
- [Other ways to earn](#other-ways-to-earn)
- [Speed](#speed)
- [Sandwich detector](#sandwich-detector)
- [What it does not do](#what-it-does-not-do)
- [Contributing](#contributing), [Security](#security), [License](#license)

## Is it profitable?

Measure before you believe anything, including this file. `npm run study` replays a recording of a chain and follows every price gap from the trade that opened it to the trade that closed it: who took it, how fast, and what they paid. Ten chains for 25 minutes on 26 December 2026 ([details](docs/measurements.md#who-takes-the-money)):

- **Most of the money is taken inside the block that opened the gap**, by bots that see transactions before their block is published. This bot does not do that (see [What it does not do](#what-it-does-not-do)) and does not compete for it.
- **What is left once the block is out is small and paid for dearly**: about $90 a day on Base and $160 a day on BSC *for all bots together*, and the winners gave up 80% of their gain in fees.
- **The bot's own best finds were on Ethereum**: three trades worth $8.69 in those 25 minutes, the biggest of them ($8.54) still there a whole block later. Those are won by offering block builders a share of the profit in a private bundle, which the bot now does.
- With free public nodes and public sending it is **not** profitable. What it takes to give it a chance is below; whether it then pays is something only a live trial with small amounts can tell.
- **Measured again with Uniswap V4**, eleven chains for 54 minutes the same afternoon: the bot found 66 trades that the node confirmed, 17 of them through a V4 pool, and exactly one was still there a block later. Of 232 gaps seen over the whole day, 4 lasted a block (1.7%). See [With Uniswap V4](docs/measurements.md#with-uniswap-v4) and [What to expect](docs/measurements.md#what-to-expect).
- **And again with Algebra and PancakeSwap Infinity**, seven chains for 40 minutes that evening: 73 trades the node confirmed ($10.18), 16 of them through an Algebra pool and one through an Infinity pool. Not one was still there a block later. The new pools widen what the bot sees; they do not change who gets there first. See [With Algebra and PancakeSwap Infinity](docs/measurements.md#with-algebra-and-pancakeswap-infinity) and [Other ways to earn](#other-ways-to-earn).
- **MEV-Share, listened to for 48 minutes** on Ethereum that night, nothing sent: six of the transactions it announced opened a gap this bot can close, $219 in all. Each was then tried for real on a local copy of its block, with the contract placed right behind the transaction: it collected $217 for 41 cents of gas. Two of the six ($140) were sandwiches by another bot, which is not a place to bid for; two ($77) had nobody right behind them. It is the first thing measured here that the bot could have won, and it rests on two events. See [MEV-Share, measured](docs/measurements.md#mev-share-measured).
- **Sending those bundles is now built**, the announced transaction always first, and tried on local copies of the same six blocks from the hint alone: four trades made, each for what the bot expected to the cent or better, two not offered because they would not have covered their gas. No bundle has been sent to a real network: what share of the gain wins a place is not known. See [The bundle the bot would have sent](docs/measurements.md#the-bundle-the-bot-would-have-sent).

### What it would have made, and with how much money

On the only thing measured so far that this bot could have won, [backruns through MEV-Share](#backruns-through-mev-share). Two recordings of Ethereum on 26 December 2026, 107 minutes in all. For every gap an announced transaction opened, the bundle the bot would have sent was built from the hint alone and run on a local copy of its block, offering 70% of the gain to the builder ([the tables](docs/measurements.md#the-bundle-the-bot-would-have-sent)).

**The money it needs**

| | How much | Notes |
| --- | --- | --- |
| Capital to trade with | $0 | The first pool lends what the trade needs and is repaid inside the same transaction. More money does not earn more. |
| Deploying the contract, once | About $1.50 | 3.67 million gas, at that night's price ($0.42 per million gas, which is low: it moves with the price of gas). |
| Gas for each trade | $0.04 to $0.11 | Paid only for trades that are made: a bundle that loses or finds nothing is left out and costs nothing. |
| ETH in the operator key, to pay builders | About $150 | Four of the six trades were in USDT. There the builder is paid with the operator's ETH and the profit arrives at the owner in USDT: $151 advanced over 48 minutes ($91 for the largest), $218 received. Trades that start with WETH pay the builder out of the trade and need none. |

So: **about $150 to $200 of ETH in the operator key**, most of it advanced to builders and returned as USDT to the owner.

**What it would have kept**, after the builder's share and the gas:

| If | Bundles | Kept in 107 minutes |
| --- | ---: | ---: |
| every bundle had won its place | 6 | $67.39 |
| it had won only where no bot had also traded in front of the sender (no sandwiches) | 4 | $25.40 |
| it had won only where nobody was right behind the sender on the chain | 2 | $24.96 |
| it had won none | 0 | $0.00, and nothing spent |

- **Which row is true is not known.** A place is won by offering the builder more than the others do, and no bundle has been sent. Somebody was already right behind five of the nine gaps of the second hour.
- **Nearly all of it is the first hour.** The second brought $0.44. Do not multiply either by a day: record your own.
- At a larger share the bot keeps less of each trade and wins more of them. `BACKRUN_SHARE` sets it; a dry run for a day shows who is right behind each announced transaction, before anything is risked.

On confirmed blocks alone (no MEV-Share), free public nodes: about $0 to $3 a day ([What to expect](docs/measurements.md#what-to-expect)).

### What you need for it to pay

| | What | Why | Cost |
| --- | --- | --- | --- |
| 1 | Send in private to block builders (Ethereum, BSC) | A trade that lost the race is not included and costs nothing. In public every late trade costs its gas. | Built in, free. A share of each profit goes to the builder (`TIP_SHARE`, 0.7 by default there). |
| 2 | Let the contract decide (`attempt`) on every other chain | Arriving late costs a look (about 45,000 gas) and not a failed trade (170,000 to 650,000). | Built in. |
| 3 | Your own node next to the sequencer, per chain | Deciding and signing take the bot about a millisecond; a public node adds 200 ms, which is a whole block on Base (200 ms) or Arbitrum (250 ms). | From about $500 a month per chain (Base: US East; Arbitrum: AWS us-east-2; OP Mainnet: Netherlands). |
| 4 | Gas money in the operator key, topped up | Tips are paid by the operator in the chain's coin; profits arrive at the owner in the token traded. | 0.05 ETH is enough to start on Ethereum; cents on the rollups. |
| 5 | Pools and chains the big bots ignore | On the busy pairs twenty bots bid for every cent. On Robinhood Chain, six months old, the winners paid 42% of their gain; on Base, 81%. | `npm run study` on your own recordings shows where gaps live longest. |

A node of your own costs more than the whole of Base left on the table in the measurement. Start with number 1 on Ethereum, which costs nothing to try: a bundle that does not win is never charged.

## Quick start: simulation

You need [Node.js](https://nodejs.org/) 22.9 or newer.

```
git clone https://github.com/bytes0xcr6/Front-Running-Bot
cd Front-Running-Bot
npm install
npm start base
```

Chains (29): `ethereum`, `bsc`, `base`, `arbitrum`, `optimism`, `polygon`, `avalanche`, `sonic`, `linea`, `unichain`, and, added after a survey of less crowded chains, `monad`, `hyperevm`, `robinhood`, `cronos`, `mantle`, `xlayer`, `arc`, `ink`, `gnosis`, `flare`, `celo`, `berachain`, `plasma`, `sei`, `kaia`, `ronin`, `morph`, `fraxtal`, `worldchain`. Any other chain can be run from a file: `npm start my-chain.json` (same fields as an entry of `arb/chains.mjs`).

No key, no contract and no money are needed. The bot follows the chain, and for every trade it would make it asks the node to rehearse it against the real pools:

```
[12:25:28] base dry run: 420 pools known after 2500 ms, min profit $0.005
[12:26:35] base #75488100 +$0.088 in USDC (gas $0.0057) 0xff8626(v3) > 0xfa3d38(v3), 245 ms after the events arrived
[12:26:36] base opportunity of $0.088 lasted 0.0 s (0 blocks)
[12:33:28] base 1923 blocks, 9680 events, 706 pools, 18 candidates, 9 confirmed, 6 refused by the node
```

"Lasted 0 blocks" is the important part: somebody else took it in the very next block. Set `ARB_LOG=arb.jsonl` to keep one line per opportunity and add them up.

## How it works

1. **Listen.** One WebSocket subscription delivers the events of every pool on the chain (`Sync`, `Swap`, `Mint`, `Burn`, and the `Swap`, `ModifyLiquidity` and `Initialize` of Uniswap V4 and PancakeSwap Infinity). Pools are not listed anywhere: any contract that emits those events and answers like a pool is picked up. That covers Uniswap V2, V3 and V4, PancakeSwap V2, V3 and Infinity, SushiSwap, Aerodrome and Velodrome (volatile pairs and Slipstream), the exchanges built on Algebra (QuickSwap, Camelot, THENA, SwapX and others), and their many copies.
2. **Keep the book.** `arb/book.mjs` holds every pool's reserves or price, liquidity and fee. V2 fees differ between exchanges, so each pair's fee is learnt from its own swaps. Some V3 style pools change their fee from block to block (Aerodrome Slipstream): those are read again before trading.
3. **Search.** When a pool changes, `arb/engine.mjs` looks at the cycles of two and three pools that go through it and start and end in a base token (the wrapped native coin or a stablecoin). `arb/cycles.mjs` sizes each one: a formula gives the best amount for simple pools, and a search refines it when the trade crosses V3 ticks.
4. **Exact math.** `arb/math.mjs` repeats the pools' own integer arithmetic, including a V3 swap step by step across ticks, so the predicted profit is the real one to the last unit. Ticks are loaded the first time a paying trade needs them and kept current from events.
5. **Rehearse.** Before anything is sent, the node runs the trade (`eth_call`) on the block the bot has seen, so the answer is about the same market the bot worked on. A trade that fails the rehearsal is dropped; pools that keep failing (tokens that tax transfers or only let approved addresses move them, for instance) are set aside for ten minutes, then an hour, then six hours at a time. In live mode the trade must also still be there on the node's newest block, or it is not sent.
6. **Decide with what it has learned.** Every result teaches the bot (`arb/learn.mjs`): how likely a trade of that kind is to be made, and how much of the profit has been enough to offer. A trade is sent only when what it is expected to bring is more than what arriving late is expected to cost, and nothing is sent once the day's losses reach a limit. See [Learning](#learning).
7. **Execute** (`--live` only). One transaction to the `ArbExecutor` contract, which borrows the first token from the first pool, swaps along the cycle, repays, and sends the profit to the owner. How it is sent depends on the chain:
   - **Where block builders take private bundles** (Ethereum: Flashbots, Titan, BuilderNet; BSC: 48Club, BlockRazor, JetBldr) the trade goes to all of them, for the next two blocks. A builder only includes a bundle that does not revert, and the trade reverts unless it pays: one that lost the race is never included and costs nothing.
   - **Everywhere else** the transaction calls `attempt`: when it runs, the contract reads the pools again, works out the best amount for the prices it finds, and trades only if that still pays more than its gas. On Base, Arbitrum and OP Mainnet it is sent straight to the sequencer's own endpoint.
8. **Skip the rehearsal when it is safe.** Pools whose rehearsal has matched the bot's prediction to the last unit are trusted. A trade that only goes through trusted pools is sent the moment it is found, about 1 ms after the events arrive, without waiting for the node to rehearse it: the contract checks again anyway. `QUICK=0` turns this off.

### Uniswap V4

V4 keeps all its pools inside one contract per chain, the PoolManager, and the bot reads them from there: a pool's price, liquidity, ticks and fees straight from the PoolManager's storage, and its changes from the PoolManager's events. Configured on 16 chains: `ethereum`, `bsc`, `base`, `arbitrum`, `optimism`, `polygon`, `avalanche`, `unichain`, `monad`, `hyperevm`, `robinhood`, `xlayer`, `arc`, `ink`, `celo`, `worldchain`. `V4=0` turns it off.

- **Pools without a hook, with a fixed fee**: traded like a V3 pool, with the same exact math. The fee charged is the pool's own plus the protocol's, which is switched on today on Ethereum, Base and Arbitrum (a 0.05% pool charges 0.0625%) and can differ in each direction: the bot reads both.
- **Pools that trade ETH itself** (most of V4's volume): seen as pools of WETH; the contract wraps and unwraps inside the trade.
- **Pools whose hook only watches the swaps**: traded, but never on trust: every trade through them is rehearsed first. When the rehearsal shows that the hook refuses outsiders, the pool is set aside for six hours.
- **Pools whose hook can change what a swap pays, and pools whose fee is decided swap by swap**: left out. They cannot be priced from outside.
- A trade through V4 happens inside one `unlock` of the PoolManager. Between two V4 pools only the gain ever moves: no token is transferred in the middle, which makes it the cheapest route there is (174,000 gas against 206,000 for two V3 pools).
- Only events emitted by the chain's PoolManager count. Anybody can emit an event that looks like one.

### PancakeSwap Infinity

The same design as Uniswap V4 in two contracts: a pool manager that holds the pools, and a Vault that holds their tokens. Configured on `bsc`, `base` and `arc` (the same addresses on the three). On BSC it is busy: 21,000 swaps in 259 pools in 45 minutes of 26 December 2026.

- Its concentrated-liquidity pools are read from the pool manager and priced with the same exact math, with the same rules as V4: no hook or a hook that only watches (always rehearsed), yes; a hook that can change what a swap pays, or a fee decided swap by swap, no. Its Bin pools (another kind of curve) are not supported.
- The fee is the pool's own plus the protocol's, and every swap event says what it was charged.
- Pools that hold the coin itself (BNB, ETH) are traded as pools of the wrapped coin, as in V4.
- A trade through Infinity happens inside one `lock` of the Vault. A cycle may go through a Uniswap V4 pool and an Infinity pool: the contract opens one house inside the other and squares both before it leaves.
- On BSC, many Infinity pools pair a token with a wrapped copy of it that only lets approved addresses move it (`wRIVER` and the like). The gaps they show are not for outsiders: the rehearsal fails on the token's own transfer, nothing is sent, and the pools are set aside.

### Algebra

Algebra pools use Uniswap V3's math with a fee that moves: the pool (or its plugin) works it out again at each swap, from how the price has been moving. They need no setting: they are recognised by how they answer.

- **The fee is learned from the pool's own swaps.** A swap event says how much went in and where the price ended, and the difference with what it takes to move the price that far is the fee, in that direction. So it is also right where each direction has its own fee (Camelot) or a plugin adds its own. Until the first swap, the fee the pool reports is used; a pool that reports none is not traded until a swap says it.
- **Ticks.** Today's pools (Integral, and Camelot's) keep one bit per tick; the first version (QuickSwap V3 on Polygon, THENA) keeps one for every 60 ticks. The bot reads a pool both ways until one of them shows ticks that hold liquidity.
- **Always rehearsed.** The fee is set again in the block the trade lands in, so what arrives can differ a hair from the rehearsal (on copies of Polygon, 99.96% and 99.99% of it): pools like these are never traded on trust, and the minimum the trade must leave still applies.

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
| `contracts/ArbExecutor.sol` | [The contract](#the-contract). |
| `scripts/` | One file per command: see [Commands and settings](#commands-and-settings). |
| `test/helpers/chain.mjs` | A throwaway local chain with the real Uniswap V2, V3 and V4, Algebra and PancakeSwap Infinity contracts. |
| `test/helpers/mevshare.mjs` | A stand-in for the MEV-Share node and its builder, with the real node's rules. |

Every file starts with a comment that says what it is for. To add a chain, add an entry to `arb/chains.mjs` (or pass a JSON file with the same fields: `npm start my-chain.json`) and run `npm run check:chains`.

## The contract

`contracts/ArbExecutor.sol` (Solidity 0.8.28, about 830 lines, no dependencies, 16,713 bytes deployed).

- Borrows from the first pool (a flash swap; in V4 and Infinity, what the PoolManager or the Vault lets a trade owe until it ends), so it needs no capital of its own.
- `execute` reverts unless the trade ends with a profit, which goes straight to the `owner`.
- `attempt` looks first and trades only if it pays; if the gap is gone it stops without reverting. It sizes the trade itself from the pools as they are at that moment, up to the amount the bot asked for.
- `backrun` is for a place right behind a transaction that has been announced but not mined ([MEV-Share](#backruns-through-mev-share)). It is given several cycles, looks at each as `attempt` does, trades the one that offers most, and **reverts** when none pays: a builder leaves out a bundle that reverts, so finding nothing costs nothing. It can hand a share of what the trade made to whoever builds the block (paid in the coin, when the cycle starts with the wrapped coin), and then holds the trade to the gas its own transaction has used, at the price it pays: the room a caller gives it cannot turn into a loss. Coin sent along with the call is passed on to the builder only if the trade is made.
- Two roles. The `owner` receives the profits and can rescue tokens or change the operator. The `operator` is the key the bot signs with, and can only run trades: if it is stolen, the thief can waste its gas and nothing else.
- Holds no funds between trades. Pools can only call back in the middle of a trade the contract started, for the path it was given, for exactly the amount it expects; the same goes for the PoolManager and for Infinity's Vault, which are only listened to while the contract itself has them open.

Gas, measured on a local chain with the real Uniswap contracts:

| Route | Trade with `execute` | Trade with `attempt` | Late with `execute` (reverts) | Late with `attempt` |
| --- | ---: | ---: | ---: | ---: |
| V2 + V2 | 171,692 | 163,592 | 166,440 | 40,625 |
| V3 + V2 | 166,447 | 172,780 | 184,758 | 44,132 |
| V3 + V3 | 201,745 | 212,713 | 193,934 | 47,603 |
| V4 + V2 | 198,771 | 193,721 | 185,133 | 46,988 |
| V4 + V3 | 212,662 | 225,361 | 196,259 | 51,928 |
| V4 + V4 | 174,166 | 189,328 | 113,608 | 50,683 |
| V4 (ETH itself) + V2 | 186,841 | 198,158 | 185,907 | 46,996 |

With the new pools, `execute` on a local chain with their own contracts: Algebra + V2 197,000 to 222,000; Algebra + V3 239,000; Infinity + V2 203,000 to 210,000 (213,000 to 218,000 when the pool holds the coin itself); Infinity + V3 240,000; Infinity + Infinity 203,000; Infinity + Uniswap V4, one house inside the other, 255,000 to 269,000.

On copies of Ethereum, Base and Unichain, with real pools and a trade large enough to undo a 1.5% move, a trade costs 200,000 to 392,000 gas through V4 and 189,000 to 363,000 through V2 and V3 (516,000 to 674,000 on BSC), and a late `attempt` 45,000 to 54,000. Through Infinity, 281,000 on a copy of BSC and 298,000 on a copy of Base; through Algebra, 417,000 to 428,000 on a copy of Polygon (QuickSwap) and 473,000 on a copy of Arbitrum (Camelot): those pools do more work at each swap.

The tests attack it with hostile pools (that keep the input, ask to be paid twice or too much, call back in, swap the path for their own, or take only part of their input), with a contract that pretends to be the PoolManager, with paths that name the wrong Vault or more than two houses, and with a stolen operator key (`test/arb.e2e.test.mjs`, `test/arb.v4.test.mjs`, `test/arb.dex.test.mjs`). It has **not** been audited by a third party.

## Going live

Only after the simulation shows opportunities that last. You will lose the gas of every transaction that arrives late.

1. Get a node of your own for the chain, as close to its sequencer or validators as you can, and put it in `.env` (see `.env.example`):
   ```
   RPC_HTTP=https://...
   RPC_WS=wss://...
   ```
2. Deploy the contract. `PRIVATE_KEY` pays for the deployment and becomes the operator; set `OWNER` to a wallet you keep offline:
   ```
   PRIVATE_KEY=0x... OWNER=0x... npm run arb:deploy base
   ```
3. Put the operator key and the contract address in `.env` and start with a small gas balance:
   ```
   PRIVATE_KEY=0x...
   EXECUTOR=0x...
   ```
   ```
   npm start base -- --live
   ```

`RPC_HTTP` can list several nodes separated by commas: the next one takes over when one is unreachable or says it is being asked too much.

When it starts, the bot says how it will send:

```
[13:41:02] ethereum LIVE: 512 pools known after 2100 ms, min profit $0.02
[13:41:02] ethereum trades go as private bundles to 3 block builders, offering 70% of the profit
```

| Setting | Meaning | Default |
| --- | --- | --- |
| `MIN_NET_USD` | Smallest profit after gas worth sending. | 0.02 |
| `TIP_SHARE` | Share of the expected profit offered as priority fee. The contract is told not to trade for less than gas plus this tip, so the tip never costs more than the trade brings. Setting it stops the bot from choosing the share itself. | learned: starts at 0.7 with builders, else 0.3 |
| `PRIVATE=0` | Send in public even where builders take bundles. | bundles where available |
| `RELAYS` | Your own list of builders, separated by commas. `RELAY_STYLE=bsc` for BSC builders. | the chain's list |
| `RELAY_KEY` | Key that signs the requests to builders. It is an identity, not a wallet: it needs no funds, and keeps the operator's address out of the requests. | the operator key |
| `RPC_SEND` | Where to send transactions when not in bundles. | the chain's sequencer, else `RPC_HTTP` |
| `QUICK=0` | Always wait for the rehearsal before sending. | off |
| `MAX_DAILY_LOSS_USD` | Gas lost on trades that arrived late, in any 24 hours, after which nothing more is sent. | 5 |
| `ARB_MODEL` | Where what the bot learns is kept. `ARB_MODEL=0`: learn nothing and send everything that pays. | `.arb/model-<chain>.json` |
| `V4=0` | Leave Uniswap V4 out. | on where the chain has it |
| `INFINITY=0` | Leave PancakeSwap Infinity out. | on where the chain has it |

### Backruns through MEV-Share

On Ethereum, some wallets and private RPCs let [MEV-Share](https://docs.flashbots.net/flashbots-mev-share/introduction) announce a pending transaction so that searchers bid to trade right behind it, and most of the bid is paid back to the sender. With `MEVSHARE=1` the bot listens to that stream too:

```
MEVSHARE=1 npm start ethereum              # dry run: says what it would offer, sends nothing
MEVSHARE=1 npm start ethereum -- --live    # sends the bundles (needs PRIVATE_KEY and EXECUTOR, as above)
```

```
[21:14:07] ethereum MEV-Share: listening, and saying what would be offered behind each announced transaction (nothing is sent)
[21:14:31] ethereum hint 0x3ba5e08a 0x3cccdb(v3) > 0x0ea25c(v2): a gap of $26.10 (gas $0.85): 70% offered, $17.68, keeping $7.57
[21:14:43] ethereum announced 0x1b5665bc is in #26717001, place 12, 1 blocks after the plan; right behind it: 0x9f2c11aa
```

What it does with a hint, in `arb/backrun.mjs`:

1. **Plans from the hint alone.** When the hint gives the swap's amounts, the bot applies them to its own copy of the pools, finds the cycle that closes the gap and sizes it, then puts its pools back as the chain has them. When the hint names only the pool, it takes every cycle through that pool that starts with the wrapped coin, both ways round, and leaves the choice and the size to the contract, up to a tenth of each cycle's depth. Hints for bundles of several transactions, and cycles through pools with hooks, are left alone.
2. **Builds one kind of bundle**: the announced transaction, named by its hint, and then the contract's `backrun`. Nothing can be put in front: the code has no way to build such a bundle, checks the one it built before sending, and the MEV-Share node refuses any other.
3. **Offers a share, not a sum.** `BACKRUN_SHARE` of what the trade makes above its gas goes to the builder, who ranks bundles by what they pay; MEV-Share returns most of that to the sender (90% unless they chose otherwise). A cycle that starts with WETH pays inside the contract, by what the trade really made. A cycle in another token (USDC, USDT, DAI) is paid for with the operator's own ETH, sent along with the call and passed on only if the trade is made, so it is offered only when the amounts were announced; the profit still goes to the owner in that token, so **the operator needs enough ETH to cover the offer**. A bundle the operator cannot pay for (its gas at twice the current price, and the offer) is not sent, and the log says how much was missing.
4. **Sends and waits.** The bundle is good for the next three blocks. If the announced transaction lands without it (somebody offered more, or the gap was not what the hint said), nothing was included and nothing was paid.

| Setting | Meaning | Default |
| --- | --- | --- |
| `MEVSHARE=1` | Listen to MEV-Share and plan backruns. | off |
| `BACKRUN_SHARE` | Part of what a backrun makes above its gas offered for the place. Nobody publishes what wins: start high and watch `right behind it:` in the log. | 0.7 |
| `BACKRUN_MIN_USD` | The least a gap of known size must be worth to bid for it. | 0.5 |
| `BACKRUN_BLIND=0` | Leave alone the hints that name only a pool. | on |
| `BACKRUN_KEY`, `BACKRUN_EXECUTOR` | An operator key and a contract only for backruns (deploy a second one with that key). A key signs one transaction per block: with the same key, a backrun waiting for its place and an ordinary trade cancel each other, and whichever would land second is never included. | the same as the ordinary trades |
| `RELAY_KEY` | Signs the requests to MEV-Share as well. | the operator key |
| `MEVSHARE_STREAM`, `MEVSHARE_RELAY` | Another stream of hints, another node to send bundles to. | Flashbots' |

In a dry run every plan is written to `ARB_LOG`, and so is where each announced transaction landed and what came right behind it: a day of that tells how often there was a place to bid for, before anything is risked. What has and has not been tried is under [The bundle the bot would have sent](docs/measurements.md#the-bundle-the-bot-would-have-sent).

Risks you take in live mode: gas spent on reverted transactions; bugs in the contract or the bot; tokens that behave unexpectedly; your keys. Trading may be regulated where you live. Nothing here is financial advice.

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

A test (`test/docs.test.mjs`) fails when the code reads a setting that this table or `.env.example` does not name, when a command is missing here, or when a link in these documents leads nowhere.

## Learning

The bot gets better with its own results, and with nothing else: no outside data, no library (`arb/learn.mjs`, about 300 lines). It learns three things.

1. **The chance of each trade.** A small model (logistic regression, updated after every result) weighs what is known when a trade is found: its size, how many pools it crosses and of what kind, whether they are trusted, how long the bot took to react, and how this route and each of its pools have done before. It starts cautious (one chance in ten) because that is what the recordings say about a bot on public nodes.
2. **How much of the profit to offer.** Five shares, from 10% to 90%, each with its own record of wins and losses; the bot offers the one that has kept most of the profit so far, and tries the others now and then (Thompson sampling).
3. **When to stop.** A trade is sent only if `chance x what it keeps` is more than `(1 - chance) x what arriving late costs`. Gas lost in the last 24 hours is added up, and at `MAX_DAILY_LOSS_USD` sending stops until it has passed. A cost that is easy to miss is counted too: the tip is paid per unit of gas, so a late look pays its part of a tip that was sized for the whole trade.

In a dry run the bot learns by watching: a gap that was still there a block later counts as one it would have made, one that somebody else closed first as one it would have lost (at half weight: watching is not trading). In live mode it learns only from what it sent. What it has learned is written to `.arb/model-<chain>.json` and read at the next start; `npm run learn:eval recording.jsonl ...` replays recordings and compares what the model expected with what happened. The summary at the end of a run says what weighs most:

```
[16:23:40] base 131 results learned from, offering 30% of the profit, last 24 h +$0.00. What weighs most: always -1.77, size +0.61, delay -0.59
```

What it cannot do: make the bot faster than its node, or find money that is not there. It makes the bot stop paying for races it keeps losing, and bid no more than it has to.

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

Results on 27 December 2026: `npm test` 169 of 169; and on the 26th, copies of Ethereum 12 of 12, Base 10 of 10, BSC 3 of 3, Unichain 2 of 2, Polygon 2 of 2 and Arbitrum 1 of 1, each with the profit received equal to the profit predicted (through pools that set their fee again in each block, Algebra and Slipstream, within 0.05% of it); `check:chains` 29 of 29 in one run, and in three others Arc's public WebSocket or BSC's history did not answer in time: use your own nodes.

Nothing has been sent to a real network: no contract deployed, no bundle, no transaction. That first step is yours.

## Measurements

The figures behind every claim in this file are in [docs/measurements.md](docs/measurements.md), each with the command that produced it:

| Measured | In short |
| --- | --- |
| [Who takes the money](docs/measurements.md#who-takes-the-money) | Ten chains, 25 minutes: most gaps are closed inside the block that opened them. |
| [What the bot found](docs/measurements.md#what-the-bot-found) | The trades the bot itself proposed and the node confirmed, and how long each lasted. |
| [With Uniswap V4](docs/measurements.md#with-uniswap-v4) | Eleven chains, 54 minutes: 66 confirmed trades, one still there a block later. |
| [With Algebra and PancakeSwap Infinity](docs/measurements.md#with-algebra-and-pancakeswap-infinity) | Seven chains, 40 minutes: 73 confirmed trades, none still there a block later. |
| [MEV-Share, measured](docs/measurements.md#mev-share-measured) | 48 minutes of hints on Ethereum: six announced transactions opened a gap, $219 in all. |
| [The bundle the bot would have sent](docs/measurements.md#the-bundle-the-bot-would-have-sent) | Those bundles, built from the hint alone and run on copies of their blocks; and a second hour. |
| [Against the bots that win](docs/measurements.md#against-the-bots-that-win) | How this bot compares with the ones that took the gaps. |
| [What to expect](docs/measurements.md#what-to-expect) | What each setup could collect in a day, and what it costs. |

## Other ways to earn

The same contract and the same exact math can serve other work that harms no trader. Researched on 26 December 2026. The first has since been [listened to, measured](docs/measurements.md#mev-share-measured) and [built](#backruns-through-mev-share), with nothing sent to a real network; **the rest is not built or tried, and every figure per day is an estimate** drawn from published totals, since nobody publishes what a small operator makes. Expect $0 in the first weeks of any of them.

| | What | Why it suits this bot | Estimate for a small operator | First step |
| --- | --- | --- | --- | --- |
| 1 | **Backruns with a refund to the user**, on Ethereum: MEV-Share (open), then MEV Blocker and Blink (with a key) | Users who choose a private RPC let searchers bid to trade *behind* them, and most of the bid goes back to the user. It is the legitimate way to hear of a trade before its block. The stream answered without a key: 626 events in a minute, 72 with a swap | $0 to $60 a day. About $18,000 a day is left for all searchers together after bids | Built: `MEVSHARE=1 npm start ethereum` ([how](#backruns-through-mev-share)), tried on local chains and local copies of recorded blocks. Next, a dry run for a day, then small |
| 2 | **Liquidations** through auctions (Chainlink SVR, Atlas) and small lending markets (Morpho) | Decided by the bid and the selling route, not by speed | $0 most days, $50 to $1,000 on a day the market falls | A bond of 0.1 ETH, and a dry run on recorded liquidations |
| 3 | **This same arbitrage on rollups with a public sequencer feed** (Robinhood Chain, Arbitrum, Base) | The feed shows trades as the sequencer orders them, a block before public nodes do | $0 to $50 a day, with a server near the sequencer ($100 to $400 a month) | `npm run study` on a week of Robinhood Chain |
| 4 | **Filling UniswapX orders** without inventory | After the exclusive window anybody may fill; the contract can take the liquidity from the pools inside the fill | $0 to $30 a day | Read the open orders and simulate fills |
| 5 | **Backruns on BSC** through 48Club's auction feed | The same as 1, where two builders make 96% of the blocks | $0 to $30 a day; needs about $2,300 of KOGE held | Only after 1 has shown results |

Only bundles that put the user's transaction first, liquidations and fills. The same feeds are sold for copy trading and sniping: that is the machinery this repository left behind, and it stays out. Access rules change and some of these ask for a key or an application: check them before writing code. Ruled out for a small operator: solving for CoW Protocol (bond and KYC), resolving for 1inch Fusion (KYB), relaying for Across (inventory at risk). Worth adding as routes whichever way is chosen: Curve, Fluid and Aerodrome Slipstream on Ethereum.

## Speed

`npm run bench` replays a recording of the market through the decision code, with no network, and prints the time per block and a fingerprint of every trade proposed. The fingerprint must stay the same when the code is made faster. Record your own market with `ARB_CAPTURE=file.json.gz npm start base`.

Time the bot takes to decide, over a whole recording (the same trades proposed before and after, checked trade by trade on recordings of all ten chains):

| Recording | Before | After | |
| --- | ---: | ---: | ---: |
| BSC, 1274 blocks, 2759 pools | 16.4 s | 1.49 s | 11 times faster |
| Base, 2664 blocks, 708 pools | 5.14 s | 0.50 s | 10 times faster |
| Base, 900 blocks (the one in `test/fixtures`) | 0.70 s | 0.07 s | 10 times faster |
| BSC, typical block | 7.7 ms | 0.75 ms | |
| BSC, worst block | 151 ms | 12.5 ms | |

What did it: looking at each cycle in floating point first and doing the exact integer math only for the few that can pay for their gas; not building any object or text key per cycle; and giving every pool the same shape in memory. What dominates now is the network: a round trip to the node costs a hundred times more than the decision.

With Uniswap V4 on, on the recordings of 26 December (`npm run bench <recording>`, `V4=0` to compare): Ethereum, 172 blocks and 1,258 pools, 1.1 ms a block (0.3 ms without V4, which has 895 pools); Base, 7,994 blocks and 2,730 pools, 0.041 ms a block (0.029 ms without, 1,100 pools); the worst block 13 ms.

## Sandwich detector

```
npm run detect
```

Watches PancakeSwap V2 and V3 on BNB Smart Chain and prints each sandwich it finds (somebody buys just before a victim's purchase and sells just after it). It only reads: no wallet, no key, no transactions.

```
Sandwich in block 141570182, ZEC -> 0xa2bcde57c51225f0ce909cf9b962442d091d7777
  Attacker  0x07d9fe3e5f317c1facb985e1dee13fcec59777a3
  Buys      0.223577 ZEC  https://bscscan.com/tx/0x290212a5...
  Victim    0.372628 ZEC  https://bscscan.com/tx/0x3c765ee6...
  Sells     0.228637 ZEC  https://bscscan.com/tx/0x13e792b4...
  Profit    0.00506011 ZEC, before gas and fees
```

`detector.js` looks at the swaps of each block, pool by pool: somebody buys and later sells about the same quantity (within 10%) at a profit, with another purchase in between, and both ends come from the same wallet or contract. It is a strong suspicion, not proof of intent, and it misses attacks spread over several blocks or pools. Set `WSS` in `.env` to use your own node.

## What it does not do

- Uniswap V4 and PancakeSwap Infinity pools whose hook can change the amounts of a swap, or whose fee is set swap by swap. PancakeSwap Infinity's Bin pools.
- Curve, Balancer, Liquidity Book and Solidly stable pairs (different math).
- PulseChain and other chains without the Cancun opcodes the contract uses.
- Cycles of more than three pools, or across chains.
- Tokens that tax transfers, and pools that change their fee within the block of a trade: the rehearsal rejects them, the bot does not predict them.
- Anything with transactions read from the public mempool. Most arbitrage money is taken by bots that watch trades before they are confirmed and place their own around them. That is the machinery of a sandwich, which this repository used to be, and it is left out on purpose.
- Anything in front of an announced transaction. Bundles for MEV-Share are built in one shape only, the sender's transaction first and the contract's trade behind it ([Backruns through MEV-Share](#backruns-through-mev-share)).
- Hints for bundles of several transactions (95% of the MEV-Share stream), more than one backrun per block with the same key, and backruns in a token other than WETH when the hint names only the pool.
- Sending anything to a real network on its own. The sending of bundles has run on local chains and on local copies of recorded blocks; no bundle has been sent to MEV-Share, and what share wins a place there is not known.

## Contributing

Issues and pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md) for how to set up, what a change must come with (a test, and a measurement when it claims to be faster or to earn more), and what is out of scope. Trading in front of or around other people's transactions is out of scope and will not be merged.

## Security

Read [SECURITY.md](SECURITY.md) before going live. In short: the contract is unaudited; keep the owner's key offline and give the operator's key gas money only; never commit `.env`; report a vulnerability in private, as that file says.

## License

[MIT](LICENSE). The software is provided as is, without warranty of any kind: whoever runs it live does so at their own risk.
