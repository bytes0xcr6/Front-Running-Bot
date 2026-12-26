# Arbitrage Bot and Sandwich Detector

Two programs for exchanges built like Uniswap V2, V3 and V4, Algebra (QuickSwap, Camelot, THENA...) and PancakeSwap Infinity, on 29 chains:

| Program | What it does | Sends transactions? |
| --- | --- | --- |
| **Arbitrage bot** (`npm start <chain>`) | Finds the same tokens priced differently in two or three pools and closes the gap in a single transaction. | Only with `--live`. By default it only simulates. |
| **Sandwich detector** (`npm run detect`) | Reports sandwich attacks on PancakeSwap as they land in a block. | Never. |

Version 1 of this repository was a sandwich bot. Version 2 does not attack anybody's trade: the arbitrage it does happens *after* trades are confirmed, and brings pool prices back in line.

## Is it profitable?

Measure before you believe anything, including this file. `npm run study` replays a recording of a chain and follows every price gap from the trade that opened it to the trade that closed it: who took it, how fast, and what they paid. Ten chains for 25 minutes on 26 December 2026 ([details](#who-takes-the-money)):

- **Most of the money is taken inside the block that opened the gap**, by bots that see transactions before their block is published. This bot does not do that (see [What it does not do](#what-it-does-not-do)) and does not compete for it.
- **What is left once the block is out is small and paid for dearly**: about $90 a day on Base and $160 a day on BSC *for all bots together*, and the winners gave up 80% of their gain in fees.
- **The bot's own best finds were on Ethereum**: three trades worth $8.69 in those 25 minutes, the biggest of them ($8.54) still there a whole block later. Those are won by offering block builders a share of the profit in a private bundle, which the bot now does.
- With free public nodes and public sending it is **not** profitable. What it takes to give it a chance is below; whether it then pays is something only a live trial with small amounts can tell.
- **Measured again with Uniswap V4**, eleven chains for 54 minutes the same afternoon: the bot found 66 trades that the node confirmed, 17 of them through a V4 pool, and exactly one was still there a block later. Of 232 gaps seen over the whole day, 4 lasted a block (1.7%). See [With Uniswap V4](#with-uniswap-v4) and [What to expect](#what-to-expect).
- **And again with Algebra and PancakeSwap Infinity**, seven chains for 40 minutes that evening: 73 trades the node confirmed ($10.18), 16 of them through an Algebra pool and one through an Infinity pool. Not one was still there a block later. The new pools widen what the bot sees; they do not change who gets there first. See [With Algebra and PancakeSwap Infinity](#with-algebra-and-pancakeswap-infinity) and [Other ways to earn](#other-ways-to-earn).
- **MEV-Share, listened to for 48 minutes** on Ethereum that night, nothing sent: six of the transactions it announced opened a gap this bot can close, $219 in all. Each was then tried for real on a local copy of its block, with the contract placed right behind the transaction: it collected $217 for 41 cents of gas. Two of the six ($140) were sandwiches by another bot, which is not a place to bid for; two ($77) had nobody right behind them. It is the first thing measured here that the bot could have won, and it rests on two events. See [MEV-Share, measured](#mev-share-measured).
- **Sending those bundles is now built**, the announced transaction always first, and tried on local copies of the same six blocks from the hint alone: four trades made, each for what the bot expected to the cent or better, two not offered because they would not have covered their gas. No bundle has been sent to a real network: what share of the gain wins a place is not known. See [The bundle the bot would have sent](#the-bundle-the-bot-would-have-sent).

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

In a dry run every plan is written to `ARB_LOG`, and so is where each announced transaction landed and what came right behind it: a day of that tells how often there was a place to bid for, before anything is risked. What has and has not been tried is under [The bundle the bot would have sent](#the-bundle-the-bot-would-have-sent).

Risks you take in live mode: gas spent on reverted transactions; bugs in the contract or the bot; tokens that behave unexpectedly; your keys. Trading may be regulated where you live. Nothing here is financial advice.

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

```
npm run test:fork
```

Copies Ethereum, BSC, Base, Unichain, Polygon and Arbitrum as they are right now (needs network), has a trader move a real pool, and checks that the bot closes the gap between real pools (Uniswap V2, V3 and V4, PancakeSwap V2, V3 and Infinity, Aerodrome, QuickSwap, Camelot) with the exact profit it predicted, both ways of sending. One of the Base markets is a real Infinity pool against a real Uniswap V4 pool. Use `FORK=base` for one chain; public nodes are slow, so one chain at a time is the reliable way.

`npm run check:chains` checks that every chain's public nodes answer and can do what the bot asks of them, that PancakeSwap Infinity's contracts are where the settings say, and that the sequencers and block builders it would send to are there (nothing is sent).

Results on 26 December 2026: `npm test` 164 of 164; copies of Ethereum 12 of 12, Base 10 of 10, BSC 3 of 3, Unichain 2 of 2, Polygon 2 of 2 and Arbitrum 1 of 1, each with the profit received equal to the profit predicted (through pools that set their fee again in each block, Algebra and Slipstream, within 0.05% of it); `check:chains` 29 of 29 in one run, and in three others Arc's public WebSocket or BSC's history did not answer in time: use your own nodes.

Nothing has been sent to a real network: no contract deployed, no bundle, no transaction. That first step is yours.

## Measurements

### Who takes the money

```
ARB_CAPTURE=base.json.gz npm start base      # record for a while, stop with Ctrl+C
npm run study base.json.gz
```

All ten chains recorded at once for 25 minutes (26 December 2026, 13:07 to 13:32 UTC), every gap worth more than a cent after gas:

| Chain | Gaps | Worth | Taken by arbitrage bots | Of that, still there after the opening block | Winner's fees, share of the gain |
| --- | ---: | ---: | ---: | ---: | ---: |
| Ethereum | 41 | $157 | $107 | $0 | 18% in fees, plus direct payments to builders |
| BSC | 107 | $161 | $23 | $2.72 (12%) | paid inside bundles |
| Base | 90 | $12 | $7.42 | $1.53 (21%) | 81% |
| Polygon | 31 | $9.51 | $4.44 | $0.07 (2%) | 2% |
| Arbitrum | 6 | $6.89 | $0.12 | $0.12 | 86% |
| Optimism, Avalanche, Sonic, Linea, Unichain | 0 | | | | |

- On Base the winners sit right behind the trade that opened the gap, in the same block, paying 8 times the usual gas price: twenty different bots in 25 minutes.
- On Ethereum, $15 of gaps lived to the next block or longer and were closed there by a single one-sided trade, not by an arbitrage between pools. That is the money a bundle for the next block bids for.
- The rest of each "Worth" column was closed by ordinary trades that happened to go the right way.
- The study ends with the routes whose gaps outlived their block, and how many of them an arbitrage took: the pools where a bot that waits for a block is least outrun. `--out study.json` keeps them with full addresses.

The 19 newer chains, recorded for 13 minutes the same afternoon: only Robinhood Chain had gaps worth counting (21 gaps, $3.12; arbitrage bots took $2.07, of which $0.67 after the opening block; the winners paid 42% of their gain in fees). X Layer and Fraxtal had five gaps of cents between them and the rest none: their V2 and V3 pools are quiet, and on several of them most of the volume is on Uniswap V4.

### What the bot found

The bot in simulation during the same 25 minutes, free public nodes, any trade that leaves more than half a cent after gas:

| Chain | Trades the node confirmed | Their sum | Biggest | Refused by the node |
| --- | ---: | ---: | ---: | ---: |
| Ethereum | 3 | $8.69 | $8.54 | 0 |
| BSC | 14 | $1.74 | | 138 |
| Base | 50 | $1.47 | $0.22 | |
| Arbitrum, Optimism, Polygon | 3 | $0.06 | $0.03 | |
| Avalanche, Sonic, Linea, Unichain | 0 | | | |
| Robinhood Chain (13 minutes) | 7 | $0.98 | $0.60 | 7 |
| The other 18 newer chains (13 minutes) | 0 | | | |

- The $8.54 trade was between the two Uniswap V3 pools of USDC and WETH (0.3% and 0.05%), found 529 ms after its block and still there 11 seconds later, until the next block.
- On Base, 2 of the 50 were still there at a later look. From the events arriving to a rehearsed trade the bot took about 0.2 s, nearly all of it waiting for the public node.
- The refusals are the node saying no to a trade the bot liked. Nearly all are tokens that tax or block their own transfers; the rest are pools that raise their fee in the block of the trade. Nothing is lost on them: a refused trade is never sent.

So: the bot is correct and fast in its own code, sends in the way that costs least when it loses, and does not make money from a free public node. What is left to win is the distance to the chain and the bidding, which a live trial measures and this file cannot.

### With Uniswap V4

Eleven chains at once on 26 December 2026, 15:25 to 15:49 and 15:53 to 16:23 UTC (54 minutes), free public nodes, any trade that leaves more than two cents after gas:

| Chain | Trades the node confirmed | Their sum | Through a V4 pool | Still there a block later | From the events to a rehearsed trade (median) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Base | 33 | $3.64, and one of $26.66 | 4, $0.39 | 0 | 0.22 to 0.29 s |
| BSC | 17 | $2.65 | 4, $0.64 | 0 | 0.47 to 1.1 s |
| Monad | 7 | $0.55 | 6, $0.32 | 0 | 0.23 to 0.35 s |
| Ethereum | 4 | $0.22 | 1, $0.07 | 1, $0.05 | 0.77 to 1.0 s |
| Arbitrum, Ink, Polygon | 5 | $0.41 | 2, $0.07 | 0 | 0.14 to 0.88 s |
| Optimism, Avalanche, Unichain, World Chain | 0 | | | | |

- **What V4 adds.** A quarter of what the bot found (17 of 66 trades, $1.50 of about $7.50 leaving the one large trade aside) goes through a V4 pool. On Monad and Ink nearly everything does. The market it sees grows much more than that: on the same recording, with V4 the bot follows 62% more swaps on Ethereum, 25% more on Base, more than twice as many on Monad, five times as many on Ink and fourteen times as many on Unichain.
- **What V4 does not change.** Who gets there first. The census of the second half hour (`npm run study`, pools with a hook left out because a replay cannot rehearse them): on Ethereum, arbitrage bots took $14 and none of it was still there once the opening block was out; on Base they took $7.55, of which $0.98 (13%, twelve gaps) outlived its block. On Monad nobody arbitraged any of the nine gaps, worth 22 cents in all.
- The $26.66 trade on Base (two V3 pools and a V2 pair) was confirmed by the node on the block the bot saw and gone by the next. It is one event: do not multiply it.
- The node refused 286 other trades the bot liked. Most are tokens that tax or block their transfers; 96 went through a V4 pool: on BSC the same kind of token, on Ethereum and Base pools with a hook that would not let the trade through. Such a pool is now set aside for six hours (at once when the PoolManager names the hook, otherwise after three refusals) instead of being asked again every ten minutes.
- BSC's public nodes could not serve the history the census needs that afternoon (timeouts), so BSC has no census row here.

Three things this measurement found and fixed: BSC's public nodes take few kinds of event per request, and with V4's three more the bot started there with no history; a thin V4 pool on a copy of Unichain had to move further than the ticks the bot reads, and the trade stopped short (it now reads further out and took the whole $35.65); and the hooks above.

### With Algebra and PancakeSwap Infinity

Seven chains at once on 26 December 2026, 17:31 to 18:11 UTC (40 minutes), free public nodes, nothing sent, any trade that leaves more than two cents after gas:

| Chain | Pools followed | Trades the node confirmed | Their sum | Through an Algebra pool | Through an Infinity pool | Still there a block later |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| BSC | 6,580 | 28 | $3.30 | 2, $0.07 | 1, $0.16 | 0 |
| Arbitrum | 405 | 27 | $2.89 | 11, $1.06 | | 0 |
| Base | 3,109 | 12 | $3.74 | 0 | 0 | 0 |
| Polygon | 1,033 | 4 | $0.10 | 3, $0.07 | | 0 |
| Avalanche | 152 | 2 | $0.15 | 0 | | 0 |
| Sonic, Linea | 116 | 0 | | | | |

- **What they add.** On Arbitrum, 11 of the 27 trades and over a third of the money go through an Algebra pool; on Polygon, three of four do. They are small: the largest trade of the 40 minutes was $1.38, on Base.
- **What they do not change.** All 73 were gone by the next block. With public nodes and public sending, none would have been won.
- **Infinity on BSC is mostly not for outsiders.** Of 194 trades the node refused there, 76 went through one of 31 Infinity pools, and 62 of those failed on the token's own transfer: pools that pair a token with a wrapped copy of it that only approved addresses can move. One real trade through Infinity was confirmed ($0.16). Pools that keep failing are now set aside for an hour and then six, not asked again every ten minutes.
- On Arbitrum the node refused twelve trades through a V3 pool that held $64 and priced its token at a thirteenth of what the other pool did: a token nobody can sell. The rehearsal is what tells these apart, and why nothing is sent without one through a pool that has not earned trust.
- The machine was also running the test suites, and Base's public node answered "usage limit" 5,588 times: the reaction times of this run (0.24 to 0.44 s on Polygon, Base and Avalanche, several seconds on BSC and Arbitrum) say nothing about the bot. The figures in [With Uniswap V4](#with-uniswap-v4) do.

### MEV-Share, measured

Users of some wallets and private RPCs let [MEV-Share](https://docs.flashbots.net/flashbots-mev-share/introduction) announce their pending transaction, so that searchers bid to trade right *behind* it; most of the bid is paid back to the user. A bundle may only name the user's transaction first: the MEV-Share node refuses anything placed before it. This is how a trade can be known before its block without watching anybody's mempool, and without the user losing by it.

```
npm run mevshare listen hints.jsonl 50 &            # the public stream of hints, for 50 minutes
ARB_CAPTURE=eth.json.gz npm start ethereum          # the chain itself, at the same time (Ctrl-C saves it)
npm run mevshare -- report hints.jsonl eth.json.gz --out report.json --replay 6
```

`listen` only reads. `report` matches each hint to the transaction that landed (a hint is named by the hash of its transaction's hash), takes from the census the gaps those transactions opened, and says what the hint let a searcher see and what became of each gap. `--replay` then tries the largest for real, each on a local copy of the chain: the block before, the transactions of the gap's block run again in order up to the announced one, and the contract right behind it, where a bundle would have been. A replay counts only if every pool of the gap gave on the copy the same events, with the same figures, as on the chain. Nothing leaves the machine but questions to a node.

Ethereum, 26 December 2026, 19:24 to 20:12 UTC (239 blocks, 5,462 swaps in 1,473 pools), free public nodes:

| | |
| --- | ---: |
| Hints heard | 28,151 |
| of them bundles of several transactions, which cannot be followed to a block | 26,761 |
| Hints announcing a swap (with its amounts) | 2,248 (1,474) |
| Single transactions that landed while recording (announcing a swap) | 721 (632), 5.0 s after the hint |
| Gaps in the recording worth more than half a cent after gas | 47, $318 |
| **opened by an announced transaction** | **6, $219** |

All six hints gave the pool and the amounts. Each gap, tried again on a copy of its block:

| The census said | The contract collected | Gas used | Gas at that block's price | What happened on the chain |
| ---: | ---: | ---: | ---: | --- |
| $130.04 | $130.09 | 209,402 | $0.09 | Sandwiched: the same bot traded right before the user and right behind |
| $65.13 | $63.89 | 753,936 | $0.11 | Nobody right behind. Closed by another trade seven places later |
| $13.24 | $13.32 | 436,664 | $0.09 | Nobody right behind. Closed later in the block |
| $9.74 | $9.80 | 260,032 | $0.04 | Sandwiched |
| $1.06 | $0.00 | 64,778 | $0.02 | Closed by the very next transaction. The contract found nothing worth trading and stopped at the look |
| $0.02 | $0.08 | 489,154 | $0.07 | Closed by the very next transaction |

- **It works where it has not before.** Every trade the bot found on confirmed blocks was gone by the next one. Here the contract, in the place a bundle gets, collected $217 of the $219 the census expected, for 41 cents of gas.
- **What was there for a backrun: two gaps, $77, in 48 minutes.** The two sandwiches ($140) are not a place anybody can bid for: the bot that took them had also traded in front of the user. MEV-Share does not allow that, so those transactions must have been visible somewhere else too; and it is what this repository does not do. The two closed by the very next transaction were worth a dollar.
- **Two events are not a rate.** At this pace it would be about $2,300 a day, and one hour without either would have said $0. Record a day before believing any figure.
- **The $77 is before the bid.** A searcher wins the place by what it pays the builder, and MEV-Share sends most of that back to the user (90% by default). If nobody else bids, a small bid wins; if several do, the winner keeps a few percent. Nobody was right behind these two, which may mean no one bid or that a bid was not taken: the recording cannot tell.
- **Both went through pools whose fee moves**: a V3 style exchange that sets its fee from the market, block by block. So did the two closed by the very next transaction. The census now reads those fees for every recorded block; before, it took each pool to charge what it did when first met.
- **Bundles are 95% of the stream** and are named by the bundle's hash, so they cannot be followed. 1,003 of them announced a swap: what they opened is not counted here.
- **With amounts, the bot sizes the trade; without, the contract must.** Sent blind (no limit to the size) the contract took the $65 gap ($64.85 in another replay), but on the $9.74 one, a stable pool pushed 200 ticks, it used 11.5 million gas and reverted: its own sizing takes each pool as one curve. A bundle that reverts is not included and costs nothing, but it wins nothing either.

### The bundle the bot would have sent

Sending is built ([Backruns through MEV-Share](#backruns-through-mev-share)) and has run in two places, neither of them a real network:

- **On a local chain, against a stand-in for the MEV-Share node** that keeps the real one's rules (`test/arb.backrun.test.mjs`): it only takes bundles that name a pending transaction first, tries each on the block it would be in, drops those that revert, keeps the one that pays the builder most and refunds 90% of that to the sender. The sender gets the very price they would have got alone; a bundle that finds nothing is left out and costs nothing; a rival who offers more wins the place.
- **On local copies of the six recorded blocks**, from the hint alone (`npm run mevshare -- report … --bundle`). The pools are rebuilt as the bot would have had them one block earlier, the hint is all it is given, and the transaction it would have signed is placed right behind the announced one. At `BACKRUN_SHARE` 0.7:

| The census said | The bot expected | The owner received | Paid to the builder | Of that, back to the sender | Gas |
| ---: | ---: | ---: | ---: | ---: | ---: |
| $130.04 | $130.09 | $130.09 | $90.95 | $81.86 | 219,385 ($0.09) |
| $65.13 | $65.21 | $65.21 | $45.59 | $41.03 | 763,514 ($0.11) |
| $13.24 | $11.27 | $13.35 | $7.81 | $7.02 | 475,906 ($0.10) |
| $9.74 | $9.80 | $9.80 | $6.81 | $6.13 | 270,002 ($0.04) |
| $1.06 | not offered: it would not cover the gas | | | | |
| $0.02 | not offered: it would not cover the gas | | | | |

- **Four bundles, $218.45 to the owner, $151.16 to the builders, $0.34 of gas: $66.95 kept**, had every one of them won its place, which the copies cannot tell. $136.04 would have gone back to the four senders. All four routes were in USDT, so the builder was paid with the operator's ETH and the profit arrived in USDT.
- **The first two rows are the sandwiches** of the table above: on the real chain a bot had also traded in front of those senders, which no MEV-Share bundle can do. Whatever this bundle had bid, it would have met that bot.
- **The simulation found two faults before any money could.** In the $9.74 block the sandwicher had added liquidity in front of the sender; the bot, which did not know of it, expected $37,655 and the contract reverted. Now, when the liquidity a hint reports does not agree with the ticks the bot holds, it trusts the hint only inside the interval the price ends in: $9.80 expected, $9.80 received. And the $65 trade ran out of gas: these pools do twice the work the bot guessed. A backrun is now given three times the gas expected, and the contract holds it to what it really used.
- **Without amounts it does much less.** The same six with a hint that names only the pool (`--blind`): one trade, on the $13.24 gap ($4.19 to the owner, $9.24 to the builder). Three had no route that starts with WETH and stopped at the look. Two were sized by the contract across a thin V3 pool and ran out of gas. None of the five would have been included, so none would have cost anything.
- **The hints were rebuilt from the receipts** (the first recording did not keep them), with everything a hint can carry. Real hints carry less: a third of the swaps announced in that recording (774 of 2,248) gave no amounts, and some hide part of the event.

**A second hour, with the hints as the stream gave them.** 59 minutes later the same night: 36,345 hints, 1,450 single transactions that landed, nine of which opened a gap, $14.83 in all. The eight largest:

| The census said | The hint gave | The bot expected | The owner received | Paid to the builder | Gas | On the chain |
| ---: | --- | ---: | ---: | ---: | ---: | --- |
| $12.86 | amounts | nothing to plan | | | | Sandwiched |
| $0.95 | amounts | $0.99 | $0.35 | $0.64 | $0.06 | Closed right behind it |
| $0.49 | amounts | $0.52 | $0.21 | $0.32 | $0.06 | Closed right behind it |
| $0.26, $0.16, $0.04, $0.02 | the pool only | | reverted at the look, not included | | | Two closed right behind, two later |
| $0.04 | amounts | not offered: it would not cover the gas | | | | Sandwiched |

- **The two it could plan, it collected**: what it expected to within a cent, on routes that start with WETH, so the builder was paid inside the contract by what the trade made.
- **The $12.86 was not there to plan**: from the hint, which shows the transaction as it would run alone, the bot found no trade worth its gas. On the chain a bot had traded in front of that sender, and the gap was of its making.
- **Somebody was already right behind** five of the nine: these places are bid for. And this hour brought $1.92 of gaps that a backrun could have bid for, against $77 in the first recording: one hour says little about the next.

Not tried: a real bundle. What share wins a place, how often the gap is still as the hint said when the block is built, and whether builders take bundles from a new searcher are things only sending can tell. Start with a dry run for a day, then small.

### Against the bots that win

What can be measured from outside, on the same recordings. The winners' figures are medians over the arbitrages the census saw them make.

| | This bot | The winners |
| --- | --- | --- |
| Gas of a trade | 174,000 (V4 + V4) to 225,000 on a local chain. On copies of Ethereum and Base, for trades far larger than the ones above: 200,000 to 340,000 through V4, 189,000 to 363,000 through V2 and V3 | Ethereum 339,000; Base 427,000; Ink 1,069,000 |
| Cost of arriving late | A look: 45,000 to 55,000 gas. Nothing at all where it sends bundles | A failed trade: 352,000 gas (Base, morning census) |
| Time to decide, per block | 0.04 ms on Base, 1.1 ms on Ethereum (99% of blocks under 9 ms), V4 included | Not visible from outside |
| When it acts | After the block is out, 0.2 to 1 s later through a public node | Inside the block that opens the gap: all of Ethereum's arbitrage and 87% of Base's |
| Fees and tips, as a share of the gain | Learned, starting at 30% (70% with block builders) | Ethereum 24% plus what goes to builders directly; Base 31% (81% in the morning); Ink 82% |
| Gaps still open when it gets there | 1.7% (4 of 232) | |

Read the last two rows first. The bot spends no more than the winners when it trades (less between two V4 pools), seven times less when it loses, and it decides in about a millisecond. None of that makes it the best bot in the market: the winners are in the block before this bot has heard of it, and no amount of efficiency afterwards makes up for that. It is built not to lose money finding that out.

### What to expect

There is no yearly return to quote, because there is no capital at work: the pool lends what the trade needs and takes it back in the same transaction. The only money you put in is gas for the operator key (about $100 to $200 covers Ethereum and a few rollups), and ten times more of it would not earn a cent more. What the measurements support, for a day like 26 December 2026 (a Saturday in a holiday week, so a quiet one):

| Setup | What it could collect | What it costs |
| --- | --- | --- |
| As it is, free public nodes | The gaps that outlive a block: $0.24 in 2.25 hours on Ethereum, nothing elsewhere. About **$0 to $3 a day** | Nothing fixed. On Ethereum and BSC a lost bundle is free; elsewhere late looks, capped by `MAX_DAILY_LOSS_USD` |
| The same, winning some of the auctions for the next block on Ethereum | Gaps closed in the very next block were worth $10 in 2.25 hours (about $110 a day, one $8.54 trade being most of it). Winning 10% to 30% of them and keeping 30%: **$3 to $10 a day** | The share offered to builders, already counted |
| A node of your own next to each sequencer | A part of what outlives its block on Base: $47 to $90 a day among some twenty bots, the winners keeping 20% to 70% | About $17 a day per chain: more than it is likely to bring at this volume |

These are estimates from a few hours of one quiet day, not a promise, and the middle row has never been tried: nothing has been sent to a real network. `npm run study` on your own recordings of working days, and then a live trial with small amounts, are the only things that turn them into facts.


## Other ways to earn

The same contract and the same exact math can serve other work that harms no trader. Researched on 26 December 2026. The first has since been [listened to, measured](#mev-share-measured) and [built](#backruns-through-mev-share), with nothing sent to a real network; **the rest is not built or tried, and every figure per day is an estimate** drawn from published totals, since nobody publishes what a small operator makes. Expect $0 in the first weeks of any of them.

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

## License

MIT
