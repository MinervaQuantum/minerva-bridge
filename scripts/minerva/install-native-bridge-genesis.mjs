#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const defaultMinervaRoot = existsSync(resolve(rootDir, "../network")) ? resolve(rootDir, "../network") : resolve(rootDir, "../MinervaNetwork");
const {
  encodeAbiParameters,
  getAddress,
  keccak256,
} = await import(pathToFileURL(resolve(rootDir, "node_modules/viem/_esm/index.js")).href);

const bridgeContracts = {
  registry: "0x0000000000000000000000000000000000000301",
  guardianVerifier: "0x0000000000000000000000000000000000000302",
  nativeBridgeVault: "0x0000000000000000000000000000000000000303",
};

const roles = {
  defaultAdmin: "0x0000000000000000000000000000000000000000000000000000000000000000",
  relayer: keccak256Text("RELAYER_ROLE"),
  vault: keccak256Text("VAULT_ROLE"),
  pauser: keccak256Text("PAUSER_ROLE"),
  capManager: keccak256Text("CAP_MANAGER_ROLE"),
  guardianManager: keccak256Text("GUARDIAN_MANAGER_ROLE"),
};

const chainIds = {
  "minerva-devnet": 77137,
  "minerva-testnet": 77138,
  "minerva-mainnet": 77139,
  devnet: 77137,
  testnet: 77138,
  mainnet: 77139,
};

function parseArgs(argv) {
  const args = {
    network: process.env.MINERVA_NETWORK ?? process.env.MINERVA_NETWORK_PROFILE,
    minervaRoot: process.env.MINERVA_NETWORK_ROOT ?? defaultMinervaRoot,
    genesis: process.env.MINERVA_GENESIS_FILE,
    deploymentsDir: process.env.MINERVA_DEPLOYMENTS_DIR,
    bridgeEnvFile: process.env.MINERVA_BRIDGE_ENV_FILE ?? resolve(rootDir, ".env.testnet.local"),
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--network") args.network = argv[++i];
    else if (arg === "--minerva-root") args.minervaRoot = argv[++i];
    else if (arg === "--genesis") args.genesis = argv[++i];
    else if (arg === "--deployments-dir") args.deploymentsDir = argv[++i];
    else if (arg === "--bridge-env-file") args.bridgeEnvFile = argv[++i];
    else throw new Error(`unsupported argument: ${arg}`);
  }

  if (!args.network) {
    const chainId = Number(process.env.MINERVA_CHAIN_ID || 77137);
    args.network = Object.entries(chainIds).find(([, id]) => id === chainId)?.[0] ?? "minerva-devnet";
  }
  if (!Object.hasOwn(chainIds, args.network)) {
    throw new Error(`unsupported network "${args.network}". Use ${Object.keys(chainIds).join(", ")}.`);
  }

  args.minervaRoot = resolve(args.minervaRoot);
  args.genesis = resolve(args.genesis ?? `${args.minervaRoot}/clients/minerva-node/config/${args.network}/genesis.json`);
  args.deploymentsDir = resolve(args.deploymentsDir ?? `${args.minervaRoot}/contracts/deployments/${args.network}`);
  args.bridgeEnvFile = resolve(args.bridgeEnvFile);
  return args;
}

