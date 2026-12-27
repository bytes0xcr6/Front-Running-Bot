// Compiles the contracts with forge and writes the pieces the bot needs to
// arb/ArbExecutor.json. Run with: npm run build:contract
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Path of a Foundry tool installed from npm (forge or anvil). */
export function foundryTool(tool) {
  const require = createRequire(import.meta.url);
  const arch = process.arch === "x64" ? "amd64" : process.arch;
  const packageJson = require.resolve(`@foundry-rs/${tool}-${process.platform}-${arch}/package.json`);
  return join(dirname(packageJson), "bin", process.platform === "win32" ? `${tool}.exe` : tool);
}

export function build() {
  execFileSync(foundryTool("forge"), ["build", "--root", root, "--quiet"], { stdio: "inherit" });
  const artifact = JSON.parse(readFileSync(join(root, "out/ArbExecutor.sol/ArbExecutor.json"), "utf8"));
  const [ownerSlots] = Object.values(artifact.deployedBytecode.immutableReferences);
  return {
    abi: artifact.abi,
    bytecode: artifact.bytecode.object,
    deployedBytecode: artifact.deployedBytecode.object,
    // Where the owner's address sits inside the deployed code (byte offsets).
    ownerOffsets: ownerSlots.map((slot) => slot.start),
  };
}

/** Compiles PancakeSwap Infinity's own contracts, which the tests deploy (profile "infinity" in foundry.toml). */
export function buildInfinity() {
  execFileSync(foundryTool("forge"), ["build", "--root", root, "--quiet"], { stdio: "inherit", env: { ...process.env, FOUNDRY_PROFILE: "infinity" } });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(join(root, "arb/ArbExecutor.json"), JSON.stringify(build(), null, 2) + "\n");
  console.log("Wrote arb/ArbExecutor.json");
}
