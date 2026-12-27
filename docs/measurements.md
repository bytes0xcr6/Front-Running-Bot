# Measurements

What the bot found on real chains, who took the money it did not, and what the bundles it would
have sent to MEV-Share came to. Everything here was measured on 26 December 2026 by reading
public nodes, replaying recordings and running trades on local copies of real blocks. **Nothing
was sent to a real network.** The commands that made each table are named beside it, so that
anybody can measure again: figures from a few hours of one day are a start, not a rate.

Back to the [README](../README.md).

- [Who takes the money](#who-takes-the-money)
- [What the bot found](#what-the-bot-found)
- [With Uniswap V4](#with-uniswap-v4)
- [With Algebra and PancakeSwap Infinity](#with-algebra-and-pancakeswap-infinity)
- [MEV-Share, measured](#mev-share-measured)
- [The bundle the bot would have sent](#the-bundle-the-bot-would-have-sent)
- [Against the bots that win](#against-the-bots-that-win)
- [What to expect](#what-to-expect)

## Who takes the money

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

## What the bot found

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

## With Uniswap V4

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

## With Algebra and PancakeSwap Infinity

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

## MEV-Share, measured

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

## The bundle the bot would have sent

Sending is built ([Backruns through MEV-Share](../README.md#backruns-through-mev-share)) and has run in two places, neither of them a real network:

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

## Against the bots that win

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

## What to expect

There is no yearly return to quote, because there is no capital at work: the pool lends what the trade needs and takes it back in the same transaction. The only money you put in is gas for the operator key (about $100 to $200 covers Ethereum and a few rollups), and ten times more of it would not earn a cent more. What the measurements support, for a day like 26 December 2026 (a Saturday in a holiday week, so a quiet one):

| Setup | What it could collect | What it costs |
| --- | --- | --- |
| As it is, free public nodes | The gaps that outlive a block: $0.24 in 2.25 hours on Ethereum, nothing elsewhere. About **$0 to $3 a day** | Nothing fixed. On Ethereum and BSC a lost bundle is free; elsewhere late looks, capped by `MAX_DAILY_LOSS_USD` |
| The same, winning some of the auctions for the next block on Ethereum | Gaps closed in the very next block were worth $10 in 2.25 hours (about $110 a day, one $8.54 trade being most of it). Winning 10% to 30% of them and keeping 30%: **$3 to $10 a day** | The share offered to builders, already counted |
| A node of your own next to each sequencer | A part of what outlives its block on Base: $47 to $90 a day among some twenty bots, the winners keeping 20% to 70% | About $17 a day per chain: more than it is likely to bring at this volume |

These are estimates from a few hours of one quiet day, not a promise, and the middle row has never been tried: nothing has been sent to a real network. `npm run study` on your own recordings of working days, and then a live trial with small amounts, are the only things that turn them into facts.
