#!/usr/bin/env node
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  getAddress,
  http,
  parseEventLogs,
  zeroAddress,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import {
  getCompatibilityFallbackHandlerDeployment,
  getProxyFactoryDeployment,
  getSafeSingletonDeployment,
} from "@safe-global/safe-deployments";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const envFile = process.env.MINERVA_BRIDGE_ENV_FILE ?? resolve(rootDir, ".env.testnet.local");
const deploymentsFile = process.env.MINERVA_BRIDGE_DEPLOYMENTS_FILE ?? resolve(rootDir, "deployments/sepolia.json");
const safeVersion = process.env.SAFE_VERSION ?? "1.4.1";
const network = "11155111";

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
    if (process.env[name] !== undefined) continue;
    let value = rawValue.trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[name] = value;
  }
}

function setEnvValue(file, name, value) {
  let body = existsSync(file) ? readFileSync(file, "utf8") : "";
  const line = `${name}=${value}`;
  if (body.match(new RegExp(`^${name}=`, "m"))) body = body.replace(new RegExp(`^${name}=.*`, "m"), line);
  else body += `${body.endsWith("\n") || body.length === 0 ? "" : "\n"}${line}\n`;
  writeFileSync(file, body);
  process.env[name] = value;
}

function maskAddress(address) {
  return `${address.slice(0, 8)}...${address.slice(-6)}`;
}

function deploymentAddress(deployment, label) {
  const value = deployment?.networkAddresses?.[network] ?? deployment?.defaultAddress;
  if (!value || Array.isArray(value)) fail(`Safe ${label} deployment missing for Sepolia`);
  return getAddress(value);
}

function deploymentAbi(deployment, label) {
  if (!deployment?.abi) fail(`Safe ${label} ABI missing`);
  return deployment.abi;
}

async function requireCode(publicClient, address, label) {
  const code = await publicClient.getCode({ address });
  if (!code || code === "0x") fail(`${label} has no code at ${address}`);
}

function generateOwnerIfMissing(privateKeyName, addressName) {
  if (process.env[privateKeyName] && process.env[addressName]) return getAddress(process.env[addressName]);
  const privateKey = generatePrivateKey();
  const account = privateKeyToAccount(privateKey);
  setEnvValue(envFile, privateKeyName, privateKey);
  setEnvValue(envFile, addressName, account.address);
  return account.address;
}

function parseOwnerAddresses(defaultOwner) {
  if (process.env.SEPOLIA_SAFE_OWNER_ADDRESSES) {
    return process.env.SEPOLIA_SAFE_OWNER_ADDRESSES
      .split(",")
      .map((owner) => getAddress(owner.trim()))
      .filter(Boolean);
  }

  const owner1 = getAddress(process.env.SEPOLIA_SAFE_OWNER_1_ADDRESS || defaultOwner);
  setEnvValue(envFile, "SEPOLIA_SAFE_OWNER_1_ADDRESS", owner1);
  const owner2 = generateOwnerIfMissing("SEPOLIA_SAFE_OWNER_2_PRIVATE_KEY", "SEPOLIA_SAFE_OWNER_2_ADDRESS");
  const owner3 = generateOwnerIfMissing("SEPOLIA_SAFE_OWNER_3_PRIVATE_KEY", "SEPOLIA_SAFE_OWNER_3_ADDRESS");
  return [owner1, owner2, owner3];
}

function validateOwners(owners, threshold) {
  const seen = new Set(owners.map((owner) => owner.toLowerCase()));
  if (seen.size !== owners.length) fail("Safe owners must be unique");
  if (owners.length < 3) fail("use at least three Safe owners for bridge admin");
  if (threshold < 2) fail("Safe threshold must be at least 2");
  if (threshold > owners.length) fail("Safe threshold cannot exceed owner count");
}

function updateDeployments(safeAddress, owners, threshold, contracts) {
  if (!existsSync(deploymentsFile)) return;
  const data = JSON.parse(readFileSync(deploymentsFile, "utf8"));
  data.admin ??= {};
  data.admin.sepoliaSafe = {
    address: safeAddress,
    threshold,
    owners,
    safeVersion,
    singleton: contracts.singleton,
    proxyFactory: contracts.factory,
    fallbackHandler: contracts.handler,
  };
  writeFileSync(deploymentsFile, `${JSON.stringify(data, null, 2)}\n`);
}

async function verifySafe(publicClient, safeAddress, safeAbi, owners, threshold) {
  const [currentThreshold, currentOwners] = await Promise.all([
    publicClient.readContract({
      address: safeAddress,
      abi: safeAbi,
      functionName: "getThreshold",
    }),
    publicClient.readContract({
      address: safeAddress,
      abi: safeAbi,
      functionName: "getOwners",
    }),
  ]);
  if (Number(currentThreshold) !== threshold) fail(`Safe threshold mismatch: ${currentThreshold} != ${threshold}`);
  const expected = owners.map((owner) => owner.toLowerCase()).sort();
  const actual = currentOwners.map((owner) => getAddress(owner).toLowerCase()).sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) fail("Safe owners mismatch after deployment");
}

