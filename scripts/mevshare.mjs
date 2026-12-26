// MEV-Share, measured. Nothing is sent: this listens to the public stream of
// hints and, afterwards, compares it with a recording of the chain.
//
//   node scripts/mevshare.mjs listen hints.jsonl [minutes]
//       writes every new hint to the file, one JSON line each, until stopped
//       (run it next to `ARB_CAPTURE=capture.json.gz npm start ethereum`)
//
//   node scripts/mevshare.mjs report hints.jsonl capture.json.gz [--min 0.005] [--out report.json] [--replay 10]
//       which hinted transactions landed, which of them opened a price gap this
//       bot can close, what it was worth, who closed it and what they paid.
//       --replay N tries the N largest for real, each on a local copy of the
//       chain (anvil; needs a node that still holds those blocks): the block
//       before, then the transactions of the gap's block run again in order
//       up to the hinted one, and the contract right behind it, in the place a
//       searcher's bundle would have had. What it collects there is counted.
//       (--replay-tx 0x... tries the gap opened by that one transaction.)
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { CHAINS } from "../arb/chains.mjs";
import { eventPositions, feeHistory, loadCapture } from "../arb/capture.mjs";
import { attemptData } from "../arb/executor.mjs";
import { Hints, STREAM, listen } from "../arb/mevshare.mjs";
import { endpoints, httpRpc } from "../arb/node.mjs";
import { backrunReport, printBackrunReport } from "../arb/mevshare-report.mjs";
import { census } from "../arb/study.mjs";

const [mode, ...args] = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const say = (text) => console.log(`[${new Date().toISOString().slice(11, 23)}] ${text}`);

