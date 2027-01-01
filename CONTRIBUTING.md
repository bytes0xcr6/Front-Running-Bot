# Contributing

Thank you for looking. This is a small project with one rule above the others: **what the documents say must be true and measured**. A change is welcome when it comes with the test or the measurement that shows it.

## Setting up

You need [Node.js](https://nodejs.org/) 22.9 or newer. Nothing else: the Solidity compiler and the local chain (Foundry's `forge` and `anvil`) come with `npm install`.

```
git clone https://github.com/bytes0xcr6/mev-arbitrage-bot
cd mev-arbitrage-bot
npm install
npm test
```

`npm test` needs no network, no key and no money: it starts local chains with the real exchange contracts and takes about a minute. It must pass before and after your change.

## Where things are

The reference has a [map of the files](docs/reference.md#repository-layout) and a [list of every command and setting](docs/reference.md#commands-and-settings). Every file starts with a comment that says what it is for.

## What a change must come with

| You change | Also do |
| --- | --- |
| The bot's decisions, math or sending | A test in `test/` that fails without the change. For pool math, the profit received must equal the profit predicted to the last unit. |
| `contracts/ArbExecutor.sol` | `npm run build:contract` (commit the new `arb/ArbExecutor.json`), tests for the new behaviour **and** for what a hostile caller or pool could do with it, and the fork tests: `npm run test:fork`. |
| A chain in `arb/chains.mjs` | `npm run check:chains`. |
| A setting or a command | `.env.example` and the tables in `docs/reference.md`. `test/docs.test.mjs` fails otherwise. |
| A claim about speed | `npm run bench` before and after, on the same recording. The fingerprint of the trades must not change. |
| A claim about money | A recording and the command that reproduces the figure, in `docs/measurements.md`. No estimates presented as results. |

## Style

- Plain JavaScript modules (`.mjs`), no build step, no dependency beyond `viem`. Think twice before adding one.
- Amounts are `BigInt`, in the token's smallest unit. Floating point is used only to rank, never to decide an amount that is sent.
- Comments say why, in plain words, for somebody who has not read the rest.
- Never log, print or commit a private key. Tests use the public keys of the local chain or keys made on the spot.

## What is out of scope

This repository used to be a sandwich bot and deliberately is not one any more. These will not be merged:

- Reading the public mempool to trade in front of, around or against somebody's pending transaction (front-running, sandwiching), copy trading and sniping.
- Any bundle for MEV-Share that puts something before the announced transaction.
- Code that hides what the bot does from the people it trades after.

Arbitrage on confirmed state, backruns that put the announced transaction first, liquidations and order filling are in scope.

## Tests on real chains

Nothing in the test suite sends to a real network, and a pull request must not change that. `npm run test:fork` and the `--replay` of `npm run mevshare` only read from public nodes and run everything on local copies.

## Reporting a vulnerability

Not in a public issue: see [SECURITY.md](SECURITY.md).

## License

By contributing you agree that your contribution is licensed under the [MIT License](LICENSE).