function loadEnvFile(path) {
  if (!existsSync(path)) return;
  const body = readFileSync(path, "utf8");
  for (const rawLine of body.split(/\r?\n/)) {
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

function keccak256Text(value) {
  return keccak256(`0x${Buffer.from(value, "utf8").toString("hex")}`);
}

function readArtifact(contractName) {
  const artifactPath = resolve(rootDir, `contracts/out/${contractName}.sol/${contractName}.json`);
  return JSON.parse(readFileSync(artifactPath, "utf8"));
}

function hexNoPrefix(hex) {
  if (typeof hex !== "string" || !/^0x[0-9a-fA-F]*$/.test(hex)) throw new Error(`invalid hex: ${hex}`);
  return hex.slice(2);
}

function normalizeBytecode(bytecode) {
  const object = typeof bytecode === "string" ? bytecode : bytecode?.object;
  if (typeof object !== "string" || !/^0x[0-9a-fA-F]*$/.test(object)) {
    throw new Error("artifact bytecode is missing or invalid");
  }
  return object.toLowerCase();
}

function word(value) {
  const parsed = typeof value === "bigint" ? value : BigInt(value);
  if (parsed < 0n) throw new Error("word value must be non-negative");
  return `0x${parsed.toString(16).padStart(64, "0")}`;
}

function quantityHex(value) {
  const parsed = typeof value === "bigint" ? value : BigInt(value);
  if (parsed < 0n) throw new Error("quantity value must be non-negative");
  return `0x${parsed.toString(16)}`;
}

function addressWord(address) {
  return `0x${getAddress(address).slice(2).toLowerCase().padStart(64, "0")}`;
}

function boolWord(value) {
  return word(value ? 1n : 0n);
}

function addressStorageValue(address) {
  return addressWord(address);
}

function storageKey(slot) {
  return word(BigInt(slot));
}

function nestedRoleSlot(role, account, baseSlot = 1n) {
  const inner = keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "uint256" }],
      [role, baseSlot],
    ),
  );
  return keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "bytes32" }],
      [getAddress(account), inner],
    ),
  );
}

function addressMappingSlot(account, baseSlot) {
  return keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "uint256" }],
      [getAddress(account), BigInt(baseSlot)],
    ),
  );
}

function arrayElementSlot(baseSlot, index = 0n) {
  const start = BigInt(keccak256(encodeAbiParameters([{ type: "uint256" }], [BigInt(baseSlot)])));
  return word(start + BigInt(index));
}

function patchImmutableReferences(bytecode, immutableReferences, replacements) {
  const bytes = hexNoPrefix(bytecode).split("");
  for (const [immutableId, refs] of Object.entries(immutableReferences ?? {})) {
    const replacement = replacements[immutableId];
    if (!replacement) throw new Error(`no replacement provided for immutable ${immutableId}`);
    const replacementHex = hexNoPrefix(replacement).padStart(64, "0");
    for (const ref of refs) {
      if (ref.length !== 32) throw new Error(`immutable ${immutableId} has unsupported length ${ref.length}`);
      const start = ref.start * 2;
      bytes.splice(start, ref.length * 2, ...replacementHex);
    }
  }
  return `0x${bytes.join("")}`;
}

function vaultImmutableReplacements(immutableReferences, config) {
  const ids = Object.keys(immutableReferences ?? {}).sort((a, b) => Number(a) - Number(b));
  if (ids.length !== 1) {
    throw new Error(`expected 1 MinervaNativeBridgeVault immutable (minervaChainId), found ${ids.length}`);
  }
  return { [ids[0]]: word(BigInt(config.minervaChainId)) };
}

function uintMappingSlot(key, baseSlot) {
  return keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [BigInt(key), BigInt(baseSlot)]));
}

/**
 * Remote chains the vault accepts, as "chainId:mrvAddress" pairs in MINERVA_BRIDGE_REMOTE_CHAINS
 * (comma separated, first = default), falling back to the single-chain SEPOLIA_* variables.
 * Robinhood Chain testnet is 46630, Robinhood Chain 4663, Sepolia 11155111.
 */
