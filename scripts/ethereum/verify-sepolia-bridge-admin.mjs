#!/usr/bin/env node
import { createPublicClient, getAddress, http } from "viem";
import { sepolia } from "viem/chains";
import { getSafeSingletonDeployment } from "@safe-global/safe-deployments";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const envFile = process.env.MINERVA_BRIDGE_ENV_FILE ?? resolve(rootDir, ".env.testnet.local");
const network = "11155111";
const safeVersion = process.env.SAFE_VERSION ?? "1.4.1";

function fail(message) {
  throw new Error(message);
}

function loadEnvFile(path) {
  if (!existsSync(path)) fail(`missing env file: ${path}`);
  for (const rawLine of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;
    const [, name, rawValue] = match;
    if (process.env[name] === undefined) process.env[name] = rawValue.trim().replace(/^['"]|['"]$/g, "");
  }
}

function parseOwners() {
  if (process.env.SEPOLIA_SAFE_OWNER_ADDRESSES) {
    return process.env.SEPOLIA_SAFE_OWNER_ADDRESSES.split(",").map((owner) => getAddress(owner.trim()));
  }
  return [
    process.env.SEPOLIA_SAFE_OWNER_1_ADDRESS,
    process.env.SEPOLIA_SAFE_OWNER_2_ADDRESS,
    process.env.SEPOLIA_SAFE_OWNER_3_ADDRESS,
  ].filter(Boolean).map((owner) => getAddress(owner));
}

function maskAddress(address) {
  return `${address.slice(0, 8)}...${address.slice(-6)}`;
}

async function main() {
  loadEnvFile(envFile);
  const rpcUrl = process.env.ETHEREUM_RPC_URL || process.env.SEPOLIA_RPC_URL;
  if (!rpcUrl) fail("ETHEREUM_RPC_URL or SEPOLIA_RPC_URL is required");
  const adapter = getAddress(process.env.SEPOLIA_DEPOSIT_ADAPTER || "");
  const safe = getAddress(process.env.SEPOLIA_BRIDGE_ADMIN_ADDRESS || process.env.SEPOLIA_SAFE_ADDRESS || "");
  const deployer = getAddress(process.env.ETHEREUM_DEPLOYER_ADDRESS || "");
  const owners = parseOwners();
  const threshold = Number(process.env.SEPOLIA_SAFE_THRESHOLD || 0);
  if (owners.length < 3) fail("expected at least three Safe owners in env");
  if (threshold < 2) fail("expected Safe threshold >= 2");
  if (safe.toLowerCase() === deployer.toLowerCase()) fail("bridge admin is still the deployer EOA");

  const safeDeployment = getSafeSingletonDeployment({ network, version: safeVersion });
  if (!safeDeployment?.abi) fail("Safe ABI missing");
  const publicClient = createPublicClient({ chain: sepolia, transport: http(rpcUrl) });
  const chainId = await publicClient.getChainId();
  if (chainId !== 11155111) fail(`RPC is not Sepolia: ${chainId}`);

  const [adapterCode, safeCode, adapterOwner, actualThreshold, actualOwners] = await Promise.all([
    publicClient.getCode({ address: adapter }),
    publicClient.getCode({ address: safe }),
    publicClient.readContract({
      address: adapter,
      abi: [{ type: "function", name: "owner", inputs: [], outputs: [{ type: "address" }], stateMutability: "view" }],
      functionName: "owner",
    }),
    publicClient.readContract({
      address: safe,
      abi: safeDeployment.abi,
      functionName: "getThreshold",
    }),
    publicClient.readContract({
      address: safe,
      abi: safeDeployment.abi,
      functionName: "getOwners",
    }),
  ]);

  if (!adapterCode || adapterCode === "0x") fail("Sepolia adapter has no code");
  if (!safeCode || safeCode === "0x") fail("Sepolia Safe has no code");
  if (getAddress(adapterOwner).toLowerCase() !== safe.toLowerCase()) {
    fail(`Sepolia adapter owner mismatch: ${adapterOwner} != ${safe}`);
  }
  if (Number(actualThreshold) !== threshold) fail(`Safe threshold mismatch: ${actualThreshold} != ${threshold}`);

  const expectedOwners = owners.map((owner) => owner.toLowerCase()).sort();
  const safeOwners = actualOwners.map((owner) => getAddress(owner).toLowerCase()).sort();
  if (JSON.stringify(expectedOwners) !== JSON.stringify(safeOwners)) fail("Safe owner set mismatch");

  console.log(`[minerva-sepolia-admin] ok adapter owner ${maskAddress(safe)} threshold ${threshold}/${owners.length}`);
}

main().catch((error) => {
  console.error(`[minerva-sepolia-admin] ${error.message}`);
  process.exit(1);
});
