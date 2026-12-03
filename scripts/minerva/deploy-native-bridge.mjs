#!/usr/bin/env node
// Deploys the Minerva side of the bridge (message registry, guardian verifier, native vault) on a
// running Minerva network as ordinary contracts, created by MinervaPQTxV1 envelopes from the
// bridge admin PQ account. This is the path for a chain whose genesis carries no bridge code
// (the live testnet); the devnet uses install-native-bridge-genesis.mjs instead.
//
//   pnpm deploy:minerva-bridge              # dry run: derive accounts, check balances, print the plan
//   pnpm deploy:minerva-bridge -- --broadcast
//
// Reads the env file (.env.testnet.local by default) and the secret files named in
// MINERVA_BRIDGE_SECRETS_FILES (colon separated; default ~/.minerva/bridge-deployer.env and
// ~/.minerva/bridge-testnet-keys.env), plus the treasury seed in MINERVA_TREASURY_SEED_FILE
// (default ~/.minerva/minerva-testnet-treasury.seed). Nothing secret is printed.
//
// Steps, each skipped when already done:
//   1. treasury -> admin and relayer PQ accounts: gas MRV
//   2. admin deploys MinervaBridgeMessageRegistry, MinervaBridgeGuardianVerifier, MinervaNativeBridgeVault
//   3. admin grants VAULT_ROLE / RELAYER_ROLE / PAUSER_ROLE / CAP_MANAGER_ROLE / GUARDIAN_MANAGER_ROLE
//   4. treasury funds the vault's protocol-owned native liquidity
//   5. writes deployments/<network>.json and the MINERVA_* addresses into the env file
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const { encodeAbiParameters, encodeFunctionData, decodeFunctionResult, getAddress, keccak256, parseAbi, toHex } = await import(
  pathToFileURL(resolve(rootDir, "node_modules/viem/_esm/index.js")).href
);
const pq = await import(pathToFileURL(resolve(rootDir, "packages/minerva-pq-tx/dist/index.js")).href);

const networks = { 77137: "minerva-devnet", 77138: "minerva-testnet", 77139: "minerva-mainnet" };
const broadcast = process.argv.includes("--broadcast");
const envFile = resolve(argValue("--env-file") ?? process.env.MINERVA_BRIDGE_ENV_FILE ?? resolve(rootDir, ".env.testnet.local"));

