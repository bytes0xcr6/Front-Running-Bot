// A throwaway local chain (anvil) with the real contracts of Uniswap V2, V3 and V4, Algebra
// (its first version and today's) and PancakeSwap Infinity, for tests.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createPublicClient, createWalletClient, encodeDeployData, getContractAddress, http, numberToHex, parseAbi } from "viem";
import { TOPIC } from "../../arb/events.mjs";
import { infinityPoolId, v4PoolId } from "../../arb/loader.mjs";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { build, buildInfinity, foundryTool } from "../../scripts/build-contract.mjs";

const require = createRequire(import.meta.url);

// anvil's well-known test keys. They hold no real funds anywhere.
export const KEYS = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
];

const artifactOf = (path) => JSON.parse(readFileSync(require.resolve(path), "utf8"));
const ours = (file, name) => artifactOf(`../../out/${file}.sol/${name}.json`);
const own = (file, name = file) => {
  const a = ours(file, name);
  return { abi: a.abi, bytecode: a.bytecode.object };
};

export const ABI = {
  token: parseAbi([
    "function mint(address to, uint256 amount)",
    "function transfer(address to, uint256 amount) returns (bool)",
    "function balanceOf(address) view returns (uint256)",
  ]),
  pair: artifactOf("@uniswap/v2-core/build/UniswapV2Pair.json").abi,
  v2Factory: artifactOf("@uniswap/v2-core/build/UniswapV2Factory.json").abi,
  v3Factory: artifactOf("@uniswap/v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json").abi,
  pool: artifactOf("@uniswap/v3-core/artifacts/contracts/UniswapV3Pool.sol/UniswapV3Pool.json").abi,
  v4Manager: artifactOf("@uniswap/v4-core/out/PoolManager.sol/PoolManager.json").abi,
  algebraFactory: artifactOf("@cryptoalgebra/integral-core/artifacts/contracts/AlgebraFactory.sol/AlgebraFactory.json").abi,
  algebraPool: artifactOf("@cryptoalgebra/integral-core/artifacts/contracts/AlgebraPool.sol/AlgebraPool.json").abi,
  algebraOldFactory: artifactOf("@cryptoalgebra/core/artifacts/contracts/AlgebraFactory.sol/AlgebraFactory.json").abi,
  algebraOldPool: artifactOf("@cryptoalgebra/core/artifacts/contracts/AlgebraPool.sol/AlgebraPool.json").abi,
};
export const NO_HOOK = "0x0000000000000000000000000000000000000000";

// Test files run side by side, each in a process of its own: four ports apiece, so that a file
// that starts a second chain does not land on its neighbour's.
let nextPort = 8600 + (process.pid % 300) * 6;

