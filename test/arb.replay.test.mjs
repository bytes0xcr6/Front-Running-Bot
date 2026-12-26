// Replays a recording of the real Base market (test/fixtures) through the
// bot's decision code, with no network: the same market must always produce
// the same trades. Guards the math and the search against accidental changes,
// for instance when the code is made faster.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { CHAINS } from "../arb/chains.mjs";
import { loadCapture, replay } from "../arb/capture.mjs";
import { simulate } from "../arb/cycles.mjs";

const capture = loadCapture(new URL("./fixtures/base.capture.json.gz", import.meta.url).pathname);

test("a recorded market always produces the same trades", () => {
  const hash = createHash("sha256");
  const trades = [];
  const { book } = replay(capture, CHAINS.base, {
    onBlock(number, candidates) {
      for (const c of candidates) {
        hash.update(`${number}:${c.key}:${c.base}:${c.amountIn}:${c.profit};`);
        trades.push(c);
        // What the engine proposes is what the exact pool math says, not an estimate.
        assert.equal(simulate(c.cycle, c.amountIn) - c.amountIn, c.profit);
        assert.ok(c.profit > 0n && c.netUsd > 0);
      }
    },
  });
  assert.equal(capture.blocks.length, 900);
  assert.equal(book.pools.size, 385);
  assert.equal(trades.length, 4);
  assert.equal(hash.digest("hex").slice(0, 16), "6313caecb7937133");
});
