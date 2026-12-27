// The connection to the node: several HTTP nodes with one taking over from
// another, following blocks by polling, and reads that fit what a node allows.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { after, describe, test } from "node:test";
import { decodeFunctionData, encodeFunctionResult, parseAbi } from "viem";
import { describePools } from "../arb/loader.mjs";
import { endpoints, fetchLogs, httpRpc, watchBlocks } from "../arb/node.mjs";

/** A local JSON-RPC node that answers with whatever `answer(request)` returns: { status } or a reply body. */
async function fakeNode(answer) {
  const seen = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const call = JSON.parse(body);
      seen.push(call.method);
      const reply = answer(call);
      response.writeHead(reply.status ?? 200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, ...reply }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => server.close() };
}

/**
 * A local WebSocket node, just enough of the protocol for one JSON message each way at a time.
 * `answer(message, connection)` returns the reply to send, or nothing.
 */
async function fakeSocketNode(answer) {
  let connections = 0;
  const server = createServer();
  server.on("upgrade", (request, socket) => {
    const connection = ++connections;
    const accept = createHash("sha1").update(request.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on("error", () => {});
    socket.on("data", (frame) => {
      if ((frame[0] & 0x0f) === 8) return socket.end(Buffer.from([0x88, 0])); // the client closes: close back
      if ((frame[0] & 0x0f) !== 1) return;
      const long = (frame[1] & 0x7f) === 126;
      const length = long ? frame.readUInt16BE(2) : frame[1] & 0x7f;
      const mask = frame.subarray(long ? 4 : 2, long ? 8 : 6);
      const text = Buffer.from(frame.subarray(long ? 8 : 6, (long ? 8 : 6) + length).map((byte, i) => byte ^ mask[i % 4])).toString();
      const reply = answer(JSON.parse(text), connection);
      if (!reply) return;
      const body = Buffer.from(JSON.stringify(reply));
      socket.write(Buffer.concat([body.length < 126 ? Buffer.from([0x81, body.length]) : Buffer.from([0x81, 126, body.length >> 8, body.length & 255]), body]));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `ws://127.0.0.1:${server.address().port}`, connections: () => connections, close: () => (server.closeAllConnections(), server.close()) };
}

describe("asking several nodes", () => {
  const nodes = [];
  const start = async (answer) => nodes[nodes.push(await fakeNode(answer)) - 1];
  after(() => nodes.forEach((node) => node.close()));

  test("reads one address, a list, or addresses separated by commas", () => {
    assert.deepEqual(endpoints("https://a"), ["https://a"]);
    assert.deepEqual(endpoints(["https://a", "https://b"]), ["https://a", "https://b"]);
    assert.deepEqual(endpoints("https://a, https://b"), ["https://a", "https://b"]);
  });

  test("moves on to the next node when one is busy, and stays there", async () => {
    const busy = await start(() => ({ status: 429 }));
    const limited = await start(() => ({ error: { code: -32005, message: "rate limit exceeded" } }));
    const fine = await start(() => ({ result: "0x10" }));
    const rpc = httpRpc([busy.url, limited.url, fine.url]);
    assert.equal(await rpc("eth_blockNumber"), "0x10");
    assert.equal(await rpc("eth_blockNumber"), "0x10");
    assert.deepEqual([busy.seen.length, limited.seen.length, fine.seen.length], [1, 1, 2]);
  });

  test("moves on when a node's free allowance is spent, in the words public nodes use", async () => {
    // Seen on a public node of Base on 27 December 2026: every request answered with this, for hours.
    const spent = await start(() => ({ error: { code: -32001, message: "You've reached the usage limit for your current plan. To continue with higher limits and uninterrupted access, please upgrade" } }));
    const quota = await start(() => ({ error: { code: -32005, message: "daily request quota reached" } }));
    const fine = await start(() => ({ result: "0x10" }));
    const rpc = httpRpc([spent.url, quota.url, fine.url]);
    assert.equal(await rpc("eth_call", [{}]), "0x10");
    assert.equal(await rpc("eth_call", [{}]), "0x10", "and it stays with the node that answers");
    assert.deepEqual([spent.seen.length, quota.seen.length, fine.seen.length], [1, 1, 2]);
  });

  test("a plan's time limit is a busy node too", async () => {
    // Seen on another public node of Base the same day, for one request in a few hundred.
    const slow = await start(() => ({ error: { code: 30, message: "Request timeout on the free plan, please upgrade to paid plan" } }));
    const fine = await start(() => ({ result: "0x10" }));
    assert.equal(await httpRpc([slow.url, fine.url])("eth_call", [{}]), "0x10");
    assert.deepEqual([slow.seen.length, fine.seen.length], [1, 1]);
  });

  test("does not ask again, nor anybody else, when the node refuses the request itself", async () => {
    const first = await start(() => ({ error: { code: 3, message: "execution reverted", data: "0x1234" } }));
    const second = await start(() => ({ result: "0x1" }));
    const rpc = httpRpc([first.url, second.url]);
    await assert.rejects(rpc("eth_call", [{}]), (error) => error.data === "0x1234" && /eth_call: execution reverted/.test(error.message));
    assert.deepEqual([first.seen.length, second.seen.length], [1, 0]);
  });

  test("asks for events a few kinds at a time when the node takes no more, and keeps them in order", async () => {
    // Like BSC's public nodes: at most four kinds of event per request.
    const log = (block, index, topic) => ({ blockNumber: "0x" + block.toString(16), logIndex: "0x" + index.toString(16), topics: [topic] });
    const chain = [log(5, 0, "0xa"), log(5, 1, "0xk"), log(5, 2, "0xb"), log(6, 0, "0xj"), log(6, 1, "0xa")];
    const asked = [];
    const node = await start(({ params }) => {
      const wanted = params[0].topics[0];
      asked.push(wanted.length);
      if (wanted.length > 4) return { error: { code: -32005, message: "exceed max addresses or topics per search position" } };
      return { result: chain.filter((l) => wanted.includes(l.topics[0])) };
    });
    const rpc = httpRpc([node.url]);
    const topics = ["0xa", "0xb", "0xc", "0xd", "0xe", "0xf", "0xg", "0xh", "0xi", "0xj", "0xk"];
    const logs = await fetchLogs(rpc, topics, 5, 6);
    assert.deepEqual(logs, chain, "every event, in the order of the chain");
    assert.deepEqual(asked, [11, 6, 3, 3, 3, 2], "it halves the request until the node takes it");
    // And it remembers what this node takes: no refused request the next time.
    asked.length = 0;
    await fetchLogs(rpc, topics, 7, 8);
    assert.deepEqual(asked, [3, 3, 3, 2]);
  });

  test("a node that refuses the range itself is not asked for ever, and the first refusal is the one reported", async () => {
    const asked = [];
    const node = await start(({ params }) => {
      asked.push(params[0].topics[0].length);
      return { error: { code: -32602, message: asked.length === 1 ? "requested range too large" : "no" } };
    });
    const rpc = httpRpc([node.url]);
    await assert.rejects(fetchLogs(rpc, ["0xa", "0xb", "0xc", "0xd"], 1, 9000, 9000), /requested range too large/);
    assert.deepEqual(asked, [4, 2, 1]);
    // Nothing was learned about this node: the next request starts whole again.
    asked.length = 0;
    await assert.rejects(fetchLogs(rpc, ["0xa", "0xb", "0xc", "0xd"], 1, 2));
    assert.equal(asked[0], 4);
  });

  test("gives up, saying why, when every node stays busy", async () => {
    const busy = await start(() => ({ status: 429 }));
    const rpc = httpRpc(busy.url, { retries: 1 });
    await assert.rejects(rpc("eth_blockNumber"), /eth_blockNumber: HTTP 429/);
    assert.equal(busy.seen.length, 2);
  });
});

test("without a WebSocket, follows the chain by polling and hands blocks over in order", async () => {
  let head = 100;
  const log = (block, index) => ({ blockNumber: "0x" + block.toString(16), logIndex: "0x" + index.toString(16), address: "0xpool", topics: [] });
  const rpc = async (method, params) => {
    if (method === "eth_blockNumber") return "0x" + (head += 2).toString(16); // two new blocks per poll
    const [from, to] = [Number(params[0].fromBlock), Number(params[0].toBlock)];
    const logs = [];
    for (let block = from; block <= to; block++) if (block % 2 === 0) logs.push(log(block, 0), log(block, 1)); // odd blocks are empty
    return logs;
  };
  const got = [];
  const stop = watchBlocks({ rpc, topics: [], pollMs: 5, onBlock: (number, logs) => got.push([number, logs.map((l) => Number(l.logIndex))]) });
  while (got.length < 3) await new Promise((resolve) => setTimeout(resolve, 5));
  stop();
  // The first poll only finds where the chain is; then every block with events comes once, in order.
  assert.deepEqual(got.slice(0, 3), [[104, [0, 1]], [106, [0, 1]], [108, [0, 1]]]);
});

describe("reading many pools in one request", () => {
  const abi = parseAbi([
    "struct Call { address target; bool allowFailure; bytes callData; }",
    "struct Result { bool success; bytes returnData; }",
    "function aggregate3(Call[] calls) view returns (Result[])",
  ]);
  const word = (n) => BigInt(n).toString(16).padStart(64, "0");
  const pair = (i) => "0x" + (0xa000 + i).toString(16).padStart(40, "0");
  const BURNER = "0x" + "bb".repeat(20);

  /** A node whose requests may hold `budget` calls and no contract that burns its gas. Every other address is a V2 pair. */
  const stingyNode = (budget, requests) => async (method, params) => {
    if (method === "eth_blockNumber") return "0x64";
    const [calls] = decodeFunctionData({ abi, data: params[0].data }).args;
    requests.push(calls.length);
    if (calls.length > budget || calls.some((call) => call.target.toLowerCase() === BURNER)) throw new Error("eth_call: out of gas");
    const results = calls.map(({ callData }, i) => {
      if (i === 0) return { success: true, returnData: "0x" + word(100) }; // getBlockNumber
      if (callData === "0x0dfe1681") return { success: true, returnData: "0x" + word(0x1111) }; // token0
      if (callData === "0xd21220a7") return { success: true, returnData: "0x" + word(0x2222) }; // token1
      if (callData === "0x0902f1ac") return { success: true, returnData: "0x" + word(5000) + word(7000) + word(0) }; // getReserves
      return { success: false, returnData: "0x" };
    });
    return encodeFunctionResult({ abi, functionName: "aggregate3", result: results });
  };

  test("asks again in smaller pieces when the node gives a request little gas", async () => {
    const requests = [];
    const pools = Array.from({ length: 30 }, (_, i) => pair(i));
    const described = await describePools(stingyNode(100, requests), pools);
    assert.equal(described.size, 30);
    assert.ok([...described.values()].every((meta) => meta && meta.v3 === false && meta.reserve0 === 5000n && meta.block === 100));
    assert.ok(requests[0] > 100 && requests.slice(1).every((size) => size < requests[0]), "the first request was too big; the ones after it were smaller");
  });

  test("one contract that burns all its gas does not hide the pools next to it", async () => {
    const requests = [];
    const pools = [pair(1), pair(2), BURNER, pair(3), pair(4)];
    const described = await describePools(stingyNode(1000, requests), pools);
    assert.equal(described.get(BURNER), null, "it is not a pool");
    for (const good of [pair(1), pair(2), pair(3), pair(4)]) assert.equal(described.get(good).reserve1, 7000n);
  });

  test("any other failure is not swallowed", async () => {
    await assert.rejects(describePools(async () => Promise.reject(new Error("eth_call: HTTP 500")), [pair(1)]), /HTTP 500/);
  });
});

test("a WebSocket node too busy to take the subscription is asked again at once, on a new connection", async () => {
  // Seen on Arc's public node on 27 December 2026: "rate limit exceeded" to one subscription in two.
  const topics = Array.from({ length: 13 }, (_, i) => "0x" + String(i).padStart(64, "0")); // as many as the bot follows
  const node = await fakeSocketNode((message, connection) =>
    message.method !== "eth_subscribe" ? null : connection === 1 ? { jsonrpc: "2.0", id: message.id, error: { code: -32005, message: "rate limit exceeded" } } : { jsonrpc: "2.0", id: message.id, result: "0xabc" },
  );
  const said = [];
  const started = Date.now();
  const connected = await new Promise((resolve) => {
    const stop = watchBlocks({ ws: node.url, rpc: async () => "0x1", topics, onBlock: () => {}, onStatus: (status) => (said.push(status), status === "connected" && (stop(), resolve(true))) });
    setTimeout(() => (stop(), resolve(false)), 5000);
  });
  node.close();
  assert.ok(connected, "it is subscribed: " + said.join(" | "));
  assert.equal(node.connections(), 2);
  assert.match(said[0], /subscription refused: rate limit exceeded/);
  assert.ok(Date.now() - started < 3000, "without waiting for the connection to go quiet");
});

test("a WebSocket node that does not offer subscriptions is not asked over and over", async () => {
  const node = await fakeSocketNode((message) => (message.method === "eth_subscribe" ? { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "the method eth_subscribe does not exist" } } : null));
  const said = [];
  const stop = watchBlocks({ ws: node.url, rpc: async () => "0x1", topics: [], onBlock: () => {}, onStatus: (status) => said.push(status) });
  await new Promise((resolve) => setTimeout(resolve, 1200));
  stop();
  node.close();
  assert.equal(node.connections(), 1, "one connection, kept: " + said.join(" | "));
  assert.match(said[0], /subscription refused/);
});
