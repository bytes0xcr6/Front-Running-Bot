// A stand-in for MEV-Share on a local chain (anvil): the node that holds people's
// private transactions, announces them, takes searchers' bundles, and the builder
// that makes the block. It keeps the rules of the real node that matter here:
//
//  - a bundle is refused unless its request is signed, and unless the announced
//    transaction is its first item and nothing but the searcher's follows
//    (mev-share-node, bundle_validation.go: "up to one unmatched element and
//    only at the beginning of the body");
//  - a bundle whose transaction reverts is left out, and the announced
//    transaction goes into the block alone;
//  - of several bundles behind the same transaction, the one that pays the
//    builder most gets the place;
//  - most of what the builder is paid goes back to the sender of the announced
//    transaction (90% unless told otherwise).
//
// The chain must be started with `fifo: true`: blocks are filled in order of arrival.
import { createServer } from "node:http";
import { keccak256, recoverMessageAddress, recoverTransactionAddress, toHex } from "viem";
import { startChain } from "./chain.mjs";

const MAX_BLOCK_RANGE = 30;
const MAX_BODY = 50;

/** What the real node answers to a bundle it will not take, or null if it takes it. */
export function refusal(bundle) {
  if (bundle?.version !== "v0.1" && bundle?.version !== "beta-1") return "unsupported version";
  const block = Number(bundle.inclusion?.block);
  const maxBlock = bundle.inclusion?.maxBlock === undefined ? block : Number(bundle.inclusion.maxBlock);
  if (!(block > 0) || !(maxBlock >= block) || maxBlock - block > MAX_BLOCK_RANGE) return "invalid inclusion";
  const body = bundle.body;
  if (!Array.isArray(body) || body.length === 0 || body.length > MAX_BODY) return "invalid bundle body";
  let unmatched = false;
  for (const [i, item] of body.entries()) {
    if ([item?.hash, item?.tx, item?.bundle].filter((part) => part !== undefined).length !== 1) return "invalid bundle body";
    if (item.hash !== undefined) {
      // Up to one unmatched element, and only at the beginning of the body.
      if (i !== 0) return "invalid bundle body";
      unmatched = true;
    }
  }
  if (unmatched && body.length === 1) return "invalid bundle body";
  if (unmatched && (bundle.validity?.refund?.length || bundle.validity?.refundConfig?.length)) return "invalid bundle constraints";
  if (unmatched && bundle.privacy) return "invalid bundle privacy";
  return null;
}

/**
 * @param chain        from startChain({ fifo: true })
 * @param refundShare  part of what the builder is paid that goes back to the sender
 * @param builder      which of the chain's wallets builds the blocks and is paid
 */
