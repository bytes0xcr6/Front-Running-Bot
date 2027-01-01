# How it works

What the bot does with each block, the contract that makes the trade, how it learns, how fast it is, and what it will not do.

Back to the [README](../README.md).

- [How it works](#how-it-works)
- [The contract](#the-contract)
- [Learning](#learning)
- [Speed](#speed)
- [Sandwich detector](#sandwich-detector)
- [What it does not do](#what-it-does-not-do)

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
- `backrun` is for a place right behind a transaction that has been announced but not mined ([MEV-Share](usage.md#backruns-through-mev-share)). It is given several cycles, looks at each as `attempt` does, trades the one that offers most, and **reverts** when none pays: a builder leaves out a bundle that reverts, so finding nothing costs nothing. It can hand a share of what the trade made to whoever builds the block (paid in the coin, when the cycle starts with the wrapped coin), and then holds the trade to the gas its own transaction has used, at the price it pays: the room a caller gives it cannot turn into a loss. Coin sent along with the call is passed on to the builder only if the trade is made.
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
- Anything in front of an announced transaction. Bundles for MEV-Share are built in one shape only, the sender's transaction first and the contract's trade behind it ([Backruns through MEV-Share](usage.md#backruns-through-mev-share)).
- Hints for bundles of several transactions (95% of the MEV-Share stream), more than one backrun per block with the same key, and backruns in a token other than WETH when the hint names only the pool.
- Sending anything to a real network on its own. The sending of bundles has run on local chains and on local copies of recorded blocks; no bundle has been sent to MEV-Share, and what share wins a place there is not known.
