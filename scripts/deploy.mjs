// Deploys the ArbExecutor contract.
//
//   PRIVATE_KEY=0x... npm run arb:deploy base
//
// PRIVATE_KEY pays for the deployment. OWNER (default: the deployer) receives
// every profit and is the only one who can rescue tokens or change the
// operator. OPERATOR (default: the deployer) is the key the bot signs with;
// it can only run trades. Keeping the two apart means the bot's hot key never
// holds funds beyond gas.
import { createPublicClient, createWalletClient, encodeDeployData, getAddress, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { CHAINS } from "../arb/chains.mjs";
import { endpoints } from "../arb/node.mjs";
import { artifact } from "../arb/executor.mjs";

/** Deploys the contract and returns its address, after checking it is really there. */
export async function deploy({ rpcUrl, privateKey, owner, operator, chainId }) {
  const account = privateKeyToAccount(privateKey);
  const transport = http(rpcUrl);
  const client = createPublicClient({ transport });
  const actual = await client.getChainId();
  if (chainId && actual !== chainId) throw new Error(`the node is on chain ${actual}, expected ${chainId}`);
  const chain = { id: actual, name: "chain", nativeCurrency: { name: "coin", symbol: "coin", decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } };
  const wallet = createWalletClient({ account, chain, transport });

  owner = getAddress(owner ?? account.address);
  operator = getAddress(operator ?? account.address);
  const hash = await wallet.sendTransaction({
    data: encodeDeployData({ abi: artifact.abi, bytecode: artifact.bytecode, args: [owner, operator] }),
  });
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success" || !receipt.contractAddress) throw new Error(`deployment failed: ${hash}`);

  const address = receipt.contractAddress;
  const read = (functionName) => client.readContract({ address, abi: artifact.abi, functionName });
  if ((await read("owner")) !== owner || (await read("operator")) !== operator) throw new Error("the deployed contract does not report the expected owner and operator");
  return { address, owner, operator, hash, gasUsed: receipt.gasUsed };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const name = process.argv[2];
  const chain = CHAINS[name];
  const { PRIVATE_KEY, OWNER, OPERATOR, RPC_HTTP } = process.env;
  if (!chain || !PRIVATE_KEY) {
    console.error(`Usage: PRIVATE_KEY=0x... [OWNER=0x...] [OPERATOR=0x...] node scripts/deploy.mjs <chain>\nChains: ${Object.keys(CHAINS).join(", ")}`);
    process.exit(1);
  }
  const result = await deploy({ rpcUrl: endpoints(RPC_HTTP ?? chain.http)[0], privateKey: PRIVATE_KEY, owner: OWNER, operator: OPERATOR, chainId: chain.id });
  console.log(`ArbExecutor deployed on ${name} at ${result.address}`);
  console.log(`  owner (receives profits): ${result.owner}`);
  console.log(`  operator (bot key):       ${result.operator}`);
  console.log(`  transaction ${result.hash}, ${result.gasUsed} gas`);
  console.log(`\nAdd to .env:\n  EXECUTOR=${result.address}`);
}
