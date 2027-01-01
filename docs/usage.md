# Using the bot

From the first simulation to sending trades, and backruns through MEV-Share.

Back to the [README](../README.md).

- [Quick start: simulation](#quick-start-simulation)
- [Going live](#going-live)

## Quick start: simulation

You need [Node.js](https://nodejs.org/) 22.9 or newer.

```
git clone https://github.com/bytes0xcr6/mev-arbitrage-bot
cd mev-arbitrage-bot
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

In a dry run every plan is written to `ARB_LOG`, and so is where each announced transaction landed and what came right behind it: a day of that tells how often there was a place to bid for, before anything is risked. What has and has not been tried is under [The bundle the bot would have sent](measurements.md#the-bundle-the-bot-would-have-sent).

Risks you take in live mode: gas spent on reverted transactions; bugs in the contract or the bot; tokens that behave unexpectedly; your keys. Trading may be regulated where you live. Nothing here is financial advice.