function parseRemoteChains() {
  const raw = process.env.MINERVA_BRIDGE_REMOTE_CHAINS;
  if (raw && raw.trim()) {
    const chains = raw.split(",").map((entry) => entry.trim()).filter(Boolean).map((entry) => {
      const [chainId, asset] = entry.split(":");
      if (!/^\d+$/.test(chainId ?? "") || !/^0x[0-9a-fA-F]{40}$/.test(asset ?? "")) {
        throw new Error(`MINERVA_BRIDGE_REMOTE_CHAINS entry "${entry}" must be <chainId>:<0x address>`);
      }
      return { chainId: String(Number(chainId)), asset: getAddress(asset) };
    });
    if (chains.length === 0) throw new Error("MINERVA_BRIDGE_REMOTE_CHAINS is empty");
    return chains;
  }
  return [
    {
      chainId: String(Number(process.env.SEPOLIA_CHAIN_ID || "11155111")),
      asset: getAddress(process.env.SEPOLIA_MRV_TOKEN || process.env.ETHEREUM_MRV_ADDRESS || "0x5987384F96b17B00571696141192Bdc91CcDAA84"),
    },
  ];
}

function setRole(storage, role, account) {
  storage[nestedRoleSlot(role, account)] = boolWord(true);
}

function readJsonIfExists(path, fallback = {}) {
  if (!existsSync(path)) return fallback;
  return JSON.parse(readFileSync(path, "utf8"));
}

async function defaultAdminAddress(args) {
  const explicit = process.env.MINERVA_BRIDGE_ADMIN_ADDRESS;
  if (explicit && explicit !== "0x0000000000000000000000000000000000000000") return getAddress(explicit);

  const deployments = readJsonIfExists(resolve(args.deploymentsDir, "deployments.json"));
  if (deployments.devnetPQAccount) return getAddress(deployments.devnetPQAccount);

  if (args.network === "testnet" || args.network === "minerva-testnet") {
    const keyFile = newestTestnetServiceKeyFile(args.minervaRoot);
    if (keyFile) {
      const keys = readJsonIfExists(keyFile);
      const publicKey = keys?.faucetTreasury?.publicKey ?? keys?.minerRewards?.publicKey;
      if (publicKey) {
        const pqTx = await import(pathToFileURL(resolve(args.minervaRoot, "packages/pq-native-tx/dist/index.js")).href);
        return getAddress(pqTx.deriveMinervaPQAccountAddress(publicKey));
      }
    }
  }

  throw new Error("MINERVA_BRIDGE_ADMIN_ADDRESS is required; no PQ admin account could be derived");
}

