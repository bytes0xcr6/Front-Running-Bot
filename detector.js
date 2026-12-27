// Finds sandwich attacks among the swaps of one block. Pure functions: no
// network, no wallet.
//
// A sandwich is three transactions in the same pool, in this order:
//   1. front:  the attacker buys, which pushes the price up
//   2. victim: somebody else buys in the same direction, at the worse price
//   3. back:   the attacker sells what they bought in step 1, at a profit

// Event signatures: Swap(...) of PancakeSwap V2 pairs and V3 pools.
const V2_SWAP =
  "0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822";
const V3_SWAP =
  "0x19b47279256b2a23a1665c810c8d55a1758940ee09377d4f8d26497a3577dc83";

// How far the amount sold back may be from the amount bought, in %. Tokens that
// charge a transfer fee never match exactly.
const TOLERANCE = 10n;

const word = (data, i) => BigInt("0x" + data.slice(2 + i * 64, 66 + i * 64));

/**
 * Turns a Swap log into { pool, tx, index, buys1, amountIn, amountOut }.
 * `buys1` is true when token0 went in and token1 came out. Returns null for
 * swaps that cannot be read as a plain "one token in, the other out".
 */
function decodeSwap(log) {
  let in0, in1, out0, out1;
  if (log.topics[0] === V2_SWAP) {
    [in0, in1, out0, out1] = [0, 1, 2, 3].map((i) => word(log.data, i));
    // Tokens with a transfer fee can leave dust on the other side: use the net.
    [in0, out0] = in0 > out0 ? [in0 - out0, 0n] : [0n, out0 - in0];
    [in1, out1] = in1 > out1 ? [in1 - out1, 0n] : [0n, out1 - in1];
  } else {
    // V3 amounts are signed: positive went into the pool, negative came out.
    const [a0, a1] = [0, 1].map((i) => BigInt.asIntN(256, word(log.data, i)));
    [in0, out0] = a0 > 0n ? [a0, 0n] : [0n, -a0];
    [in1, out1] = a1 > 0n ? [a1, 0n] : [0n, -a1];
  }
  const buys1 = in0 > 0n;
  const amountIn = buys1 ? in0 : in1;
  const amountOut = buys1 ? out1 : out0;
  if (amountIn === 0n || amountOut === 0n) return null;
  return {
    pool: log.address,
    tx: log.transactionHash,
    index: Number(log.transactionIndex),
    order: Number(log.logIndex),
    buys1,
    amountIn,
    amountOut,
  };
}

/**
 * Step 1, amounts only: pairs of swaps that could be the two ends of a
 * sandwich. Most blocks have none, so most blocks need no further requests.
 */
function findCandidates(logs) {
  const pools = new Map();
  for (const log of logs) {
    const swap = decodeSwap(log);
    if (!swap) continue;
    const swaps = pools.get(swap.pool);
    if (swaps) swaps.push(swap);
    else pools.set(swap.pool, [swap]);
  }

  const found = [];
  for (const swaps of pools.values()) {
    if (swaps.length < 3) continue;
    swaps.sort((a, b) => a.order - b.order);
    const used = new Set();
    for (const front of swaps) {
      for (const back of swaps) {
        if (back.index <= front.index + 1 || back.buys1 === front.buys1) continue;
        if (used.has(front) || used.has(back)) continue;
        const gap = back.amountIn - front.amountOut;
        if ((gap < 0n ? -gap : gap) * 100n > front.amountOut * TOLERANCE) continue;
        // If they sold more than they had bought, count only the matching part.
        const extra = back.amountIn > front.amountOut;
        const earned = extra
          ? (back.amountOut * front.amountOut) / back.amountIn
          : back.amountOut;
        const profit = earned - front.amountIn;
        if (profit <= 0n) continue;
        const victims = swaps.filter(
          (s) =>
            s.buys1 === front.buys1 && s.index > front.index && s.index < back.index
        );
        if (victims.length === 0) continue;
        used.add(front).add(back);
        found.push({ pool: front.pool, front, back, victims, profit });
      }
    }
  }
  return found;
}

/**
 * Step 2, who sent them: keeps a candidate only when both ends belong to the
 * same actor. `txs` maps a transaction hash to { from, to }.
 *
 * Same sender is proof enough. Bots also rotate wallets behind one contract, so
 * the same contract counts too, unless a victim went through it: then it is a
 * public router that everybody uses.
 */
function confirm(candidate, txs) {
  const front = txs.get(candidate.front.tx);
  const back = txs.get(candidate.back.tx);
  if (!front || !back) return null;
  const victims = candidate.victims.filter((v) => {
    const tx = txs.get(v.tx);
    return tx && tx.from !== front.from && tx.from !== back.from;
  });
  if (victims.length === 0) return null;
  const sameSender = front.from === back.from;
  const sameContract =
    front.to === back.to && !victims.some((v) => txs.get(v.tx).to === front.to);
  if (!sameSender && !sameContract) return null;
  return { ...candidate, victims, attacker: sameSender ? front.from : front.to };
}

module.exports = { V2_SWAP, V3_SWAP, decodeSwap, findCandidates, confirm };