function argValue(flag) {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function log(message) {
  process.stdout.write(`[minerva-native-bridge] ${message}\n`);
}

function fail(message) {
  process.stderr.write(`[minerva-native-bridge] ${message}\n`);
  process.exit(1);
}

function expandHome(path) {
  return path.replace(/^~(?=$|\/)/, homedir());
}

function loadEnvFile(path) {
  if (!existsSync(path)) return false;
  for (const rawLine of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;
    const [, name, rawValue] = match;
    if (process.env[name] !== undefined) continue;
    let value = rawValue.trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    process.env[name] = value;
  }
  return true;
}

function setEnvValue(file, name, value) {
  let body = existsSync(file) ? readFileSync(file, "utf8") : "";
  const line = `${name}=${value}`;
  if (body.match(new RegExp(`^${name}=`, "m"))) body = body.replace(new RegExp(`^${name}=.*`, "m"), line);
  else body += `${body.endsWith("\n") || body.length === 0 ? "" : "\n"}${line}\n`;
  writeFileSync(file, body);
}

function env(name, fallback) {
  const value = process.env[name];
  if (value === undefined || value === "") {
    if (fallback !== undefined) return fallback;
    fail(`${name} is required`);
  }
  return value;
}

function requireSeed(name) {
  const seed = env(name);
  if (!/^0x[0-9a-fA-F]{64}$/.test(seed)) fail(`${name} must be a 32-byte hex seed`);
  return seed;
}

function pqAccount(seed, salt = pq.MINERVA_ZERO_HASH) {
  const keypair = pq.generateMLDSA65KeyPair(seed);
  return { ...keypair, salt, address: getAddress(pq.deriveMinervaPQAccountAddress(keypair.publicKey, salt)) };
}

function artifact(name) {
  const file = resolve(rootDir, `contracts/out/${name}.sol/${name}.json`);
  if (!existsSync(file)) fail(`missing artifact ${file}; run forge build --root contracts`);
  const json = JSON.parse(readFileSync(file, "utf8"));
  return { abi: json.abi, bytecode: json.bytecode.object };
}

function roleId(name) {
  return name === "DEFAULT_ADMIN_ROLE" ? `0x${"0".repeat(64)}` : keccak256(toHex(name));
}

// ------------------------------------------------------------------ configuration

loadEnvFile(envFile) || fail(`missing env file ${envFile}`);
const secretFiles = (process.env.MINERVA_BRIDGE_SECRETS_FILES ?? [resolve(homedir(), ".minerva/bridge-deployer.env"), resolve(homedir(), ".minerva/bridge-testnet-keys.env")].join(":"))
  .split(":")
  .map(expandHome)
  .filter(Boolean);
for (const file of secretFiles) loadEnvFile(file);

const rpcUrl = env("MINERVA_RPC_URL");
const chainId = Number(env("MINERVA_CHAIN_ID"));
const network = networks[chainId] ?? fail(`MINERVA_CHAIN_ID ${chainId} is not a Minerva network`);
if (chainId === 77137 && !process.env.MINERVA_ALLOW_DEVNET_RUNTIME_DEPLOY) {
  fail("the devnet installs the bridge at genesis (pnpm devnet:bridge); set MINERVA_ALLOW_DEVNET_RUNTIME_DEPLOY=1 to override");
}

const treasurySeedFile = expandHome(process.env.MINERVA_TREASURY_SEED_FILE ?? resolve(homedir(), ".minerva/minerva-testnet-treasury.seed"));
if (!existsSync(treasurySeedFile)) fail(`missing treasury seed file ${treasurySeedFile}`);
const treasury = pqAccount(readFileSync(treasurySeedFile, "utf8").trim());
const expectedTreasury = process.env.MINERVA_TREASURY_ADDRESS;
if (expectedTreasury && getAddress(expectedTreasury) !== treasury.address) fail(`treasury seed derives ${treasury.address}, expected ${getAddress(expectedTreasury)}`);

const admin = pqAccount(requireSeed("MINERVA_BRIDGE_ADMIN_PQ_SEED"));
const expectedAdmin = process.env.MINERVA_BRIDGE_ADMIN_ADDRESS;
if (expectedAdmin && getAddress(expectedAdmin) !== admin.address) fail(`admin seed derives ${admin.address}, expected ${getAddress(expectedAdmin)}`);

const relayerAddress = getAddress(process.env.MINERVA_RELAYER_PQ_ADDRESS ?? (process.env.MINERVA_RELAYER_PQ_SEED ? pqAccount(requireSeed("MINERVA_RELAYER_PQ_SEED")).address : fail("MINERVA_RELAYER_PQ_ADDRESS or MINERVA_RELAYER_PQ_SEED is required")));

const guardianMode = env("GUARDIAN_MODE", "devnet_single");
if (!["devnet_single", "threshold"].includes(guardianMode)) fail("GUARDIAN_MODE must be devnet_single or threshold");
// ecdsa: MinervaBridgeGuardianVerifier (secp256k1 addresses). mldsa65: MinervaPQGuardianVerifier,
// guardians are ML-DSA-65 public keys (from MINERVA_GUARDIAN_PQ_PUBLIC_KEYS, or derived from the
// seeds in MINERVA_GUARDIAN_PQ_SEEDS when those are on this machine) identified by keccak256(key).
const guardianScheme = env("MINERVA_GUARDIAN_SCHEME", "ecdsa");
if (!["ecdsa", "mldsa65"].includes(guardianScheme)) fail("MINERVA_GUARDIAN_SCHEME must be ecdsa or mldsa65");
if (guardianScheme === "mldsa65" && guardianMode !== "threshold") fail("MINERVA_GUARDIAN_SCHEME=mldsa65 needs GUARDIAN_MODE=threshold (the PQ verifier has no single-guardian mode)");
const PQ_GUARDIAN_CONTEXT = "MINERVA_BRIDGE_GUARDIAN_V1";
const pqGuardianSeeds = (process.env.MINERVA_GUARDIAN_PQ_SEEDS ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
const pqGuardianKeys = guardianScheme === "mldsa65"
  ? (process.env.MINERVA_GUARDIAN_PQ_PUBLIC_KEYS
      ? process.env.MINERVA_GUARDIAN_PQ_PUBLIC_KEYS.split(",").map((entry) => entry.trim()).filter(Boolean)
      : pqGuardianSeeds.map((seed) => {
          if (!/^0x[0-9a-fA-F]{64}$/.test(seed)) fail("MINERVA_GUARDIAN_PQ_SEEDS entries must be 32-byte hex seeds");
          return pq.generateMLDSA65KeyPair(seed).publicKey;
        }))
  : [];
for (const key of pqGuardianKeys) {
  if (!/^0x[0-9a-fA-F]{3904}$/.test(key)) fail("ML-DSA-65 guardian public keys must be 1952 bytes of hex");
}
if (guardianScheme === "mldsa65" && pqGuardianKeys.length === 0) fail("MINERVA_GUARDIAN_PQ_PUBLIC_KEYS or MINERVA_GUARDIAN_PQ_SEEDS is required for the ML-DSA-65 guardian set");
const guardians = guardianScheme === "mldsa65"
  ? pqGuardianKeys.map((key) => keccak256(key))
  : guardianMode === "threshold"
    ? env("MINERVA_GUARDIAN_ADDRESSES").split(",").map((entry) => getAddress(entry.trim()))
    : [relayerAddress];
if (new Set(guardians).size !== guardians.length) fail("duplicate guardian in the set");
const threshold = guardianMode === "threshold" ? Number(env("MINERVA_GUARDIAN_THRESHOLD", "2")) : 1;
if (threshold < 1 || threshold > guardians.length) fail(`guardian threshold ${threshold} does not fit ${guardians.length} guardians`);
// --replace-vault: deploy a new vault even when one exists (needed once to move off a vault
// without setGuardianVerifier); the message registry is kept so outbound nonces stay monotonic.
const replaceVault = process.argv.includes("--replace-vault");

const remoteChains = env("MINERVA_BRIDGE_REMOTE_CHAINS").split(",").map((entry) => {
  const [id, asset] = entry.trim().split(":");
  if (!/^\d+$/.test(id ?? "") || !/^0x[0-9a-fA-F]{40}$/.test(asset ?? "")) fail(`MINERVA_BRIDGE_REMOTE_CHAINS entry "${entry}" must be <chainId>:<0x address>`);
  return { chainId: BigInt(id), asset: getAddress(asset) };
});

const config = {
  minBridgeAmountWei: BigInt(env("MIN_BRIDGE_AMOUNT_WEI", "1000000000000000000")),
  maxSingleTransferWei: BigInt(env("MAX_SINGLE_RELEASE_MRV_WEI", "100000000000000000000000")),
  dailyTransferCapWei: BigInt(env("DAILY_RELEASE_CAP_MRV_WEI", "500000000000000000000000")),
  bridgeFeeBps: BigInt(env("BRIDGE_FEE_BPS", "30")),
  expiryMarginSeconds: BigInt(env("BRIDGE_EXPIRY_MARGIN_SECONDS", "900")),
  initialNativeLiquidityWei: BigInt(env("MINERVA_BRIDGE_INITIAL_NATIVE_LIQUIDITY_WEI", "0")),
  adminGasWei: BigInt(env("MINERVA_BRIDGE_ADMIN_GAS_BALANCE_WEI", "100000000000000000000")),
  relayerGasWei: BigInt(env("MINERVA_BRIDGE_GUARDIAN_GAS_BALANCE_WEI", "100000000000000000000")),
};

// ------------------------------------------------------------------ chain access

async function rpc(method, params = []) {
  return pq.jsonRpc(rpcUrl, method, params);
}

async function balanceOf(address) {
  return BigInt(await rpc("eth_getBalance", [address, "latest"]));
}

async function codeAt(address) {
  return rpc("eth_getCode", [address, "latest"]);
}

async function call(to, abi, functionName, args = []) {
  const data = encodeFunctionData({ abi, functionName, args });
  const result = await rpc("eth_call", [{ to, data }, "latest"]);
  return decodeFunctionResult({ abi, functionName, data: result });
}

async function waitForReceipt(hash) {
  for (let i = 0; i < 200; i += 1) {
    const receipt = await rpc("eth_getTransactionReceipt", [hash]);
    if (receipt) return receipt;
    await new Promise((done) => setTimeout(done, 3000));
  }
  fail(`no receipt for ${hash} after 600 s`);
}

const nonces = new Map();

async function send(account, { to, data = "0x", value = 0n, gas, label }) {
  if (!broadcast) {
    log(`plan: ${label}${to ? ` -> ${to}` : " (contract creation)"}${value ? `, value ${formatMrv(value)} MRV` : ""}, gas ${gas}`);
    return { hash: undefined, receipt: undefined };
  }
  const pending = BigInt(await rpc("eth_getTransactionCount", [account.address, "pending"]));
  const local = nonces.get(account.address);
  const nonce = local !== undefined && local > pending ? local : pending;
  nonces.set(account.address, nonce + 1n);
  const gasPrice = BigInt(await rpc("eth_gasPrice"));
  const gasTipCap = gasPrice > 1_000_000_000n ? gasPrice : 1_000_000_000n;
  const gasFeeCap = gasTipCap * 2n;
  const signed = pq.signMinervaPQTxV1({
    chainId,
    nonce,
    gasTipCap,
    gasFeeCap,
    gas,
    factorySalt: account.salt,
    to,
    value,
    data,
    pqPublicKey: account.publicKey,
    pqPrivateKey: account.privateKey,
  });
  const hash = await pq.sendRawMinervaPQTxV1(signed.rawTransaction, { rpcUrl });
  log(`${label}: ${hash} (nonce ${nonce})`);
  const receipt = await waitForReceipt(hash);
  if (receipt.status !== "0x1") fail(`${label} reverted in block ${Number(receipt.blockNumber)}`);
  log(`  mined in block ${Number(receipt.blockNumber)}, gas ${Number(receipt.gasUsed)}`);
  return { hash, receipt };
}

function formatMrv(wei) {
  const whole = wei / 10n ** 18n;
  const frac = (wei % 10n ** 18n).toString().padStart(18, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

async function deploy(account, name, types, args, gas) {
  const { bytecode } = artifact(name);
  const data = `${bytecode}${encodeAbiParameters(types, args).slice(2)}`;
  const { hash, receipt } = await send(account, { data, gas, label: `deploy ${name}` });
  if (!broadcast) return { address: undefined, hash };
  if (!receipt.contractAddress) fail(`${name} creation returned no contract address`);
  return { address: getAddress(receipt.contractAddress), hash };
}

// ------------------------------------------------------------------ main

const accessAbi = parseAbi([
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function grantRole(bytes32 role, address account)",
  "function owner() view returns (address)",
]);
const vaultAbi = parseAbi([
  "function fundNativeLiquidity() payable",
  "function availableNativeLiquidity() view returns (uint256)",
  "function isRemoteChain(uint256 chainId) view returns (bool)",
  "function remoteAssets(uint256 chainId) view returns (address)",
  "function defaultRemoteChainId() view returns (uint256)",
  "function minervaChainId() view returns (uint256)",
]);
const verifierAbi = parseAbi([
  "function guardianCount() view returns (uint256)",
  "function threshold() view returns (uint256)",
  "function guardianMode() view returns (uint8)",
  "function isGuardian(address) view returns (bool)",
  "function isGuardianKey(bytes32) view returns (bool)",
  "function attestationScheme() view returns (string)",
  "function verifyAttestation(bytes32 messageHash, bytes[] attestations, address executor) view returns (bool)",
]);
const vaultVerifierAbi = parseAbi([
  "function guardianVerifier() view returns (address)",
  "function setGuardianVerifier(address newVerifier)",
  "function setPauseState(bool globalPaused, bool locksPaused, bool releasesPaused, bool refundsPaused, bool refundOnlyMode)",
]);
const wantedScheme = guardianScheme === "mldsa65" ? "ML-DSA-65" : "ECDSA-secp256k1";

async function verifierScheme(address) {
  try {
    return await call(address, verifierAbi, "attestationScheme");
  } catch {
    return "ECDSA-secp256k1"; // the first verifier has no attestationScheme()
  }
}

// Signs `hash` with every local guardian seed and asks the deployed verifier for its verdict,
// proving the node precompile, the context and the attestation encoding agree before the vault
// trusts the new set. Skipped when the seeds are not on this machine.
async function checkPQQuorumOnChain(verifier) {
  if (pqGuardianSeeds.length === 0) {
    log("guardian seeds not on this machine; skipping the on-chain quorum check");
    return;
  }
  const attestationsFor = (hash) =>
    pqGuardianSeeds
      .map((seed) => pq.generateMLDSA65KeyPair(seed))
      .map((pair) => ({ keyHash: keccak256(pair.publicKey), pair }))
      .sort((a, b) => (a.keyHash.toLowerCase() < b.keyHash.toLowerCase() ? -1 : 1))
      .map(({ keyHash, pair }) =>
        encodeAbiParameters(
          [{ type: "bytes32" }, { type: "bytes" }],
          [keyHash, pq.signMLDSA65(hash, pair.privateKey, { context: PQ_GUARDIAN_CONTEXT })],
        ),
      );
  const probe = keccak256(toHex(`minerva-bridge-guardian-probe-${Date.now()}`));
  const quorum = await call(verifier, verifierAbi, "verifyAttestation", [probe, attestationsFor(probe), admin.address]);
  if (!quorum) fail("the deployed PQ verifier rejected a locally signed quorum; check seeds, context and precompile");
  const other = keccak256(toHex("another hash"));
  const forged = await call(verifier, verifierAbi, "verifyAttestation", [other, attestationsFor(probe), admin.address]);
  if (forged) fail("the deployed PQ verifier accepted signatures over a different hash");
  log(`on-chain quorum check passed: ${pqGuardianSeeds.length} ML-DSA-65 signatures verified by the precompile, forged hash rejected`);
}

async function main() {
  const liveChainId = Number(await rpc("eth_chainId"));
  if (liveChainId !== chainId) fail(`RPC answers as chain ${liveChainId}, env says ${chainId}`);
  log(`${network} (${chainId}) via ${rpcUrl}${broadcast ? "" : " [dry run]"}`);
  log(`treasury ${treasury.address} balance ${formatMrv(await balanceOf(treasury.address))} MRV`);
  log(`admin    ${admin.address} balance ${formatMrv(await balanceOf(admin.address))} MRV`);
  log(`relayer  ${relayerAddress} balance ${formatMrv(await balanceOf(relayerAddress))} MRV`);
  log(`guardian scheme ${wantedScheme}, mode ${guardianMode}, threshold ${threshold} of ${guardians.length}: ${guardians.join(", ")}`);
  for (const remote of remoteChains) log(`remote chain ${remote.chainId} MRV ${remote.asset}${remote === remoteChains[0] ? " (default)" : ""}`);

  const required = config.adminGasWei + config.relayerGasWei + config.initialNativeLiquidityWei + 10n * 10n ** 18n;
  if ((await balanceOf(treasury.address)) < required) fail(`treasury needs at least ${formatMrv(required)} MRV for this deployment`);

  // 1. gas for the admin and relayer accounts
  for (const [label, address, target] of [["admin", admin.address, config.adminGasWei], ["relayer", relayerAddress, config.relayerGasWei]]) {
    const have = await balanceOf(address);
    if (have >= target) {
      log(`${label} already holds ${formatMrv(have)} MRV`);
      continue;
    }
    await send(treasury, { to: address, value: target - have, gas: 300_000n, label: `fund ${label} with ${formatMrv(target - have)} MRV` });
  }

  // 2. contracts, deployed by the admin account (its first transaction also deploys the account)
  const existing = {
    registry: process.env.MINERVA_MESSAGE_REGISTRY,
    verifier: process.env.MINERVA_GUARDIAN_VERIFIER,
    vault: process.env.MINERVA_NATIVE_BRIDGE_VAULT,
  };
  const reuse = async (label, address) => {
    if (!address || /^0x0{40}$/i.test(address) || /^0x0{37}30[123]$/i.test(address)) return undefined;
    if ((await codeAt(address)) === "0x") return undefined;
    const owner = await call(address, accessAbi, "owner");
    if (getAddress(owner) !== admin.address) {
      log(`${label} at ${address} is owned by ${owner}, not the admin; deploying a new one`);
      return undefined;
    }
    log(`using existing ${label} ${address}`);
    return getAddress(address);
  };

  let registry = await reuse("MinervaBridgeMessageRegistry", existing.registry);
  if (!registry) registry = (await deploy(admin, "MinervaBridgeMessageRegistry", [{ type: "address" }], [admin.address], 2_500_000n)).address;

  let verifier = await reuse(guardianScheme === "mldsa65" ? "MinervaPQGuardianVerifier" : "MinervaBridgeGuardianVerifier", existing.verifier);
  if (verifier && (await verifierScheme(verifier)) !== wantedScheme) {
    log(`verifier ${verifier} is ${await verifierScheme(verifier)}, the plan wants ${wantedScheme}; deploying a new one`);
    verifier = undefined;
  }
  if (!verifier) {
    if (guardianScheme === "mldsa65") {
      // 3 keys x 1952 bytes of storage: ~1.3M gas per guardian on top of the code.
      verifier = (await deploy(
        admin,
        "MinervaPQGuardianVerifier",
        [{ type: "address" }, { type: "bytes[]" }, { type: "uint256" }],
        [admin.address, pqGuardianKeys, BigInt(threshold)],
        3_000_000n + 1_600_000n * BigInt(pqGuardianKeys.length),
      )).address;
    } else {
      verifier = (await deploy(
        admin,
        "MinervaBridgeGuardianVerifier",
        [{ type: "address" }, { type: "address[]" }, { type: "uint256" }, { type: "uint8" }],
        [admin.address, guardians, BigInt(threshold), guardianMode === "threshold" ? 1 : 0],
        2_500_000n,
      )).address;
    }
  }
  if (broadcast && guardianScheme === "mldsa65") await checkPQQuorumOnChain(verifier);

  let vault = replaceVault ? undefined : await reuse("MinervaNativeBridgeVault", existing.vault);
  if (replaceVault && existing.vault && (await codeAt(existing.vault)) !== "0x") {
    log(`--replace-vault: the vault at ${existing.vault} is retired; its registry ${registry} is kept`);
  }
  if (vault) {
    const currentVerifier = getAddress(await call(vault, vaultVerifierAbi, "guardianVerifier"));
    if (!verifier || currentVerifier !== verifier) {
      // Point the existing vault at the new guardian set. Vaults deployed before
      // setGuardianVerifier existed revert here; those need --replace-vault. The dry run
      // simulates the call with the current verifier to find out which case this is.
      const data = encodeFunctionData({ abi: vaultVerifierAbi, functionName: "setGuardianVerifier", args: [verifier ?? currentVerifier] });
      try {
        await rpc("eth_call", [{ from: admin.address, to: vault, data }, "latest"]);
      } catch (error) {
        fail(`vault ${vault} cannot switch verifier (${error instanceof Error ? error.message : String(error)}); re-run with --replace-vault to deploy a new vault on the same registry`);
      }
      if (broadcast) await send(admin, { to: vault, data, gas: 200_000n, label: `point vault at guardian verifier ${verifier}` });
      else log(`plan: point vault ${vault} at the new guardian verifier (setGuardianVerifier)`);
    }
  }
  if (!vault) {
    if (!broadcast) {
      log("plan: deploy MinervaNativeBridgeVault (registry and verifier addresses known after their deploys)");
    } else {
      vault = (await deploy(
        admin,
        "MinervaNativeBridgeVault",
        [
          { type: "address" }, { type: "address" }, { type: "address" }, { type: "uint256" },
          { type: "uint256[]" }, { type: "address[]" },
          { type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" },
        ],
        [
          admin.address, registry, verifier, BigInt(chainId),
          remoteChains.map((remote) => remote.chainId), remoteChains.map((remote) => remote.asset),
          config.minBridgeAmountWei, config.maxSingleTransferWei, config.dailyTransferCapWei, config.bridgeFeeBps, config.expiryMarginSeconds,
        ],
        6_000_000n,
      )).address;
    }
  }

  if (!broadcast) {
    log("plan: grant VAULT_ROLE(vault) and RELAYER_ROLE(relayer) on the registry; RELAYER_ROLE(relayer), PAUSER_ROLE(admin), CAP_MANAGER_ROLE(admin) on the vault; GUARDIAN_MANAGER_ROLE(admin) on the verifier");
    if (config.initialNativeLiquidityWei > 0n) log(`plan: treasury funds ${formatMrv(config.initialNativeLiquidityWei)} MRV of native liquidity`);
    log("dry run complete; re-run with --broadcast");
    return;
  }

  // 3. roles
  const grants = [
    [registry, "VAULT_ROLE", vault],
    [registry, "RELAYER_ROLE", relayerAddress],
    [vault, "RELAYER_ROLE", relayerAddress],
    [vault, "PAUSER_ROLE", admin.address],
    [vault, "CAP_MANAGER_ROLE", admin.address],
    [verifier, "GUARDIAN_MANAGER_ROLE", admin.address],
  ];
  for (const [target, role, account] of grants) {
    if (await call(target, accessAbi, "hasRole", [roleId(role), account])) {
      log(`${role} already granted to ${account} on ${target}`);
      continue;
    }
    await send(admin, {
      to: target,
      data: encodeFunctionData({ abi: accessAbi, functionName: "grantRole", args: [roleId(role), account] }),
      gas: 300_000n,
      label: `grant ${role} to ${account}`,
    });
  }

  // 4. protocol-owned native liquidity
  const liquidity = await call(vault, vaultAbi, "availableNativeLiquidity");
  if (config.initialNativeLiquidityWei > liquidity) {
    const top = config.initialNativeLiquidityWei - liquidity;
    await send(treasury, {
      to: vault,
      data: encodeFunctionData({ abi: vaultAbi, functionName: "fundNativeLiquidity" }),
      value: top,
      gas: 300_000n,
      label: `fund native liquidity with ${formatMrv(top)} MRV`,
    });
  } else {
    log(`vault already holds ${formatMrv(liquidity)} MRV of native liquidity`);
  }

  // 5. verify and record
  const checks = {
    vaultChainId: await call(vault, vaultAbi, "minervaChainId"),
    defaultRemoteChainId: await call(vault, vaultAbi, "defaultRemoteChainId"),
    availableNativeLiquidity: await call(vault, vaultAbi, "availableNativeLiquidity"),
    guardianCount: await call(verifier, verifierAbi, "guardianCount"),
    threshold: await call(verifier, verifierAbi, "threshold"),
    guardianMode: guardianScheme === "mldsa65" ? 1 : await call(verifier, verifierAbi, "guardianMode"),
    guardianScheme: await verifierScheme(verifier),
    vaultVerifier: getAddress(await call(vault, vaultVerifierAbi, "guardianVerifier")),
  };
  if (checks.guardianScheme !== wantedScheme) fail(`verifier reports ${checks.guardianScheme}, expected ${wantedScheme}`);
  if (checks.vaultVerifier !== verifier) fail(`vault points at verifier ${checks.vaultVerifier}, expected ${verifier}`);
  for (const guardian of guardians) {
    const member = guardianScheme === "mldsa65"
      ? await call(verifier, verifierAbi, "isGuardianKey", [guardian])
      : await call(verifier, verifierAbi, "isGuardian", [guardian]);
    if (!member) fail(`guardian ${guardian} is not in the deployed set`);
  }
  for (const remote of remoteChains) {
    const asset = await call(vault, vaultAbi, "remoteAssets", [remote.chainId]);
    if (getAddress(asset) !== remote.asset) fail(`vault registered ${asset} for chain ${remote.chainId}, expected ${remote.asset}`);
  }
  if (Number(checks.vaultChainId) !== chainId) fail(`vault minervaChainId is ${checks.vaultChainId}`);
  if (Number(checks.guardianCount) !== guardians.length || Number(checks.threshold) !== threshold) fail("verifier guardian set does not match the plan");
  if (!(await call(registry, accessAbi, "hasRole", [roleId("VAULT_ROLE"), vault]))) fail("vault lacks VAULT_ROLE on the registry");

  const record = {
    network,
    chainId,
    deployedAt: new Date().toISOString(),
    deploymentMode: "runtime-pq-create",
    deployer: admin.address,
    bridgeAdmin: admin.address,
    bridgeRelayer: relayerAddress,
    guardianMode,
    guardianScheme: checks.guardianScheme,
    guardians,
    threshold,
    contracts: { messageRegistry: registry, guardianVerifier: verifier, nativeBridgeVault: vault },
    remoteChains: remoteChains.map((remote) => ({ chainId: Number(remote.chainId), mrvToken: remote.asset })),
    config: {
      minBridgeAmountWei: config.minBridgeAmountWei.toString(),
      maxSingleTransferWei: config.maxSingleTransferWei.toString(),
      dailyTransferCapWei: config.dailyTransferCapWei.toString(),
      bridgeFeeBps: Number(config.bridgeFeeBps),
      expiryMarginSeconds: Number(config.expiryMarginSeconds),
      nativeLiquidityWei: checks.availableNativeLiquidity.toString(),
    },
  };
  const deploymentsDir = resolve(rootDir, "deployments");
  mkdirSync(deploymentsDir, { recursive: true });
  const recordFile = resolve(deploymentsDir, `${network}.json`);
  writeFileSync(recordFile, `${JSON.stringify(record, null, 2)}\n`);
  if (guardianScheme === "mldsa65") {
    // The 1952-byte public keys live next to the record so anyone can re-derive the key hashes
    // and verify guardian signatures off-chain; the record itself stays small for the web bundle.
    const keysFile = resolve(deploymentsDir, `${network}-guardians.json`);
    writeFileSync(keysFile, `${JSON.stringify({ network, chainId, scheme: checks.guardianScheme, context: PQ_GUARDIAN_CONTEXT, verifier, threshold, guardians: pqGuardianKeys.map((publicKey) => ({ keyHash: keccak256(publicKey), publicKey })) }, null, 2)}\n`);
    log(`wrote ${keysFile}`);
  }

  setEnvValue(envFile, "MINERVA_BRIDGE_ADDRESS", vault);
  setEnvValue(envFile, "MINERVA_NATIVE_BRIDGE_VAULT", vault);
  setEnvValue(envFile, "MINERVA_MESSAGE_REGISTRY", registry);
  setEnvValue(envFile, "MINERVA_GUARDIAN_VERIFIER", verifier);
  setEnvValue(envFile, "MINERVA_BRIDGE_ADMIN_ADDRESS", admin.address);
  setEnvValue(envFile, "MINERVA_BRIDGE_GUARDIAN_ADDRESS", relayerAddress);

  log(`registry ${registry}`);
  log(`guardian verifier ${verifier} (${checks.guardianScheme}, mode ${Number(checks.guardianMode) === 1 ? "threshold" : "devnet_single"}, ${checks.threshold} of ${checks.guardianCount})`);
  log(`native vault ${vault} (chain ${checks.vaultChainId}, default remote ${checks.defaultRemoteChainId}, liquidity ${formatMrv(checks.availableNativeLiquidity)} MRV)`);
  log(`wrote ${recordFile} and updated ${envFile}`);
}

main().catch((error) => fail(error instanceof Error ? error.message : String(error)));