async function main() {
  loadEnvFile(envFile);
  const rpcUrl = process.env.ETHEREUM_RPC_URL || process.env.SEPOLIA_RPC_URL;
  if (!rpcUrl) fail("ETHEREUM_RPC_URL or SEPOLIA_RPC_URL is required");
  const deployerKey = process.env.ETHEREUM_DEPLOYER_PRIVATE_KEY;
  if (!deployerKey) fail("ETHEREUM_DEPLOYER_PRIVATE_KEY is required");
  const deployer = privateKeyToAccount(deployerKey);
  const expectedDeployer = getAddress(process.env.ETHEREUM_DEPLOYER_ADDRESS || deployer.address);
  if (deployer.address.toLowerCase() !== expectedDeployer.toLowerCase()) {
    fail("ETHEREUM_DEPLOYER_PRIVATE_KEY does not match ETHEREUM_DEPLOYER_ADDRESS");
  }

  const publicClient = createPublicClient({ chain: sepolia, transport: http(rpcUrl) });
  const walletClient = createWalletClient({ account: deployer, chain: sepolia, transport: http(rpcUrl) });
  const chainId = await publicClient.getChainId();
  if (chainId !== 11155111) fail(`RPC is not Sepolia: ${chainId}`);

  const singletonDeployment = getSafeSingletonDeployment({ network, version: safeVersion });
  const factoryDeployment = getProxyFactoryDeployment({ network, version: safeVersion });
  const handlerDeployment = getCompatibilityFallbackHandlerDeployment({ network, version: safeVersion });
  const singleton = deploymentAddress(singletonDeployment, "singleton");
  const factory = deploymentAddress(factoryDeployment, "proxy factory");
  const handler = deploymentAddress(handlerDeployment, "fallback handler");
  const safeAbi = deploymentAbi(singletonDeployment, "singleton");
  const factoryAbi = deploymentAbi(factoryDeployment, "proxy factory");

  await Promise.all([
    requireCode(publicClient, singleton, "Safe singleton"),
    requireCode(publicClient, factory, "Safe proxy factory"),
    requireCode(publicClient, handler, "Safe fallback handler"),
  ]);

  const owners = parseOwnerAddresses(deployer.address);
  const threshold = Number(process.env.SEPOLIA_SAFE_THRESHOLD || 2);
  validateOwners(owners, threshold);
  setEnvValue(envFile, "SEPOLIA_SAFE_THRESHOLD", String(threshold));

  const existingSafe = process.env.SEPOLIA_SAFE_ADDRESS || process.env.SEPOLIA_BRIDGE_ADMIN_ADDRESS;
  if (existingSafe) {
    const safeAddress = getAddress(existingSafe);
    await requireCode(publicClient, safeAddress, "Sepolia bridge Safe");
    await verifySafe(publicClient, safeAddress, safeAbi, owners, threshold);
    setEnvValue(envFile, "SEPOLIA_SAFE_ADDRESS", safeAddress);
    setEnvValue(envFile, "SEPOLIA_BRIDGE_ADMIN_ADDRESS", safeAddress);
    updateDeployments(safeAddress, owners, threshold, { singleton, factory, handler });
    console.log(`[minerva-sepolia-safe] verified existing Safe ${maskAddress(safeAddress)} threshold ${threshold}/${owners.length}`);
    return;
  }

  const saltNonce = BigInt(process.env.SEPOLIA_SAFE_SALT_NONCE || Date.now());
  setEnvValue(envFile, "SEPOLIA_SAFE_SALT_NONCE", saltNonce.toString());

  const initializer = encodeFunctionData({
    abi: safeAbi,
    functionName: "setup",
    args: [
      owners,
      BigInt(threshold),
      zeroAddress,
      "0x",
      handler,
      zeroAddress,
      0n,
      zeroAddress,
    ],
  });

  const hash = await walletClient.writeContract({
    address: factory,
    abi: factoryAbi,
    functionName: "createProxyWithNonce",
    args: [singleton, initializer, saltNonce],
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") fail(`Safe deployment transaction failed: ${hash}`);

  const logs = parseEventLogs({
    abi: factoryAbi,
    logs: receipt.logs,
    eventName: "ProxyCreation",
  });
  const safeAddress = getAddress(logs[0]?.args?.proxy);
  if (!safeAddress) fail("could not find Safe proxy address in deployment receipt");
  await verifySafe(publicClient, safeAddress, safeAbi, owners, threshold);

  setEnvValue(envFile, "SEPOLIA_SAFE_ADDRESS", safeAddress);
  setEnvValue(envFile, "SEPOLIA_BRIDGE_ADMIN_ADDRESS", safeAddress);
  updateDeployments(safeAddress, owners, threshold, { singleton, factory, handler });

  console.log(`[minerva-sepolia-safe] deployed Safe ${maskAddress(safeAddress)} threshold ${threshold}/${owners.length}`);
  console.log(`[minerva-sepolia-safe] owners ${owners.map(maskAddress).join(", ")}`);
}

main().catch((error) => {
  console.error(`[minerva-sepolia-safe] ${error.message}`);
  process.exit(1);
});