function newestTestnetServiceKeyFile(minervaRoot) {
  const launchRoot = resolve(minervaRoot, "artifacts/testnet/launch");
  if (!existsSync(launchRoot)) return undefined;
  const candidates = readdirSync(launchRoot)
    .map((entry) => resolve(launchRoot, entry, "pq-service-keys.json"))
    .filter((file) => existsSync(file))
    .map((file) => ({ file, mtime: statSync(file).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  return candidates[0]?.file;
}

function setEnvValue(file, name, value) {
  let body = existsSync(file) ? readFileSync(file, "utf8") : "";
  const line = `${name}=${value}`;
  if (body.match(new RegExp(`^${name}=`, "m"))) body = body.replace(new RegExp(`^${name}=.*`, "m"), line);
  else body += `${body.endsWith("\n") || body.length === 0 ? "" : "\n"}${line}\n`;
  writeFileSync(file, body);
}

function buildRegistryAlloc(registryCode, admin, guardian) {
  const storage = {
    [storageKey(0)]: addressStorageValue(admin),
  };
  setRole(storage, roles.defaultAdmin, admin);
  setRole(storage, roles.vault, bridgeContracts.nativeBridgeVault);
  setRole(storage, roles.relayer, guardian);
  return { balance: "0x0", code: registryCode, storage };
}

function buildGuardianAlloc(verifierCode, admin, guardian, mode) {
  const guardianMode = mode === "threshold" ? 1n : 0n;
  const storage = {
    [storageKey(0)]: addressStorageValue(admin),
    [storageKey(2)]: word(guardianMode),
    [storageKey(3)]: word(1n),
    [storageKey(5)]: word(1n),
    [arrayElementSlot(5n, 0n)]: addressStorageValue(guardian),
    [addressMappingSlot(guardian, 4n)]: boolWord(true),
  };
  setRole(storage, roles.defaultAdmin, admin);
  setRole(storage, roles.guardianManager, admin);
  return { balance: "0x0", code: verifierCode, storage };
}

/**
 * MinervaPQGuardianVerifier at genesis (MINERVA_GUARDIAN_SCHEME=mldsa65). Layout: 0 owner,
 * 1 hasRole, 2 threshold, 3 guardianKeyHashes[], 4 isGuardianKey, 5 _guardianPublicKeys
 * (bytes; 1952-byte keys use the long-bytes encoding: slot = 2*len+1, data at keccak(slot)).
 */
function buildPQGuardianAlloc(verifierCode, admin, publicKeys, threshold) {
  if (publicKeys.length === 0) throw new Error("MINERVA_GUARDIAN_PQ_PUBLIC_KEYS is empty");
  if (!(threshold >= 1n && threshold <= BigInt(publicKeys.length))) throw new Error("MINERVA_GUARDIAN_THRESHOLD must be 1..guardian count");
  const storage = {
    [storageKey(0)]: addressStorageValue(admin),
    [storageKey(2)]: word(threshold),
    [storageKey(3)]: word(BigInt(publicKeys.length)),
  };
  const seen = new Set();
  publicKeys.forEach((publicKey, index) => {
    const bytes = hexNoPrefix(publicKey).toLowerCase();
    if (bytes.length !== 1952 * 2) throw new Error(`guardian public key ${index} is not 1952 bytes`);
    const keyHash = keccak256(`0x${bytes}`);
    if (seen.has(keyHash)) throw new Error(`duplicate guardian public key ${index}`);
    seen.add(keyHash);
    storage[arrayElementSlot(3n, BigInt(index))] = keyHash;
    storage[keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [keyHash, 4n]))] = boolWord(true);
    const bytesSlot = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [keyHash, 5n]));
    storage[bytesSlot] = word(BigInt(bytes.length / 2) * 2n + 1n);
    const dataStart = BigInt(keccak256(bytesSlot));
    for (let i = 0; i * 64 < bytes.length; i++) {
      storage[word(dataStart + BigInt(i))] = `0x${bytes.slice(i * 64, i * 64 + 64).padEnd(64, "0")}`;
    }
  });
  setRole(storage, roles.defaultAdmin, admin);
  setRole(storage, roles.guardianManager, admin);
  return { balance: "0x0", code: verifierCode, storage };
}
function buildVaultAlloc(vaultCode, admin, guardian, config) {
  const storage = {
    [storageKey(0)]: addressStorageValue(admin),
    [storageKey(2)]: addressStorageValue(bridgeContracts.registry),
    [storageKey(3)]: addressStorageValue(bridgeContracts.guardianVerifier),
    [storageKey(4)]: word(config.minBridgeAmountWei),
    [storageKey(5)]: word(config.maxSingleTransferWei),
    [storageKey(6)]: word(config.dailyTransferCapWei),
    [storageKey(7)]: word(config.bridgeFeeBps),
    [storageKey(8)]: word(config.expiryMarginSeconds), // MinervaNativeBridgeVault.expiryMargin
    // Ledger: the genesis-seeded balance is protocol-owned inventory (slot 24, pinned by
    // testLedgerStorageSlotsMatchGenesisInstaller).
    [storageKey(24)]: word(config.initialNativeLiquidityWei),
    // Remote chains: remoteAssets mapping (slot 25), _remoteChainIds array (slot 26),
    // defaultRemoteChainId (slot 27); pinned by testLedgerStorageSlotsMatchGenesisInstaller.
    [storageKey(26)]: word(BigInt(config.remoteChains.length)),
    [storageKey(27)]: word(BigInt(config.remoteChains[0].chainId)),
  };
  config.remoteChains.forEach((remote, index) => {
    storage[uintMappingSlot(remote.chainId, 25)] = addressStorageValue(remote.asset);
    storage[arrayElementSlot(26n, BigInt(index))] = word(BigInt(remote.chainId));
  });
  setRole(storage, roles.defaultAdmin, admin);
  setRole(storage, roles.relayer, guardian);
  setRole(storage, roles.pauser, admin);
  setRole(storage, roles.capManager, admin);
  return {
    balance: config.initialNativeLiquidityWei === "0" ? "0x0" : config.initialNativeLiquidityWei,
    code: vaultCode,
    storage,
  };
}

