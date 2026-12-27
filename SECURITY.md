# Security

## What you are trusting

- **The contract is unaudited.** `contracts/ArbExecutor.sol` has tests against hostile pools, a false pool manager and a stolen operator key (`test/arb.e2e.test.mjs`, `test/arb.v4.test.mjs`, `test/arb.dex.test.mjs`, `test/arb.backrun.test.mjs`), but no third party has reviewed it, and it has never been deployed on a real network by this project.
- **Live mode spends real money.** Every transaction that arrives late costs its gas, except where trades go as private bundles. `MAX_DAILY_LOSS_USD` stops the bot after a day's losses; it does not stop a bug.
- **Public nodes see what you ask them.** Use your own node for anything beyond a simulation.

## Keys

| Key | Holds | Keep it |
| --- | --- | --- |
| Owner (`OWNER` at deployment) | Receives every profit. The only one who can change the operator or rescue tokens. | Offline: a hardware wallet. The bot never needs it. |
| Operator (`PRIVATE_KEY`) | Gas money, and the ETH offered to builders for backruns in tokens other than WETH. It can only run trades. | On the machine that runs the bot, with no more than it needs. If it is stolen you lose what it holds, not the profits. |
| Backruns (`BACKRUN_KEY`) | The same, for backruns only. | As the operator's. |
| Identity (`RELAY_KEY`) | Nothing. It signs requests to builders. | Any new key. |

- Settings live in `.env`, which `.gitignore` leaves out. **Never commit a key, and never paste one into an issue, a pull request or a chat.**
- The contract holds no funds between trades: there is nothing to steal from it, and no key that opens it.
- If the operator's key leaks: move its balance out, and call `setOperator` from the owner with a new key.

## Before going live

1. Run in simulation (`npm start <chain>`) until the log shows opportunities that last.
2. Run the tests (`npm test`) and, for your chain, the tests on a local copy of it (`FORK=<chain> node --test test/arb.fork.test.mjs`).
3. Read the contract. It is one file.
4. Start with the smallest gas balance that works, and a low `MAX_DAILY_LOSS_USD`.

## Reporting a vulnerability

Please do not open a public issue for a flaw that could cost somebody money. Use GitHub's private reporting for this repository (the **Security** tab, **Report a vulnerability**), with what is affected, how to reproduce it on a local chain, and what an attacker gains.

If that button is not there, open an issue that says only that you have a report, with no details, and a private channel will be offered.

There is no bounty. Reports are read and answered, and a fix is credited to whoever found the flaw unless they prefer otherwise.

## What this project will not do

It does not trade in front of or around other people's transactions, and it does not read the public mempool. See [What it does not do](docs/how-it-works.md#what-it-does-not-do).