/** Launches anvil and waits until it answers. Returns the process, or throws with what anvil said. */
async function launch(args, url, patient) {
  const child = spawn(foundryTool("anvil"), args, { stdio: ["ignore", "ignore", "pipe"] });
  let complaint = "";
  let exited = false;
  child.stderr.on("data", (chunk) => (complaint += chunk));
  child.on("exit", () => (exited = true));
  // Short probes: a request sent while anvil is still starting can go unanswered.
  const probe = { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' };
  const deadline = Date.now() + (patient ? 25_000 : 10_000);
  while (!exited && Date.now() < deadline) {
    try {
      const reply = await fetch(url, { ...probe, signal: AbortSignal.timeout(patient ? 3000 : 500) });
      if (reply.ok) return child;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  child.kill("SIGKILL");
  throw new Error("anvil did not start: " + (complaint.trim().split("\n").slice(0, 4).join(" ") || "no answer"));
}

/**
 * Starts anvil and returns helpers bound to it. Call stop() when done.
 * With `forkUrl` it is a copy of a real chain, as of `forkBlock` or as it is
 * now. With `fifo`, transactions waiting for a block go in as they arrived,
 * not by what they pay. `patience` is how long to wait for an answer (ms).
 * A copy calls itself chain 31337 unless `chainId` says otherwise: signatures
 * made for the real chain (permits) are only good on a copy that keeps its id.
 * A `gentle` copy asks the node behind it no faster than a public node allows,
 * and is stopped in a way that lets anvil keep what it has fetched for the next copy.
 */
export async function startChain({ forkUrl, forkBlock, fifo, gentle, fresh, chainId = 31337, patience = 30_000 } = {}) {
  const port = nextPort++;
  const args = ["--port", String(port), "--silent", "--block-base-fee-per-gas", "0", "--gas-price", "1000000000"];
  // Algebra's first version is published unoptimised, larger than a chain allows a contract to be.
  if (!forkUrl) args.push("--code-size-limit", "70000");
  // Ask the node as fast as it answers, and try again (waiting longer each time) when it says "too many requests".
  if (forkUrl) args.push("--fork-url", forkUrl, "--chain-id", String(chainId), "--retries", "8", "--fork-retry-backoff", "400", "--timeout", "20000");
  if (forkUrl) args.push(...(gentle ? ["--compute-units-per-second", "250"] : ["--no-rate-limit"]));
  if (forkBlock) args.push("--fork-block-number", String(forkBlock));
  if (fifo) args.push("--order", "fifo");
  // A copy of a chain that goes on changing: nothing read from it is kept on disk.
  if (fresh) args.push("--no-storage-caching");
  const url = `http://127.0.0.1:${port}`;
  let child;
  // A public node may refuse the first requests of a copy (rate limits): try a few times.
  for (let attempt = 1; !child; attempt++) {
    try {
      child = await launch(args, url, Boolean(forkUrl));
    } catch (error) {
      if (!forkUrl || attempt === 4) throw error;
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
  const transport = http(url, { timeout: patience });
  const chain = { ...foundry, id: chainId };
  const client = createPublicClient({ chain, transport, pollingInterval: 20 });
  const wallets = KEYS.map((key) => createWalletClient({ account: privateKeyToAccount(key), chain, transport }));
  const rpc = (method, params = []) => client.request({ method, params });
  if (forkUrl) {
    // The test keys are public, so on real chains their accounts are emptied by bots and may
    // even have been turned into contracts: make them plain funded wallets in the copy.
    for (const { account } of wallets) {
      await rpc("anvil_setCode", [account.address, "0x"]);
      await rpc("anvil_setBalance", [account.address, "0x" + (10n ** 22n).toString(16)]);
    }
  }

  /**
   * Waits for a transaction to be in a block. Asks for the receipt directly,
   * again and again: this chain only makes a block when it gets a transaction,
   * so waiting for "the next block" can wait forever.
   */
  const receiptOf = async (hash, what) => {
    for (const deadline = Date.now() + 60_000; Date.now() < deadline; await new Promise((r) => setTimeout(r, 5))) {
      const receipt = await client.getTransactionReceipt({ hash }).catch(() => null);
      if (!receipt) continue;
      if (receipt.status !== "success") throw new Error(what + " reverted");
      return receipt;
    }
    throw new Error(what + " was not included in a block");
  };

  /** Sends a transaction from wallet `from` and waits for it. Throws if it reverts. */
  const send = async (from, request) => receiptOf(await wallets[from].sendTransaction({ gas: 12_000_000n, ...request }), "transaction");
  const write = async (from, address, abi, functionName, args = [], gas = 12_000_000n) =>
    receiptOf(await wallets[from].writeContract({ address, abi, functionName, args, gas }), functionName);
  const deploy = async ({ abi, bytecode }, args = [], from = 0) => {
    // Room for the largest contract of all (Algebra's first pool deployer, published unoptimised).
    const receipt = await send(from, { data: encodeDeployData({ abi, bytecode, args }), gas: 25_000_000n });
    return receipt.contractAddress.toLowerCase();
  };
  const read = (address, abi, functionName, args = []) => client.readContract({ address, abi, functionName, args });

  return {
    url,
    client,
    wallets,
    addresses: wallets.map((w) => w.account.address.toLowerCase()),
    rpc,
    send,
    write,
    deploy,
    read,
    stop: () => child.kill(gentle ? "SIGINT" : "SIGKILL"),
  };
}

/** Compiles the contracts once and returns the deployable pieces. */
let compiled;
export function contracts() {
  if (!compiled) {
    build();
    buildInfinity();
    const packaged = (path) => {
      const { abi, bytecode } = artifactOf(path);
      return { abi, bytecode };
    };
    const infinity = (name) => {
      const a = artifactOf(`../../out/infinity/${name}.sol/${name}.json`);
      return { abi: a.abi, bytecode: a.bytecode.object };
    };
    const v2 = artifactOf("@uniswap/v2-core/build/UniswapV2Factory.json");
    const v3 = artifactOf("@uniswap/v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json");
    const v4 = artifactOf("@uniswap/v4-core/out/PoolManager.sol/PoolManager.json");
    compiled = {
      executor: own("ArbExecutor"),
      token: own("TestToken"),
      noReturnToken: own("TestToken", "NoReturnToken"),
      v3Helper: own("V3Helper"),
      evilPool: own("EvilPool"),
      multicall: own("Multicall"),
      v2Factory: { abi: v2.abi, bytecode: v2.bytecode.startsWith("0x") ? v2.bytecode : "0x" + v2.bytecode },
      v3Factory: { abi: v3.abi, bytecode: v3.bytecode },
      v4Manager: { abi: v4.abi, bytecode: v4.bytecode.object },
      v4Helper: own("V4Helper"),
      wrapped: own("TestToken", "TestWrapped"),
      watchingHook: { abi: ours("V4Helper", "WatchingHook").abi, code: ours("V4Helper", "WatchingHook").deployedBytecode.object },
      // Algebra as published: today's version (Integral 1.2) and the first one (QuickSwap V3 runs on it).
      algebraFactory: packaged("@cryptoalgebra/integral-core/artifacts/contracts/AlgebraFactory.sol/AlgebraFactory.json"),
      algebraDeployer: packaged("@cryptoalgebra/integral-core/artifacts/contracts/AlgebraPoolDeployer.sol/AlgebraPoolDeployer.json"),
      algebraOldFactory: packaged("@cryptoalgebra/core/artifacts/contracts/AlgebraFactory.sol/AlgebraFactory.json"),
      algebraOldDeployer: packaged("@cryptoalgebra/core/artifacts/contracts/AlgebraPoolDeployer.sol/AlgebraPoolDeployer.json"),
      algebraOldFeeKeeper: packaged("@cryptoalgebra/core/artifacts/contracts/DataStorageOperator.sol/DataStorageOperator.json"),
      algebraHelper: own("AlgebraHelper"),
      // PancakeSwap Infinity, compiled from its own source.
      infinityVault: infinity("Vault"),
      infinityManager: infinity("CLPoolManager"),
      infinityHelper: own("InfinityHelper"),
      infinityHook: own("InfinityHelper", "InfinityWatchingHook"),
    };
  }
  return compiled;
}

const E18 = 10n ** 18n;
export const units = (n) => BigInt(Math.round(n * 1e6)) * (E18 / 10n ** 6n);

/** sqrt(amount1 / amount0) as the Q64.96 number a V3 pool is initialised with. */
export function sqrtPriceX96(amount1, amount0) {
  const ratio = (amount1 << 192n) / amount0;
  let x = ratio;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + ratio / x) / 2n;
  }
  return x;
}

/**
 * A small market on a fresh chain. Returns helpers to create tokens, V2 pairs
 * and V3 pools at chosen prices.
 */
export async function market(chain) {
  const c = contracts();
  const multicall = await chain.deploy(c.multicall);
  const v2Factories = [await chain.deploy(c.v2Factory, [chain.addresses[0]]), await chain.deploy(c.v2Factory, [chain.addresses[0]])];
  const v3Factory = await chain.deploy(c.v3Factory);
  const helper = await chain.deploy(c.v3Helper);
  const trader = chain.addresses[0];

  const token = async (symbol, feeBps = 0) => chain.deploy(c.token, [symbol, BigInt(feeBps)]);

  /** A V2 pair holding `amountA` of `a` and `amountB` of `b`, on factory 0 or 1. */
  const v2Pair = async (a, b, amountA, amountB, factory = 0) => {
    await chain.write(0, v2Factories[factory], ABI.v2Factory, "createPair", [a, b]);
    const pair = (await chain.read(v2Factories[factory], ABI.v2Factory, "getPair", [a, b])).toLowerCase();
    await chain.write(0, a, ABI.token, "mint", [pair, amountA]);
    await chain.write(0, b, ABI.token, "mint", [pair, amountB]);
    await chain.write(0, pair, ABI.pair, "mint", [trader]);
    return pair;
  };

  /** Swaps `amountIn` of `tokenIn` on a V2 pair, like any trader would. */
  const v2Swap = async (pair, tokenIn, amountIn) => {
    const token0 = (await chain.read(pair, ABI.pair, "token0")).toLowerCase();
    const [reserve0, reserve1] = await chain.read(pair, ABI.pair, "getReserves");
    const zeroForOne = token0 === tokenIn;
    const [reserveIn, reserveOut] = zeroForOne ? [reserve0, reserve1] : [reserve1, reserve0];
    const out = (amountIn * 997n * reserveOut) / (reserveIn * 1000n + amountIn * 997n);
    await chain.write(0, tokenIn, ABI.token, "mint", [pair, amountIn]);
    await chain.write(0, pair, ABI.pair, "swap", [zeroForOne ? 0n : out, zeroForOne ? out : 0n, trader, "0x"]);
  };

  /** A V3 pool priced at amountB of `b` per amountA of `a`, with liquidity around that price. */
  const v3Pool = async (a, b, amountA, amountB, fee = 3000, liquidity = units(50_000), width = 6000) => {
    await chain.write(0, v3Factory, ABI.v3Factory, "createPool", [a, b, fee]);
    const pool = (await chain.read(v3Factory, ABI.v3Factory, "getPool", [a, b, fee])).toLowerCase();
    const aIs0 = BigInt(a) < BigInt(b);
    const price = aIs0 ? sqrtPriceX96(amountB, amountA) : sqrtPriceX96(amountA, amountB);
    await chain.write(0, pool, ABI.pool, "initialize", [price]);
    const [, tick] = await chain.read(pool, ABI.pool, "slot0");
    const spacing = await chain.read(pool, ABI.pool, "tickSpacing");
    const middle = Math.round(tick / spacing) * spacing;
    for (const t of [a, b]) await chain.write(0, t, ABI.token, "mint", [helper, units(1e12)]);
    await chain.write(0, helper, c.v3Helper.abi, "mint", [pool, middle - width, middle + width, liquidity]);
    return pool;
  };

  /** Adds a position to a V3 pool, `below` and `above` ticks away from the tick the pool was created at. */
  const v3Position = async (pool, below, above, liquidity) => {
    const [, tick] = await chain.read(pool, ABI.pool, "slot0");
    const spacing = await chain.read(pool, ABI.pool, "tickSpacing");
    const middle = Math.round(tick / spacing) * spacing;
    await chain.write(0, helper, c.v3Helper.abi, "mint", [pool, middle - below, middle + above, liquidity]);
  };

  /** Swaps on a V3 pool, paying from the helper's balance. */
  const v3Swap = async (pool, tokenIn, amountIn) => {
    const token0 = (await chain.read(pool, ABI.pool, "token0")).toLowerCase();
    await chain.write(0, tokenIn, ABI.token, "mint", [helper, amountIn]);
    await chain.write(0, helper, c.v3Helper.abi, "swap", [pool, token0 === tokenIn, amountIn]);
  };

  // ---- Uniswap V4: the real PoolManager, and a helper standing in for the PositionManager ----
  const manager = await chain.deploy(c.v4Manager, [chain.addresses[0]]);
  const v4Helper = await chain.deploy(c.v4Helper, [manager]);
  await chain.rpc("anvil_setBalance", [v4Helper, "0x" + (10n ** 30n).toString(16)]);
  const v4 = { manager, positions: v4Helper };

  /** A wrapped native coin (like WETH), with coins behind it to unwrap. */
  const wrapped = async () => {
    const token = await chain.deploy(c.wrapped);
    await chain.rpc("anvil_setBalance", [token, "0x" + (10n ** 30n).toString(16)]);
    return token;
  };

  /**
   * A V4 pool priced at amountB of `b` per amountA of `a`, with liquidity around that price.
   * With `native`, `a` is the wrapped token and the pool holds the coin itself.
   * Returns { id, key }: the id is how the bot knows the pool.
   */
  const v4Pool = async (a, b, amountA, amountB, { fee = 3000, spacing = 60, liquidity = units(50_000), width = 6000, hooks = NO_HOOK, native = false } = {}) => {
    const currencyA = native ? NO_HOOK : a;
    const aIs0 = BigInt(currencyA) < BigInt(b);
    const key = { currency0: aIs0 ? currencyA : b, currency1: aIs0 ? b : currencyA, fee, tickSpacing: spacing, hooks };
    const price = aIs0 ? sqrtPriceX96(amountB, amountA) : sqrtPriceX96(amountA, amountB);
    const receipt = await chain.write(0, manager, ABI.v4Manager, "initialize", [key, price]);
    const created = receipt.logs.find((log) => log.topics[0] === TOPIC.v4Initialize);
    const tick = Number(BigInt.asIntN(24, BigInt("0x" + created.data.slice(2 + 4 * 64, 2 + 5 * 64))));
    const middle = Math.round(tick / spacing) * spacing;
    for (const t of [key.currency0, key.currency1]) if (t !== NO_HOOK) await chain.write(0, t, ABI.token, "mint", [v4Helper, units(1e12)]);
    await chain.write(0, v4Helper, c.v4Helper.abi, "add", [key, middle - width, middle + width, liquidity]);
    return { id: v4PoolId({ ...key, spacing }), key, middle };
  };

  /** Adds a position to a V4 pool, `below` and `above` ticks away from where it was created. */
  const v4Position = async ({ key, middle }, below, above, liquidity) =>
    chain.write(0, v4Helper, c.v4Helper.abi, "add", [key, middle - below, middle + above, liquidity]);

  /** Swaps on a V4 pool, paying from the helper's balance. `tokenIn` is the wrapped token for the native coin. */
  const v4Swap = async ({ key }, tokenIn, amountIn) => {
    const zeroForOne = key.currency0 === tokenIn || (key.currency0 === NO_HOOK && key.currency1 !== tokenIn);
    const currency = zeroForOne ? key.currency0 : key.currency1;
    if (currency !== NO_HOOK) await chain.write(0, currency, ABI.token, "mint", [v4Helper, amountIn]);
    await chain.write(0, v4Helper, c.v4Helper.abi, "swap", [key, zeroForOne, amountIn]);
  };

  /** A hook that only watches swaps, at an address that says so (its last byte is 0x80: called before each swap). */
  const watchingHook = async (address = "0x00000000000000000000000000000000dead0080") => {
    await chain.rpc("anvil_setCode", [address, c.watchingHook.code]);
    return address;
  };

  // ---- Algebra: today's contracts and the first version's, each with its own factory ----
  let algebra; // deployed the first time a test asks for an Algebra pool
  const algebraSetup = async () => {
    if (algebra) return algebra;
    // Today's factory and pool deployer name each other: the deployer's address is known before it exists.
    const nonce = await chain.client.getTransactionCount({ address: trader });
    const deployerToBe = getContractAddress({ from: trader, nonce: BigInt(nonce + 1) });
    const factory = await chain.deploy(c.algebraFactory, [deployerToBe]);
    const deployer = await chain.deploy(c.algebraDeployer, [factory]);
    if (deployer !== deployerToBe.toLowerCase()) throw new Error("Algebra's pool deployer is not where the factory expects it");
    const oldDeployer = await chain.deploy(c.algebraOldDeployer);
    const oldFactory = await chain.deploy(c.algebraOldFactory, [oldDeployer, trader]);
    await chain.write(0, oldDeployer, c.algebraOldDeployer.abi, "setFactory", [oldFactory]);
    const helper = await chain.deploy(c.algebraHelper);
    return (algebra = { factory, oldFactory, helper });
  };

  /**
   * An Algebra pool priced at amountB of `b` per amountA of `a`, with liquidity around that
   * price. With `old`, a pool of Algebra's first version.
   */
  const algebraPool = async (a, b, amountA, amountB, { old = false, liquidity = units(50_000), width = 6000 } = {}) => {
    const { factory, oldFactory, helper } = await algebraSetup();
    const [at, abi] = old ? [oldFactory, ABI.algebraOldFactory] : [factory, ABI.algebraFactory];
    await chain.write(0, at, abi, "createPool", old ? [a, b] : [a, b, "0x"], 25_000_000n); // the first version's pool is a large contract
    const pool = (await chain.read(at, abi, "poolByPair", [a, b])).toLowerCase();
    if (old) {
      // The first version's factory works out where the pool will be from a hash of the pool's
      // code, and the published build of the pool is not the one that hash was taken from. So the
      // contract that keeps the pool's fee was told a wrong address for its pool: put in its place
      // the same contract, told the right one. The pool itself is the published one, untouched.
      const keeper = await chain.read(pool, ABI.algebraOldPool, "dataStorageOperator");
      const right = await chain.deploy(c.algebraOldFeeKeeper, [pool]);
      await chain.rpc("anvil_setCode", [keeper, await chain.client.getCode({ address: right })]);
    }
    const aIs0 = BigInt(a) < BigInt(b);
    const price = aIs0 ? sqrtPriceX96(amountB, amountA) : sqrtPriceX96(amountA, amountB);
    await chain.write(0, pool, ABI.algebraPool, "initialize", [price]);
    const [, tick] = await chain.read(pool, old ? ABI.algebraOldPool : ABI.algebraPool, "globalState");
    const spacing = await chain.read(pool, ABI.algebraPool, "tickSpacing");
    const middle = Math.round(tick / spacing) * spacing;
    for (const t of [a, b]) await chain.write(0, t, ABI.token, "mint", [helper, units(1e12)]);
    await chain.write(0, helper, c.algebraHelper.abi, "mint", [pool, middle - width, middle + width, liquidity]);
    return pool;
  };

  /** Adds a position to an Algebra pool, `below` and `above` ticks away from where the price is. */
  const algebraPosition = async (pool, below, above, liquidity) => {
    const state = await chain.rpc("eth_call", [{ to: pool, data: "0xe76c01e4" }, "latest"]); // globalState(): the tick comes second
    const tick = Number(BigInt.asIntN(24, BigInt("0x" + state.slice(66, 130))));
    const spacing = await chain.read(pool, ABI.algebraPool, "tickSpacing");
    const middle = Math.round(tick / spacing) * spacing;
    await chain.write(0, algebra.helper, c.algebraHelper.abi, "mint", [pool, middle - below, middle + above, liquidity]);
  };

  /** Swaps on an Algebra pool, paying from the helper's balance. */
  const algebraSwap = async (pool, tokenIn, amountIn) => {
    const token0 = (await chain.read(pool, ABI.algebraPool, "token0")).toLowerCase();
    await chain.write(0, tokenIn, ABI.token, "mint", [algebra.helper, amountIn]);
    await chain.write(0, algebra.helper, c.algebraHelper.abi, "swap", [pool, token0 === tokenIn, amountIn]);
  };

  // ---- PancakeSwap Infinity: its Vault, the manager of its concentrated-liquidity pools, and a helper ----
  let infinity;
  const infinitySetup = async () => {
    if (infinity) return infinity;
    const vault = await chain.deploy(c.infinityVault);
    const manager = await chain.deploy(c.infinityManager, [vault]);
    await chain.write(0, vault, c.infinityVault.abi, "registerApp", [manager]);
    const helper = await chain.deploy(c.infinityHelper, [vault, manager]);
    await chain.rpc("anvil_setBalance", [helper, "0x" + (10n ** 30n).toString(16)]);
    return (infinity = { vault, manager, helper });
  };

  /**
   * An Infinity pool priced at amountB of `b` per amountA of `a`, with liquidity around that price.
   * With `native`, `a` is the wrapped token and the pool holds the coin itself. `hooks` is a hook
   * contract and `hookBits` the functions of it that are called. Returns { id, key }.
   */
  const infinityPool = async (a, b, amountA, amountB, { fee = 2500, spacing = 50, liquidity = units(50_000), width = 6000, hooks = NO_HOOK, hookBits = 0, native = false } = {}) => {
    const { manager, helper } = await infinitySetup();
    const currencyA = native ? NO_HOOK : a;
    const aIs0 = BigInt(currencyA) < BigInt(b);
    const parameters = numberToHex((BigInt(spacing) << 16n) | BigInt(hookBits), { size: 32 });
    const key = { currency0: aIs0 ? currencyA : b, currency1: aIs0 ? b : currencyA, hooks, poolManager: manager, fee, parameters };
    const price = aIs0 ? sqrtPriceX96(amountB, amountA) : sqrtPriceX96(amountA, amountB);
    const receipt = await chain.write(0, manager, c.infinityManager.abi, "initialize", [key, price]);
    const created = receipt.logs.find((log) => log.topics[0] === TOPIC.infinityInitialize);
    const tick = Number(BigInt.asIntN(24, BigInt("0x" + created.data.slice(2 + 4 * 64, 2 + 5 * 64))));
    const middle = Math.round(tick / spacing) * spacing;
    for (const t of [key.currency0, key.currency1]) if (t !== NO_HOOK) await chain.write(0, t, ABI.token, "mint", [helper, units(1e12)]);
    await chain.write(0, helper, c.infinityHelper.abi, "add", [key, middle - width, middle + width, liquidity]);
    return { id: infinityPoolId(key, manager), key, middle };
  };

  /** Adds a position to an Infinity pool, `below` and `above` ticks away from where it was created. */
  const infinityPosition = async ({ key, middle }, below, above, liquidity) =>
    chain.write(0, infinity.helper, c.infinityHelper.abi, "add", [key, middle - below, middle + above, liquidity]);

  /** Swaps on an Infinity pool, paying from the helper's balance. `tokenIn` is the wrapped token for the native coin. */
  const infinitySwap = async ({ key }, tokenIn, amountIn) => {
    const zeroForOne = key.currency0 === tokenIn || (key.currency0 === NO_HOOK && key.currency1 !== tokenIn);
    const currency = zeroForOne ? key.currency0 : key.currency1;
    if (currency !== NO_HOOK) await chain.write(0, currency, ABI.token, "mint", [infinity.helper, amountIn]);
    await chain.write(0, infinity.helper, c.infinityHelper.abi, "swap", [key, zeroForOne, amountIn]);
  };

  /** An Infinity hook that only watches swaps (it asks to be called before each one: bit 6). */
  const infinityHook = async () => ({ hooks: await chain.deploy(c.infinityHook), hookBits: 1 << 6 });

  /** Deploys the executor: wallet 1 owns it, wallet 2 operates it. */
  const executor = () => chain.deploy(c.executor, [chain.addresses[1], chain.addresses[2]]);

  return {
    multicall, v2Factories, v3Factory, helper, token, v2Pair, v2Swap, v3Pool, v3Position, v3Swap, v4, wrapped, v4Pool, v4Position, v4Swap, watchingHook, executor, contracts: c,
    algebraSetup, algebraPool, algebraPosition, algebraSwap, infinitySetup, infinityPool, infinityPosition, infinitySwap, infinityHook,
  };
}

/** All pool events of the chain so far, grouped by block, oldest first. */
export async function logsByBlock(chain, topics, fromBlock = 0) {
  const logs = await chain.rpc("eth_getLogs", [{ fromBlock: "0x" + fromBlock.toString(16), toBlock: "latest", topics: [topics] }]);
  const blocks = new Map();
  for (const log of logs) {
    const number = Number(log.blockNumber);
    if (!blocks.has(number)) blocks.set(number, []);
    blocks.get(number).push(log);
  }
  return [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, l]) => l);
}
