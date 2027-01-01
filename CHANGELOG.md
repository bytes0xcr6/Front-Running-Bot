# Changelog

## 2.0.0

The repository is now `mev-arbitrage-bot`. It used to be `Front-Running-Bot`; the old address redirects here.

**What changed.** Version 1 was a sandwich bot for PancakeSwap: it read the public mempool and traded in front of and behind other people's swaps. Version 2 is a different program. It trades only after blocks are confirmed, closing price gaps between pools, and on Ethereum it can trade right behind transactions announced through MEV-Share, never in front of them. It no longer reads the public mempool.

**What is new**

- Atomic arbitrage in cycles of two or three pools, in one transaction that is undone unless it profits.
- A contract (`ArbExecutor`) that borrows from the first pool, so no trading capital is needed.
- Uniswap V2, V3 and V4, Algebra and PancakeSwap Infinity pools, on 29 chains.
- Simulation by default; private bundles on Ethereum and BSC; backruns through MEV-Share.
- Learning from its own results, with a daily loss limit.
- Recording and replay, a census of who wins each gap, and a benchmark.
- A read-only sandwich detector for PancakeSwap.
- 174 tests on local chains, and tests on local copies of six real chains.

**What was removed.** The sandwich bot. Its code is in the history of this repository, before version 2.