function ensureGenesisBalance(genesis, address, balanceWei) {
  const minimum = BigInt(balanceWei);
  if (minimum === 0n) return;
  const key = getAddress(address).slice(2).toLowerCase();
  const existing = genesis.alloc[key] ?? {};
  const existingBalance = BigInt(existing.balance ?? "0x0");
  genesis.alloc[key] = {
    ...existing,
    balance: quantityHex(existingBalance > minimum ? existingBalance : minimum),
  };
}

function writeBridgeDeployments(args, admin, guardian, config) {
  mkdirSync(args.deploymentsDir, { recursive: true });
  const file = resolve(args.deploymentsDir, "bridge-deployments.json");
  const deployments = {
    chainId: chainIds[args.network],
    deploymentMode: "genesis-native-bridge-contracts",
    noPermanentEOAAdmin: true,
    bridgeAdmin: admin,
    bridgeGuardian: guardian,
    minervaBridgeContracts: bridgeContracts,
    config,
  };
  writeFileSync(file, `${JSON.stringify(deployments, null, 2)}\n`);

  const mainDeploymentsFile = resolve(args.deploymentsDir, "deployments.json");
  const existing = readJsonIfExists(mainDeploymentsFile);
  existing.minervaNativeBridge = {
    ...bridgeContracts,
    bridgeAdmin: admin,
    bridgeGuardian: guardian,
    deploymentMode: "genesis-native-bridge-contracts",
  };
  writeFileSync(mainDeploymentsFile, `${JSON.stringify(existing, null, 2)}\n`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  loadEnvFile(args.bridgeEnvFile);

  const admin = await defaultAdminAddress(args);
  const guardian = getAddress(process.env.MINERVA_BRIDGE_GUARDIAN_ADDRESS || admin);
  const config = {
    minervaChainId: String(chainIds[args.network]),
    remoteChains: parseRemoteChains(),
    minBridgeAmountWei: process.env.MIN_BRIDGE_AMOUNT_WEI || "1000000000000000000",
    maxSingleTransferWei: process.env.MAX_SINGLE_RELEASE_MRV_WEI || "100000000000000000000000",
    dailyTransferCapWei: process.env.DAILY_RELEASE_CAP_MRV_WEI || "500000000000000000000000",
    bridgeFeeBps: process.env.BRIDGE_FEE_BPS || "30",
    expiryMarginSeconds: process.env.BRIDGE_EXPIRY_MARGIN_SECONDS || "900",
    guardianMode: process.env.GUARDIAN_MODE || "devnet_single",
    initialNativeLiquidityWei: process.env.MINERVA_BRIDGE_INITIAL_NATIVE_LIQUIDITY_WEI || "0",
    guardianGasBalanceWei: process.env.MINERVA_BRIDGE_GUARDIAN_GAS_BALANCE_WEI || "1000000000000000000000",
  };

  const guardianScheme = (process.env.MINERVA_GUARDIAN_SCHEME || "ecdsa").toLowerCase();
  if (guardianScheme !== "ecdsa" && guardianScheme !== "mldsa65") throw new Error("MINERVA_GUARDIAN_SCHEME must be ecdsa or mldsa65");
  const pqPublicKeys = (process.env.MINERVA_GUARDIAN_PQ_PUBLIC_KEYS || "").split(",").map((k) => k.trim()).filter(Boolean);
  const pqThreshold = BigInt(process.env.MINERVA_GUARDIAN_THRESHOLD || (pqPublicKeys.length ? Math.floor(pqPublicKeys.length / 2) + 1 : 1));
  config.guardianScheme = guardianScheme;
  if (guardianScheme === "mldsa65") {
    config.guardianMode = "threshold";
    config.pqGuardianKeyHashes = pqPublicKeys.map((k) => keccak256(k));
    config.pqGuardianThreshold = String(pqThreshold);
  }
  const registryArtifact = readArtifact("MinervaBridgeMessageRegistry");
  const verifierArtifact = readArtifact(guardianScheme === "mldsa65" ? "MinervaPQGuardianVerifier" : "MinervaBridgeGuardianVerifier");
  const vaultArtifact = readArtifact("MinervaNativeBridgeVault");
  const vaultBytecode = patchImmutableReferences(
    normalizeBytecode(vaultArtifact.deployedBytecode),
    vaultArtifact.deployedBytecode.immutableReferences,
    vaultImmutableReplacements(vaultArtifact.deployedBytecode.immutableReferences, config),
  );

  const genesis = readJsonIfExists(args.genesis);
  genesis.alloc ??= {};
  genesis.alloc[bridgeContracts.registry.slice(2).toLowerCase()] = buildRegistryAlloc(
    normalizeBytecode(registryArtifact.deployedBytecode),
    admin,
    guardian,
  );
  genesis.alloc[bridgeContracts.guardianVerifier.slice(2).toLowerCase()] = guardianScheme === "mldsa65"
    ? buildPQGuardianAlloc(normalizeBytecode(verifierArtifact.deployedBytecode), admin, pqPublicKeys, pqThreshold)
    : buildGuardianAlloc(normalizeBytecode(verifierArtifact.deployedBytecode), admin, guardian, config.guardianMode);
  genesis.alloc[bridgeContracts.nativeBridgeVault.slice(2).toLowerCase()] = buildVaultAlloc(
    vaultBytecode,
    admin,
    guardian,
    config,
  );
  ensureGenesisBalance(genesis, guardian, config.guardianGasBalanceWei);

  writeFileSync(args.genesis, `${JSON.stringify(genesis, null, 2)}\n`);
  writeBridgeDeployments(args, admin, guardian, config);

  setEnvValue(args.bridgeEnvFile, "MINERVA_BRIDGE_ADDRESS", bridgeContracts.nativeBridgeVault);
  setEnvValue(args.bridgeEnvFile, "MINERVA_NATIVE_BRIDGE_VAULT", bridgeContracts.nativeBridgeVault);
  setEnvValue(args.bridgeEnvFile, "MINERVA_MESSAGE_REGISTRY", bridgeContracts.registry);
  setEnvValue(args.bridgeEnvFile, "MINERVA_GUARDIAN_VERIFIER", bridgeContracts.guardianVerifier);
  setEnvValue(args.bridgeEnvFile, "MINERVA_BRIDGE_ADMIN_ADDRESS", admin);
  setEnvValue(args.bridgeEnvFile, "MINERVA_BRIDGE_GUARDIAN_ADDRESS", guardian);

  console.log(`[minerva-native-bridge] installed ${args.network} genesis bridge contracts`);
  console.log(`[minerva-native-bridge] registry ${bridgeContracts.registry}`);
  console.log(`[minerva-native-bridge] guardian verifier ${bridgeContracts.guardianVerifier}`);
  console.log(`[minerva-native-bridge] native vault ${bridgeContracts.nativeBridgeVault}`);
  console.log(`[minerva-native-bridge] admin ${admin}`);
  console.log(`[minerva-native-bridge] guardian ${guardian}`);
  for (const remote of config.remoteChains) {
    console.log(`[minerva-native-bridge] remote chain ${remote.chainId} MRV ${remote.asset}${remote === config.remoteChains[0] ? " (default)" : ""}`);
  }
}

main().catch((error) => {
  console.error(`[minerva-native-bridge] ${error.message}`);
  process.exit(1);
});