export async function mevShareNode(chain, { refundShare = 0.9, builder = 3 } = {}) {
  const coinbase = chain.addresses[builder];
  await chain.rpc("anvil_setCoinbase", [coinbase]);
  const held = []; // private transactions waiting for a block
  const bundles = []; // what searchers sent and was taken
  const refused = []; // and what was not, with the reason
  const streams = new Set();
  const balance = async (address) => BigInt(await chain.rpc("eth_getBalance", [address, "latest"]));
  // The builder's own copy of the chain, to try bundles on.
  const shadow = await startChain({ forkUrl: chain.url, fifo: true, fresh: true, chainId: chain.client.chain.id });

  const server = createServer((request, response) => {
    if (request.method === "GET") {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(":ping\n\n");
      streams.add(response);
      request.on("close", () => streams.delete(response));
      return;
    }
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", async () => {
      let id = null;
      const reply = (answer) => {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ jsonrpc: "2.0", id, ...answer }));
      };
      const refuse = (message, bundle) => {
        refused.push({ message, bundle });
        reply({ error: { code: -32602, message } });
      };
      try {
        const call = JSON.parse(body);
        id = call.id;
        if (call.method !== "mev_sendBundle") return refuse("method not found");
        // Every request must be signed: the signer is who the node takes the searcher to be.
        const [claimed, signature] = (request.headers["x-flashbots-signature"] ?? "").split(":");
        const signer = signature && (await recoverMessageAddress({ message: keccak256(toHex(body)), signature }).catch(() => null));
        if (!signer || signer.toLowerCase() !== claimed.toLowerCase()) return refuse("invalid signature", call.params?.[0]);
        const bundle = call.params?.[0];
        const why = refusal(bundle);
        if (why) return refuse(why, bundle);
        bundles.push({ bundle, signer });
        reply({ result: { bundleHash: keccak256(toHex(JSON.stringify(bundle))) } });
      } catch (error) {
        refuse("parse error: " + error.message);
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  /** What a transaction paid the builder for its gas (the part of its fee that is not burnt). */
  const feeToBuilder = async (receipt) => {
    const block = await shadow.rpc("eth_getBlockByHash", [receipt.blockHash, false]);
    return BigInt(receipt.gasUsed) * (BigInt(receipt.effectiveGasPrice) - BigInt(block.baseFeePerGas ?? 0));
  };

  /**
   * Runs these signed transactions in a block of their own and tells what happened. As a builder
   * does, on a copy of the chain that nobody else sees: whoever follows the chain itself learns
   * nothing of a transaction, or of a block, before it is really there.
   * `paid` is what the builder was paid by all but the first of them.
   */
  async function trial(raws) {
    try {
      await shadow.rpc("anvil_reset", [{ forking: { jsonRpcUrl: chain.url, blockNumber: Number(await chain.rpc("eth_blockNumber")) } }]);
      await shadow.rpc("anvil_setCoinbase", [coinbase]);
      await shadow.rpc("evm_setAutomine", [false]);
      const before = BigInt(await shadow.rpc("eth_getBalance", [coinbase, "latest"]));
      for (const raw of raws) await shadow.rpc("eth_sendRawTransaction", [raw]);
      await shadow.rpc("evm_mine");
      const receipts = await Promise.all(raws.map((raw) => shadow.rpc("eth_getTransactionReceipt", [keccak256(raw)])));
      const after = BigInt(await shadow.rpc("eth_getBalance", [coinbase, "latest"]));
      return { receipts, paid: after - before - (receipts[0] ? await feeToBuilder(receipts[0]) : 0n) };
    } catch (error) {
      return { receipts: raws.map(() => null), paid: 0n, error: error.message.split("\n")[0] };
    }
  }

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    coinbase,
    bundles,
    refused,
    held,
    trial,
    /** How many are listening to the hints right now. */
    get listeners() {
      return streams.size;
    },

    /**
     * What a private RPC does with somebody's signed transaction: keeps it to itself and
     * announces it. With `amounts`, the hint carries the events the transaction would
     * emit, whole (the sender chose to share them); without, only that there is an event
     * and from which contract.
     */
    async protect(raw, { amounts = false } = {}) {
      const hash = keccak256(raw);
      const from = (await recoverTransactionAddress({ serializedTransaction: raw })).toLowerCase();
      const { receipts, error } = await trial([raw]);
      if (!receipts[0]) throw new Error("the transaction cannot be included: " + error);
      const logs = receipts[0].logs.map((log) => ({ address: log.address, topics: log.topics, data: amounts ? log.data : "0x" }));
      const event = { hash: keccak256(hash), logs, txs: null };
      held.push({ raw, hash, id: event.hash, from, alone: receipts[0] });
      for (const stream of streams) stream.write(`data: ${JSON.stringify(event)}\n\n`);
      return { hash, event };
    },

    /**
     * Builds one block for every transaction held: the transaction, then the bundle that
     * pays most among those that name it, are meant for this block and do not revert,
     * then the refund. Returns what went into each block.
     */
    async build() {
      const built = [];
      for (const user of held.splice(0)) {
        const next = Number(await chain.rpc("eth_blockNumber")) + 1;
        const alone = await trial([user.raw]); // what the sender would have had without anybody behind
        const mine = bundles.filter(({ bundle }) => bundle.body[0].hash === user.id);
        let winner = null;
        const left = [];
        for (const entry of mine) {
          const { bundle } = entry;
          const ours = bundle.body.slice(1).map((item) => item.tx);
          if (Number(bundle.inclusion.block) > next || Number(bundle.inclusion.maxBlock ?? bundle.inclusion.block) < next) {
            left.push({ ...entry, why: "not meant for this block" });
            continue;
          }
          const tried = await trial([user.raw, ...ours]);
          const inOrder = tried.receipts.every((receipt, i) => receipt && Number(receipt.transactionIndex) === i);
          const allWell = inOrder && tried.receipts.every((receipt) => receipt.status === "0x1");
          if (!allWell) {
            left.push({ ...entry, why: tried.error ?? (inOrder ? "it reverts" : "it cannot be included") });
            continue;
          }
          const payment = tried.paid;
          if (winner === null || payment > winner.payment) {
            if (winner) left.push({ ...winner, why: "another bundle pays more" });
            winner = { ...entry, ours, payment };
          } else left.push({ ...entry, why: "another bundle pays more" });
        }
        // Bundles are for one announced transaction: once it is in a block they are spent.
        for (const entry of mine) bundles.splice(bundles.indexOf(entry), 1);

        const refund = winner ? (winner.payment * BigInt(Math.round(refundShare * 1e6))) / 1_000_000n : 0n;
        await chain.rpc("evm_setAutomine", [false]);
        let refundHash = null;
        try {
          await chain.rpc("eth_sendRawTransaction", [user.raw]);
          for (const raw of winner?.ours ?? []) await chain.rpc("eth_sendRawTransaction", [raw]);
          if (refund > 0n) refundHash = await chain.wallets[builder].sendTransaction({ to: user.from, value: refund, gas: 21_000n });
          await chain.rpc("evm_mine");
        } finally {
          await chain.rpc("evm_setAutomine", [true]);
        }
        const receipt = (hash) => chain.rpc("eth_getTransactionReceipt", [hash]);
        built.push({
          number: next,
          user: { hash: user.hash, from: user.from, receipt: await receipt(user.hash), alone: alone.receipts[0] },
          backrun: winner && { signer: winner.signer, payment: winner.payment, receipts: await Promise.all(winner.ours.map((raw) => receipt(keccak256(raw)))) },
          refund,
          refundHash,
          left: left.map(({ signer, why }) => ({ signer, why })),
        });
      }
      return built;
    },

    async stop() {
      for (const stream of streams) stream.end();
      server.close();
      await shadow.stop();
    },
  };
}