if (mode === "listen" && args[0]) {
  const [path, minutes] = args;
  const hints = new Hints();
  const stop = new AbortController();
  let withSwap = 0;
  const end = () => {
    say(`${hints.seen} events, ${hints.byId.size} different hints, ${withSwap} of them announce a swap`);
    process.exit(0);
  };
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, end);
  if (minutes) setTimeout(end, Number(minutes) * 60_000);
  setInterval(() => say(`${hints.seen} events, ${hints.byId.size} different hints, ${withSwap} of them announce a swap`), 60_000).unref();
  await listen(
    (event) => {
      const hint = hints.add(event);
      if (!hint) return;
      if (hint.swaps.length) withSwap++;
      appendFileSync(path, JSON.stringify(hint) + "\n");
    },
    { url: process.env.MEVSHARE_STREAM ?? STREAM, signal: stop.signal, onStatus: say },
  );
} else if (mode === "report" && args[0] && args[1]) {
  const [hintsPath, capturePath] = args;
  const minNetUsd = Number(option("--min", 0.005));
  const hints = readFileSync(hintsPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const capture = loadCapture(capturePath);
  const chain = CHAINS[capture.chain];
  const rpc = httpRpc(endpoints(process.env.RPC_HTTP ?? chain.http));
  const hex = (n) => "0x" + n.toString(16);
  const first = capture.blocks[0][0];
  const last = capture.blocks.at(-1)[0];

  // Every transaction of the recorded blocks, in order (kept next to the recording for the next run).
  const blocksPath = capturePath.replace(/\.json\.gz$/, "") + ".blocks.json";
  let blocks; // number -> { timestamp, baseFee, miner, txs: [hash] }
  if (existsSync(blocksPath)) {
    blocks = JSON.parse(readFileSync(blocksPath));
  } else {
    blocks = {};
    let next = first;
    const worker = async () => {
      while (next <= last) {
        const number = next++;
        const block = await rpc("eth_getBlockByNumber", [hex(number), false]);
        if (block) blocks[number] = { timestamp: Number(block.timestamp), baseFee: block.baseFeePerGas, miner: block.miner, txs: block.transactions };
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    writeFileSync(blocksPath, JSON.stringify(blocks));
  }

  const positions = await eventPositions(capturePath, capture, chain, rpc);

  // Fees that move (Slipstream and its kind) are read from the node for every recorded block.
  let fees = null;
  try {
    fees = await feeHistory(capturePath, capture, chain, rpc);
  } catch (error) {
    console.error(`The node no longer holds the recorded blocks (${error.message.slice(0, 80)}): pools whose fee moves are taken to charge what they did when first met, which overstates their gaps.`);
  }
  const { gaps, transactions, counts, engine } = census(capture, chain, positions, { minNetUsd, fees });

  // What those who traded right behind a hinted transaction paid for the place.
  const receipt = async (hash) => {
    const r = await rpc("eth_getTransactionReceipt", [hash]).catch(() => null);
    return r && { to: r.to, from: r.from, ok: r.status === "0x1", gasUsed: Number(r.gasUsed), gasPrice: r.effectiveGasPrice, block: Number(r.blockNumber) };
  };
  const report = await backrunReport({ hints, blocks, gaps, transactions, receipt, nativeUsd: engine.nativeUsd });
  report.chain = capture.chain;
  report.blocks = last - first + 1;
  report.minutes = +(((last - first + 1) * chain.blockSeconds) / 60).toFixed(1);
  report.swaps = counts.swaps;
  report.pools = counts.pools;
  const out = option("--out", null);
  const save = () => out && writeFileSync(out, JSON.stringify(report, null, 1));
  // Replays take minutes each on a public node: those already made and kept in the --out file are not made again.
  if (out && existsSync(out)) {
    const made = new Map((JSON.parse(readFileSync(out, "utf8")).examples ?? []).filter((e) => e.replay && !e.replay.error).map((e) => [e.openedBy, e.replay]));
    for (const example of report.examples) if (made.has(example.openedBy)) example.replay = made.get(example.openedBy);
  }
  save();

  // The largest, tried for real: a local copy of the chain at the block before, the transactions
  // of the gap's block run again in order up to the hinted one, and the contract right behind it.
  const tries = Number(option("--replay", 0));
  if (tries > 0) {
    const { ABI, contracts, startChain } = await import("../test/helpers/chain.mjs");
    const { encodeDeployData, getContractAddress } = await import("viem");
    const nodes = endpoints(process.env.FORK_RPC ?? process.env.RPC_HTTP ?? chain.http);
    const [owner, operator] = [1, 2];
    const only = option("--replay-tx", null);
    const chosen = only ? report.examples.filter((example) => example.openedBy.startsWith(only)) : report.examples.slice(0, tries);
    // A public node tires of the questions a copy asks: wait and ask another, three times at most.
    for (let turn = 0; turn < chosen.length * 4; turn++) {
      const example = chosen[turn % chosen.length];
      if (example.replay && !example.replay.retry) continue;
      const attemptNo = Math.floor(turn / chosen.length);
      if (attemptNo > 0) await new Promise((resolve) => setTimeout(resolve, 20_000));
      const forkUrl = nodes[(turn + attemptNo) % nodes.length];
      let copy;
      try {
        const real = await rpc("eth_getBlockByNumber", [hex(example.openedBlock), true]);
        const theirs = await rpc("eth_getTransactionReceipt", [example.openedBy]);
        copy = await startChain({ forkUrl, forkBlock: example.openedBlock - 1, fifo: true, gentle: true, chainId: Number(await rpc("eth_chainId")), patience: 900_000 });
        // One block, the same number, time and price of gas as the real one: the contract goes in
        // first (it touches nothing the others use), then their transactions, then our trade.
        await copy.rpc("evm_setAutomine", [false]);
        await copy.rpc("anvil_autoImpersonateAccount", [true]);
        const gasPrice = BigInt(real.baseFeePerGas ?? 0) * 2n + 1_000_000_000n;
        const { abi, bytecode } = contracts().executor;
        const nonce = await copy.client.getTransactionCount({ address: copy.addresses[0] });
        const executor = getContractAddress({ from: copy.addresses[0], nonce: BigInt(nonce) }).toLowerCase();
        const cycle = example.pools.map((address, i) => ({ pool: engine.book.pools.get(address), zeroForOne: example.ways[i] }));
        const held = () => copy.read(example.baseToken, ABI.token, "balanceOf", [copy.addresses[owner]]);
        const before = await held();
        const operatorNonce = await copy.client.getTransactionCount({ address: copy.addresses[operator] });
        // The copy is only worth something if, up to the hinted transaction, the pools of the gap
        // did there what they did on the chain: the same events with the same figures, in order.
        const ofTheGap = (logs) =>
          logs
            .filter((log) => example.pools.includes(log.address.toLowerCase()) || example.pools.includes(log.topics[1]))
            .map((log) => log.address.toLowerCase() + log.topics.join("") + log.data)
            .join("|");
        const asItWas = ofTheGap((await rpc("eth_getLogs", [{ fromBlock: real.number, toBlock: real.number }])).filter((log) => Number(log.transactionIndex) <= example.openedIndex));

        const deployed = await copy.wallets[0].sendTransaction({ data: encodeDeployData({ abi, bytecode, args: [copy.addresses[owner], copy.addresses[operator]] }), gas: 6_000_000n, gasPrice, nonce });
        const again = [];
        for (const tx of real.transactions.slice(0, example.openedIndex + 1)) {
          const request = { from: tx.from, to: tx.to ?? undefined, data: tx.input, value: tx.value, gas: tx.gas, nonce: tx.nonce };
          if (tx.maxFeePerGas) Object.assign(request, { maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas });
          else request.gasPrice = tx.gasPrice;
          if (tx.accessList?.length) request.accessList = tx.accessList;
          again.push(await copy.rpc("eth_sendTransaction", [request]).catch(() => null));
        }
        // As a bundle would, right behind. The contract sizes the trade on the pools as it finds
        // them, up to a limit: what the bot works out when the hint gave the amounts (as the census
        // did, from the same figures), and none when it only named the pool.
        const sized = example.sight === "the pool and the amounts" && BigInt(example.amountIn ?? 0) > 0n;
        const ours = await copy.wallets[operator].sendTransaction({ to: executor, data: attemptData(cycle, sized ? BigInt(example.amountIn) : 2n ** 200n, 0n), gas: 12_000_000n, gasPrice, nonce: operatorNonce });
        await copy.rpc("evm_setNextBlockTimestamp", [Number(real.timestamp)]);
        if (real.baseFeePerGas) await copy.rpc("anvil_setNextBlockBaseFeePerGas", [real.baseFeePerGas]);
        await copy.rpc("anvil_setCoinbase", [real.miner]);
        await copy.rpc("evm_mine");

        const mined = await copy.rpc("eth_getBlockByNumber", ["latest", false]);
        const place = mined.transactions.indexOf(ours);
        // A transaction whose state the node behind the copy would not give in time is left out of the block.
        if (place < 0 || !mined.transactions.includes(deployed) || mined.transactions[place - 1] !== again.at(-1)) throw new Error("the node behind the copy did not answer in time: transactions were left out of the block");
        const logs = await copy.rpc("eth_getLogs", [{ fromBlock: mined.number, toBlock: mined.number }]);
        const faithful = ofTheGap(logs.filter((log) => Number(log.transactionIndex) < place)) === asItWas;
        const ranAgain = again.filter((hash) => mined.transactions.includes(hash)).length;
        const sent = await copy.rpc("eth_getTransactionReceipt", [ours]);
        const gas = Number(sent.gasUsed);
        const baseFee = Number(BigInt(real.baseFeePerGas ?? 0));
        example.replay = {
          faithful,
          ok: sent.status === "0x1",
          gainedUsd: +(engine.usd(example.baseToken, (await held()) - before) ?? 0).toFixed(4),
          gas,
          gasUsd: +(((gas * baseFee) / 1e18) * engine.nativeUsd).toFixed(4),
          sized, // false: sent blind, with no limit to the size
          ranAgain, // of the transactions before it in its block, and itself
          of: example.openedIndex + 1,
        };
        if (!faithful) Object.assign(example.replay, { error: "the pools of the gap did not do on the copy what they did on the chain", retry: attemptNo < 3 });
      } catch (error) {
        const said = (error.details ?? error.message).split("\n")[0];
        example.replay = { error: said.slice(0, 160), retry: /429|rate limit|too long|timed? ?out|fetch failed|did not start|did not answer|fork error/i.test(said) && attemptNo < 3 };
      } finally {
        copy?.stop();
      }
      console.error(`replayed ${example.openedBy.slice(0, 12)} (block ${example.openedBlock}, place ${example.openedIndex}): ${JSON.stringify(example.replay)}`);
      save();
    }
  }
  printBackrunReport(report);
} else {
  console.error("Usage:\n  node scripts/mevshare.mjs listen hints.jsonl [minutes]\n  node scripts/mevshare.mjs report hints.jsonl capture.json.gz [--min 0.005] [--out report.json] [--replay 10]");
  process.exit(1);
}
