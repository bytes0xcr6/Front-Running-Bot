const test = require("node:test");
const assert = require("node:assert/strict");
const { V2_SWAP, V3_SWAP, decodeSwap, findCandidates, confirm } = require("../detector.js");
// Swaps of one pool each, recorded from BNB Smart Chain.
const blocks = require("./blocks.json");

const detect = ({ logs, txs }) => {
  const senders = new Map(Object.entries(txs));
  return findCandidates(logs)
    .map((candidate) => confirm(candidate, senders))
    .filter(Boolean);
};

const word = (n) => BigInt.asUintN(256, BigInt(n)).toString(16).padStart(64, "0");
const log = (topic, tx, ...amounts) => ({
  address: "0xpool",
  topics: [topic],
  data: `0x${amounts.map(word).join("")}`,
  transactionHash: `0x${tx}`,
  transactionIndex: `0x${tx}`,
  logIndex: `0x${tx}`,
});

test("finds a real sandwich sent from two wallets of one contract", () => {
  const found = detect(blocks.sandwich);
  assert.equal(found.length, 1);
  const [{ front, back, victims, attacker, profit }] = found;
  assert.deepEqual([front.index, victims.map((v) => v.index), back.index], [1, [60], 100]);
  assert.equal(attacker, blocks.sandwich.txs[front.tx].to);
  assert.ok(profit > 0n);
});

test("finds a second real sandwich", () => {
  assert.equal(detect(blocks.sandwich2).length, 1);
});

test("ignores trades that only share a public router", () => {
  assert.equal(findCandidates(blocks.publicRouter.logs).length, 1);
  assert.equal(detect(blocks.publicRouter).length, 0);
});

test("does not count tokens the seller already had as profit", () => {
  assert.equal(findCandidates(blocks.oversold.logs).length, 0);
});

test("needs a victim in between, trading in the same direction", () => {
  const front = log(V2_SWAP, 1, 100, 0, 0, 1000);
  const back = log(V2_SWAP, 3, 0, 1000, 110, 0);
  const sameWay = log(V2_SWAP, 2, 500, 0, 0, 4000);
  const otherWay = log(V2_SWAP, 2, 0, 4000, 500, 0);
  assert.equal(findCandidates([front, sameWay, back]).length, 1);
  assert.equal(findCandidates([front, otherWay, back]).length, 0);
  assert.equal(findCandidates([front, back]).length, 0);
});

test("does not call the attacker's own trades victims", () => {
  const logs = [
    log(V2_SWAP, 1, 100, 0, 0, 1000),
    log(V2_SWAP, 2, 500, 0, 0, 4000),
    log(V2_SWAP, 3, 0, 1000, 110, 0),
  ];
  const tx = { from: "0xa", to: "0xb" };
  assert.equal(detect({ logs, txs: { "0x1": tx, "0x2": tx, "0x3": tx } }).length, 0);
});

test("reads V2 and V3 swaps the same way", () => {
  const v2 = decodeSwap(log(V2_SWAP, 1, 0, 70, 30, 0));
  const v3 = decodeSwap(log(V3_SWAP, 1, -30, 70));
  assert.deepEqual(v2, v3);
  assert.deepEqual([v3.buys1, v3.amountIn, v3.amountOut], [false, 70n, 30n]);
});
