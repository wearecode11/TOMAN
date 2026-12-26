import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const outputDir = path.join(path.dirname(here), "public", "artifacts");
const contracts = [
  "TomanToken", "TomanEmergencyCouncil", "ReserveRegistry", "ReserveAttestationController", "IssuanceController", "RedemptionController",
  "TomanTimelock", "IdentityRegistry", "HolderAssembly", "CoalitionManager", "DualChamberGovernor",
  "OracleRegistry", "TomanPriceOracle", "TomanMarketRegistry", "TomanGovernedLiquidityVault", "TradeFactory",
  "TomanMarginEngine"
];

await mkdir(outputDir, { recursive: true });

for (const name of contracts) {
  const source = path.join(repoRoot, "out", name + ".sol", name + ".json");
  let artifact;
  try {
    artifact = JSON.parse(await readFile(source, "utf8"));
  } catch (error) {
    throw new Error("Missing Foundry artifact for " + name + ". Run forge build first. " + String(error));
  }

  const bytecode = artifact.bytecode?.object;
  if (!Array.isArray(artifact.abi) || typeof bytecode !== "string" || bytecode.length < 4 || bytecode === "0x") {
    throw new Error("Artifact ABI or deployment bytecode is missing for " + name);
  }

  await writeFile(
    path.join(outputDir, name + ".json"),
    JSON.stringify({ contractName: name, abi: artifact.abi, bytecode }, null, 2) + "\n",
    "utf8"
  );
}

console.log("Prepared " + contracts.length + " deployment artifacts in deployment-ui/public/artifacts.");