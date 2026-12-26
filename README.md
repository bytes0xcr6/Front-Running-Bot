# Arbitrage Bot and Sandwich Detector

Two programs for exchanges built like Uniswap V2 and V3, on ten chains:

| Program | What it does | Sends transactions? |
| --- | --- | --- |
| **Arbitrage bot** (`npm start <chain>`) | Finds the same tokens priced differently in two or three pools and closes the gap in a single transaction. | Only with `--live`. By default it only simulates. |
| **Sandwich detector** (`npm run detect`) | Reports sandwich attacks on PancakeSwap as they land in a block. | Never. |

Version 1 of this repository was a sandwich bot. Version 2 does not attack anybody's trade: the arbitrage it does happens *after* trades are confirmed, and brings pool prices back in line.

## Is it profitable?

Measure before you believe anything, including this file. The bot was run in simulation on all ten chains with free public nodes, and these are the numbers (see [Measurements](#measurements)):

- It finds real opportunities and its math matches the real pools to the last unit.
- With free public nodes it is **not** profitable: the opportunities are few, small (cents), and gone within one block, taken by bots that sit next to the block builders.
- Whether it can pay with a node of your own, close to the chain's sequencer, on less crowded pools, is something the dry run will tell you for free before you risk anything.

## Quick start: simulation

You need [Node.js](https://nodejs.org/) 22.9 or newer.

```
git clone https://github.com/bytes0xcr6/Front-Running-Bot
cd Front-Running-Bot
npm install
npm start base
```

Chains: `ethereum`, `bsc`, `base`, `arbitrum`, `optimism`, `polygon`, `avalanche`, `sonic`, `linea`, `unichain`.

No key, no contract and no money are needed. The bot follows the chain, and for every trade it would make it asks the node to rehearse it against the real pools:

```
[12:25:28] base dry run: 420 pools known after 2500 ms, min profit $0.005
[12:26:35] base #75488100 +$0.088 in USDC (gas $0.0057) 0xff8626(v3) > 0xfa3d38(v3), 245 ms after the events arrived
[12:26:36] base opportunity of $0.088 lasted 0.0 s (0 blocks)
[12:33:28] base 1923 blocks, 9680 events, 706 pools, 18 candidates, 9 confirmed, 6 refused by the node
```

"Lasted 0 blocks" is the important part: somebody else took it in the very next block. Set `ARB_LOG=arb.jsonl` to keep one line per opportunity and add them up.

## How it works

1. **Listen.** One WebSocket subscription delivers the events of every pool on the chain (`Sync`, `Swap`, `Mint`, `Burn`). Pools are not listed anywhere: any contract that emits those events and answers like a pool is picked up. That covers Uniswap V2 and V3, PancakeSwap V2 and V3, SushiSwap, Aerodrome and Velodrome (volatile pairs and Slipstream), and their many copies.
2. **Keep the book.** `arb/book.mjs` holds every pool's reserves or price, liquidity and fee. V2 fees differ between exchanges, so each pair's fee is learnt from its own swaps. Some V3 style pools change their fee from block to block (Aerodrome Slipstream): those are read again before trading.
3. **Search.** When a pool changes, `arb/engine.mjs` looks at the cycles of two and three pools that go through it and start and end in a base token (the wrapped native coin or a stablecoin). `arb/cycles.mjs` sizes each one: a formula gives the best amount for simple pools, and a search refines it when the trade crosses V3 ticks.
4. **Exact math.** `arb/math.mjs` repeats the pools' own integer arithmetic, including a V3 swap step by step across ticks, so the predicted profit is the real one to the last unit. Ticks are loaded the first time a paying trade needs them and kept current from events.
5. **Rehearse.** Before anything is sent, the node runs the trade (`eth_call`) on the block the bot has seen, so the answer is about the same market the bot worked on. A trade that fails the rehearsal is dropped; pools that keep failing (tokens that tax transfers, for instance) are set aside for ten minutes. In live mode the trade must also still be there on the node's newest block, or it is not sent.
6. **Execute** (`--live` only). One transaction to the `ArbExecutor` contract, which borrows the first token from the first pool, swaps along the cycle, repays, and sends the profit to the owner. If the cycle does not end with more than it started, the whole transaction reverts and only gas is lost.

The bot never looks at pending transactions. It reacts to what is already confirmed.

## The contract

`contracts/ArbExecutor.sol` (Solidity 0.8.28, about 260 lines, no dependencies).

- Borrows from the first pool (flash swap), so it needs no capital of its own.
- Reverts unless the trade ends with a profit, which goes straight to the `owner`.
- Two roles. The `owner` receives the profits and can rescue tokens or change the operator. The `operator` is the key the bot signs with, and can only run trades: if it is stolen, the thief can waste its gas and nothing else.
- Holds no funds between trades. Pools can only call back in the middle of a trade the contract started, for the path it was given, for exactly the amount it expects.

The tests attack it with hostile pools (that keep the input, ask to be paid twice or too much, call back in, swap the path for their own, or take only part of their input) and with a stolen operator key (`test/arb.e2e.test.mjs`). It has **not** been audited by a third party.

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

Settings: `MIN_NET_USD` (smallest profit after gas worth sending, default 0.02), `TIP_SHARE` (share of the expected profit offered as priority fee, default 0.3), `RPC_SEND` (where to send transactions, for instance a private relay, so they are not seen before they are included).

Risks you take in live mode: gas spent on reverted transactions; bugs in the contract or the bot; tokens that behave unexpectedly; your keys. Trading may be regulated where you live. Nothing here is financial advice.

## Tests

```
npm test
```

| File | What it proves |
| --- | --- |
| `test/arb.e2e.test.mjs` | On a local chain with the real Uniswap V2 and V3 contracts: the bot finds each kind of cycle, the profit received equals the profit predicted to the last unit (also across several V3 ticks), live sending and the deploy script work, and the contract resists hostile pools and a stolen key. |
| `test/arb.unit.test.mjs` | The pool math, fee learning, sizing and the engine's choices. |
| `test/arb.replay.test.mjs` | A recording of the real Base market always produces the same trades. |
| `test/arb.node.test.mjs` | The connection: moving to another node when one is busy, and following blocks by polling. |
| `test/detector.test.js` | The sandwich detector, on swaps recorded from BSC. |

```
npm run test:fork
```

Copies Ethereum, BSC and Base as they are right now (needs network), has a trader move a real pool, and checks that the bot closes the gap between real pools (Uniswap, PancakeSwap, Aerodrome) with the exact profit it predicted. Use `FORK=base` for one chain and `FORK_RPC_BASE=https://...` for a node of your own.

`npm run check:chains` checks that every chain's public nodes answer and can do what the bot asks of them.

Results on 26 December 2026: `npm test` 64 of 64; copies of Ethereum 4 of 4, BSC 2 of 2, Base 4 of 4, each with the profit received equal to the profit predicted.

## Measurements

All ten chains at once for ten and a half minutes, free public nodes, any trade that leaves more than half a cent after gas (26 December 2026):

| Chain | Blocks | Pools met | Trades the node confirmed | Their sum | Biggest | Refused by the node |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Base | 2469 | 747 | 11 | $0.43 | $0.13 | 6 |
| BSC | 1353 | 3127 | 0 | | | 51 |
| Arbitrum | 393 | 123 | 0 | | | 6 |
| Optimism | 108 | 91 | 0 | | | 2 |
| Polygon | 323 | 164 | 0 | | | 0 |
| Ethereum | 51 | 496 | 0 | | | 0 |
| Avalanche, Sonic, Linea, Unichain | 95 | 78 | 0 | | | 0 |

- **Every one of the 11 trades was gone at the next look**, within the same block or the one after. From the events arriving to a rehearsed trade the bot took about 0.2 s, nearly all of it waiting for the public node; the bots that win are next to the block builder and take milliseconds.
- Three earlier runs gave $0.78 in 25 minutes, $0.32 in 10 and $2.11 in 10 (of which $1.37 was a single trade on Ethereum that lasted one block).
- The refusals are the node saying no to a trade the bot liked. Nearly all are tokens that tax or block their own transfers (all 51 on BSC); the rest are pools that raise their fee in the block of the trade. Nothing is lost on them: a refused trade is never sent.
- A rough sample of what every bot together collected on these pools while this was built: about $75 an hour on BSC, $33 on Ethereum, $14 on Polygon and $7 on Base, with the three biggest bots taking 75% to 100% of it.

So: the bot is correct and fast enough in its own code, and it does not make money from where it was measured. What is left to win is the distance to the chain, which is a matter of infrastructure and not of this code.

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

- Curve, Balancer, Uniswap V4 and Solidly stable pairs (different math).
- Cycles of more than three pools, or across chains.
- Tokens that tax transfers, and pools that change their fee within the block of a trade: the rehearsal rejects them, the bot does not predict them.
- Anything with pending transactions.

## License

MIT
