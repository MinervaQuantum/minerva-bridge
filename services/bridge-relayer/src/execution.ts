import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import {
  NATIVE_MRV_ASSET_ID,
  ZERO_BYTES32,
  defaultRemoteChain,
  getBridgeConfigFromEnv,
  hashBridgeMessage,
  isMinervaOutbound,
  remoteChainById,
  remoteChainEnvName,
  type BridgeConfig,
  type BridgeMessage,
  type HexAddress,
  type RemoteChainConfig,
} from "@minerva-bridge/bridge-config";
import {
  MINERVA_ZERO_HASH,
  deriveMinervaPQAccountAddress,
  generateMLDSA65KeyPair,
  sendRawMinervaPQTxV1,
  signMinervaPQTxV1,
  type Hex,
} from "@minerva-bridge/minerva-pq-tx";
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  getAddress,
  http,
  parseAbi,
  parseAbiItem,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  isTerminalStatus,
  markCancelled,
  markDestinationSubmitted,
  markExecuted,
  markExpired,
  markFailed,
  applySourceReceipt,
  markSourceConfirmed,
  type BridgeMessageRecord,
  type RelayerStore,
} from "./index.js";
import { createBridgeClients, remoteClient, type BridgeClients } from "./live.js";
import {
  cancelAttestationHash,
  collectGuardianAttestations,
  executedAttestationHash,
  localGuardianSigners,
  localPQGuardianSigners,
  signerFromPrivateKey,
  type GuardianAttester,
  type GuardianSigner,
} from "./attestations.js";

const remoteVaultAbi = parseAbi([
  "function releasedByMessage(bytes32 messageHash) view returns (bool)",
  "function expiredByMessage(bytes32 messageHash) view returns (bool)",
  "function releaseToBridgeRecipient((uint256 sourceChainId,uint256 destinationChainId,address sourceAsset,address destinationAsset,address sender,address recipient,uint256 amount,uint256 fee,uint256 nonce,uint256 deadline,bytes32 sourceTxHash) message,bytes[] guardianAttestations) returns (bytes32)",
  "function markInboundExpired((uint256 sourceChainId,uint256 destinationChainId,address sourceAsset,address destinationAsset,address sender,address recipient,uint256 amount,uint256 fee,uint256 nonce,uint256 deadline,bytes32 sourceTxHash) message) returns (bytes32)",
  "event LiquidityReleased(bytes32 indexed messageHash,address indexed recipient,uint256 amount,uint256 fromLp,uint256 fromProtocol)",
]);

const minervaNativeVaultAbi = parseAbi([
  "function releasedInboundMessages(bytes32 messageHash) view returns (bool)",
  "function expiredInboundMessages(bytes32 messageHash) view returns (bool)",
  "function nativeLocks(bytes32 messageHash) view returns (address sender,address remoteRecipient,uint256 amount,uint256 fee,uint256 grossAmount,uint256 nonce,uint256 createdAt,uint256 deadline,uint8 status,uint256 destinationChainId)",
  "function releaseNativeMRV((uint256 sourceChainId,uint256 destinationChainId,address sourceAsset,address destinationAsset,address sender,address recipient,uint256 amount,uint256 fee,uint256 nonce,uint256 deadline,bytes32 sourceTxHash) message,bytes[] guardianAttestations) returns (bytes32)",
  "function markInboundExpired((uint256 sourceChainId,uint256 destinationChainId,address sourceAsset,address destinationAsset,address sender,address recipient,uint256 amount,uint256 fee,uint256 nonce,uint256 deadline,bytes32 sourceTxHash) message) returns (bytes32)",
  "function confirmOutboundExecuted(bytes32 messageHash,uint256 lpPortion,bytes[] guardianAttestations)",
  "function cancelOutbound(bytes32 messageHash,bytes[] guardianAttestations)",
  "event NativeMRVReleased(bytes32 indexed messageHash,address indexed recipient,uint256 amount,uint256 sourceChainId,bytes32 sourceTxHash,uint256 fromLp,uint256 fromProtocol)",
]);

const liquidityReleasedEvent = parseAbiItem(
  "event LiquidityReleased(bytes32 indexed messageHash,address indexed recipient,uint256 amount,uint256 fromLp,uint256 fromProtocol)",
);
const nativeMRVReleasedEvent = parseAbiItem(
  "event NativeMRVReleased(bytes32 indexed messageHash,address indexed recipient,uint256 amount,uint256 sourceChainId,bytes32 sourceTxHash,uint256 fromLp,uint256 fromProtocol)",
);

const remoteAdapterAbi = parseAbi([
  "function depositStatus(bytes32 messageHash) view returns (uint8)",
  "function confirmDepositExecuted(bytes32 messageHash,uint256 lpPortion,bytes[] guardianAttestations)",
  "function cancelDeposit(bytes32 messageHash,bytes[] guardianAttestations)",
  "function settledLpMRV() view returns (uint256)",
  "function settledProtocolMRV() view returns (uint256)",
  "function sweepSettledToVault() returns (uint256 lpAmount,uint256 protocolAmount)",
]);

// MinervaNativeBridgeVault.LockStatus and MRVBridgeDepositAdapter.DepositStatus
const LOCK_LOCKED = 1;
const LOCK_EXECUTED = 2;
const DEPOSIT_ESCROWED = 1;
const DEPOSIT_EXECUTED = 2;

/// Guardian signers for a remote chain's attestations: BRIDGE_<KEY>_GUARDIAN_PRIVATE_KEYS
/// (comma separated), for Sepolia also SEPOLIA_GUARDIAN_PRIVATE_KEYS, or, failing that,
/// the chain's relayer key when it is itself a guardian.
function remoteGuardianSigners(remote: RemoteChainConfig): GuardianSigner[] {
  const configured = [
    ...localGuardianSigners(remoteChainEnvName(remote.key, "GUARDIAN_PRIVATE_KEYS")),
    ...(remote.key === "sepolia" ? localGuardianSigners("SEPOLIA_GUARDIAN_PRIVATE_KEYS") : []),
  ];
  if (configured.length > 0) return configured;
  const privateKey = remoteRelayerPrivateKey(remote);
  return privateKey ? [signerFromPrivateKey(requireHex(privateKey, `${remote.name} relayer private key`))] : [];
}

/** @deprecated Guardian signers for the default remote chain. */
export function sepoliaGuardianSigners(config: BridgeConfig = getBridgeConfigFromEnv()): GuardianSigner[] {
  return remoteGuardianSigners(defaultRemoteChain(config));
}

/// Guardian signers for Minerva-side attestations in threshold mode. In devnet
/// single-guardian mode the verifier checks the executor, so no signatures are needed.
/// With MINERVA_GUARDIAN_SCHEME=mldsa65 the set is ML-DSA-65 keys from
/// MINERVA_GUARDIAN_PQ_SEEDS and the verifier is MinervaPQGuardianVerifier.
export function minervaGuardianSigners(config: BridgeConfig): GuardianAttester[] {
  if (config.guardianMode !== "threshold") return [];
  if (config.minervaGuardianScheme === "mldsa65") return localPQGuardianSigners("MINERVA_GUARDIAN_PQ_SEEDS");
  return localGuardianSigners("MINERVA_GUARDIAN_PRIVATE_KEYS");
}

/// Gas for a Minerva call that carries guardian attestations. Each ML-DSA-65 verification
/// costs 250k in the precompile plus ~5.3 KB of calldata per guardian.
function minervaAttestationGas(config: BridgeConfig, base: bigint): bigint {
  if (config.minervaGuardianScheme !== "mldsa65") return base;
  const guardians = BigInt(Math.max(1, minervaGuardianSigners(config).length));
  return base + guardians * 400_000n;
}

/// Checks that the configured scheme matches the verifier deployed at MINERVA_GUARDIAN_VERIFIER.
/// The pre-ML-DSA verifier has no attestationScheme(); a revert there means secp256k1.
export async function verifyMinervaGuardianScheme(client: PublicClient, config: BridgeConfig): Promise<{ onChain: string; matches: boolean }> {
  let onChain = "ECDSA-secp256k1";
  try {
    onChain = await client.readContract({
      address: config.minervaGuardianVerifier,
      abi: parseAbi(["function attestationScheme() view returns (string)"]),
      functionName: "attestationScheme",
    });
  } catch {
    onChain = "ECDSA-secp256k1";
  }
  const wanted = config.minervaGuardianScheme === "mldsa65" ? "ML-DSA-65" : "ECDSA-secp256k1";
  return { onChain, matches: onChain === wanted };
}

export interface MinervaPQRelayerKey {
  publicKey: Hex;
  privateKey: Hex;
  address: HexAddress;
  salt: Hex;
  source: "env-private-key" | "env-seed" | "service-key-file";
}

export interface RemoteRelayerReadiness {
  key: RemoteChainConfig["key"];
  chainId: number;
  deployed: boolean;
  configured: boolean;
  address?: HexAddress;
}

export interface ExecutionReadiness {
  canExecute: boolean;
  /** @deprecated Default remote chain; see `remotes`. */
  sepoliaRelayerConfigured: boolean;
  /** @deprecated Default remote chain; see `remotes`. */
  sepoliaRelayerAddress?: HexAddress;
  remotes: RemoteRelayerReadiness[];
  minervaPQRelayerConfigured: boolean;
  minervaPQRelayerAddress?: HexAddress;
  minervaGuardianMatches?: boolean;
  minervaGuardianScheme: "ecdsa" | "mldsa65";
  minervaGuardianSigners: number;
  missing: string[];
}

function optionalEnv(...names: string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name];
    if (value && value.trim()) return value.trim();
  }
  return undefined;
}

function requireHex(value: string, label: string): Hex {
  if (!/^0x[0-9a-fA-F]*$/.test(value) || value.length % 2 !== 0) {
    throw new Error(`${label} must be even-length 0x hex`);
  }
  return value.toLowerCase() as Hex;
}

function serviceKeyFileCandidates(minervaRoot = optionalEnv("MINERVA_NETWORK_ROOT") ?? "../MinervaNetwork") {
  const launchRoot = resolve(minervaRoot, "artifacts/testnet/launch");
  if (!existsSync(launchRoot)) return [];
  return readdirSync(launchRoot)
    .map((entry) => resolve(launchRoot, entry, "pq-service-keys.json"))
    .filter((file) => existsSync(file))
    .map((file) => ({ file, mtime: statSync(file).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
    .map(({ file }) => file);
}

function keyFromSeed(seed: Hex, source: MinervaPQRelayerKey["source"], salt: Hex = MINERVA_ZERO_HASH): MinervaPQRelayerKey {
  const keypair = generateMLDSA65KeyPair(seed);
  return {
    ...keypair,
    salt,
    address: getAddress(deriveMinervaPQAccountAddress(keypair.publicKey, salt)) as HexAddress,
    source,
  };
}

function verifyExpectedGuardian(key: MinervaPQRelayerKey): MinervaPQRelayerKey {
  const expected = optionalEnv("MINERVA_BRIDGE_GUARDIAN_ADDRESS", "MINERVA_RELAYER_EXPECTED_ADDRESS");
  if (expected && getAddress(expected) !== getAddress(key.address)) {
    throw new Error(`Minerva PQ relayer address does not match configured bridge guardian ${getAddress(expected)}`);
  }
  return key;
}

export function loadMinervaPQRelayerKey(): MinervaPQRelayerKey {
  const salt = requireHex(optionalEnv("MINERVA_RELAYER_PQ_SALT", "MINERVA_BRIDGE_GUARDIAN_PQ_SALT") ?? MINERVA_ZERO_HASH, "Minerva PQ salt");
  const publicKey = optionalEnv("MINERVA_RELAYER_PQ_PUBLIC_KEY", "MINERVA_BRIDGE_GUARDIAN_PQ_PUBLIC_KEY");
  const privateKey = optionalEnv("MINERVA_RELAYER_PQ_PRIVATE_KEY", "MINERVA_BRIDGE_GUARDIAN_PQ_PRIVATE_KEY");
  if (publicKey && privateKey) {
    const normalizedPublicKey = requireHex(publicKey, "Minerva PQ public key");
    const normalizedPrivateKey = requireHex(privateKey, "Minerva PQ private key");
    return verifyExpectedGuardian({
      publicKey: normalizedPublicKey,
      privateKey: normalizedPrivateKey,
      salt,
      address: getAddress(deriveMinervaPQAccountAddress(normalizedPublicKey, salt)) as HexAddress,
      source: "env-private-key",
    });
  }

  const seed = optionalEnv("MINERVA_RELAYER_PQ_SEED", "MINERVA_BRIDGE_GUARDIAN_PQ_SEED");
  if (seed) return verifyExpectedGuardian(keyFromSeed(requireHex(seed, "Minerva PQ seed"), "env-seed", salt));

  const explicitKeyFile = optionalEnv("MINERVA_PQ_SERVICE_KEYS_FILE");
  const keyFiles = explicitKeyFile ? [explicitKeyFile] : serviceKeyFileCandidates();
  const mismatches: string[] = [];
  for (const keyFile of keyFiles) {
    if (!existsSync(keyFile)) continue;
    const serviceKeys = JSON.parse(readFileSync(keyFile, "utf8")) as {
      faucetTreasury?: { seed?: string; publicKey?: string; privateKey?: string; salt?: string };
      bridgeGuardian?: { seed?: string; publicKey?: string; privateKey?: string; salt?: string };
    };
    const keyEntry = serviceKeys.bridgeGuardian ?? serviceKeys.faucetTreasury;
    const entrySalt = requireHex(keyEntry?.salt ?? salt, "Minerva PQ service key salt");
    try {
      if (keyEntry?.seed) {
        return verifyExpectedGuardian(
          keyFromSeed(requireHex(keyEntry.seed, "Minerva PQ service key seed"), "service-key-file", entrySalt),
        );
      }
      if (keyEntry?.publicKey && keyEntry.privateKey) {
        const normalizedPublicKey = requireHex(keyEntry.publicKey, "Minerva PQ service key public key");
        return verifyExpectedGuardian({
          publicKey: normalizedPublicKey,
          privateKey: requireHex(keyEntry.privateKey, "Minerva PQ service key private key"),
          salt: entrySalt,
          address: getAddress(deriveMinervaPQAccountAddress(normalizedPublicKey, entrySalt)) as HexAddress,
          source: "service-key-file",
        });
      }
    } catch (error) {
      mismatches.push(error instanceof Error ? error.message : String(error));
    }
  }

  throw new Error(mismatches[0] ?? "missing Minerva PQ relayer key material");
}

/// The private key the relayer signs remote-chain transactions with:
/// BRIDGE_<KEY>_RELAYER_PRIVATE_KEY, then BRIDGE_REMOTE_RELAYER_PRIVATE_KEY (shared across
/// remote chains), then for Sepolia the legacy SEPOLIA_RELAYER_PRIVATE_KEY, then the deployer key.
function remoteRelayerPrivateKey(remote: RemoteChainConfig): string | undefined {
  return optionalEnv(
    remoteChainEnvName(remote.key, "RELAYER_PRIVATE_KEY"),
    "BRIDGE_REMOTE_RELAYER_PRIVATE_KEY",
    ...(remote.key === "sepolia" ? ["SEPOLIA_RELAYER_PRIVATE_KEY"] : []),
    "ETHEREUM_DEPLOYER_PRIVATE_KEY",
  );
}

function remoteRelayerAccount(remote: RemoteChainConfig) {
  const privateKey = remoteRelayerPrivateKey(remote);
  if (!privateKey) {
    throw new Error(`missing ${remoteChainEnvName(remote.key, "RELAYER_PRIVATE_KEY")} (or BRIDGE_REMOTE_RELAYER_PRIVATE_KEY / ETHEREUM_DEPLOYER_PRIVATE_KEY)`);
  }
  return privateKeyToAccount(requireHex(privateKey, `${remote.name} relayer private key`));
}

function remoteWallet(remote: RemoteChainConfig) {
  const account = remoteRelayerAccount(remote);
  return { account, wallet: createWalletClient({ account, transport: http(remote.rpcUrl) }) };
}

/** The remote chain a record touches: its destination for Minerva locks, its source for deposits. */
export function remoteForRecord(record: BridgeMessageRecord, config: BridgeConfig = getBridgeConfigFromEnv()): RemoteChainConfig {
  const chainId = isMinervaOutbound(record.direction) ? record.destinationChainId : record.sourceChainId;
  const remote = remoteChainById(config, chainId);
  if (!remote) throw new Error(`message ${record.messageHash} names chain ${chainId}, which is not a configured remote chain`);
  return remote;
}

export function destinationBridgeMessage(record: BridgeMessageRecord, config: BridgeConfig = getBridgeConfigFromEnv()): BridgeMessage {
  const remote = remoteForRecord(record, config);
  const outbound = isMinervaOutbound(record.direction);
  const message: BridgeMessage = {
    sourceChainId: record.sourceChainId,
    destinationChainId: record.destinationChainId,
    sourceAsset: outbound ? NATIVE_MRV_ASSET_ID : remote.mrvToken,
    destinationAsset: outbound ? remote.mrvToken : NATIVE_MRV_ASSET_ID,
    sender: getAddress(record.sender) as HexAddress,
    recipient: getAddress(record.recipient) as HexAddress,
    amount: record.amount,
    fee: record.fee,
    nonce: record.nonce,
    deadline: record.deadline,
    sourceTxHash: (record.encodedSourceTxHash || ZERO_BYTES32) as Hex,
  };
  const computed = hashBridgeMessage(message);
  if (computed.toLowerCase() !== record.messageHash.toLowerCase()) {
    throw new Error(`stored bridge message hash mismatch: record=${record.messageHash} computed=${computed}`);
  }
  return message;
}

export function encodeMinervaReleaseData(
  record: BridgeMessageRecord,
  config: BridgeConfig = getBridgeConfigFromEnv(),
  attestations: readonly Hex[] = [],
): Hex {
  return encodeFunctionData({
    abi: minervaNativeVaultAbi,
    functionName: "releaseNativeMRV",
    args: [nativeMessageArgs(record, config), [...attestations]],
  });
}

function nativeMessageArgs(record: BridgeMessageRecord, config: BridgeConfig = getBridgeConfigFromEnv()) {
  const message = destinationBridgeMessage(record, config);
  return {
    ...message,
    sourceChainId: BigInt(message.sourceChainId),
    destinationChainId: BigInt(message.destinationChainId),
    amount: BigInt(message.amount),
    fee: BigInt(message.fee),
    nonce: BigInt(message.nonce),
    deadline: BigInt(message.deadline),
  };
}

/** Calldata for the remote-chain liquidity vault release of a Minerva lock. */
export function encodeRemoteReleaseData(
  record: BridgeMessageRecord,
  attestations: readonly Hex[] = [],
  config: BridgeConfig = getBridgeConfigFromEnv(),
): Hex {
  return encodeFunctionData({
    abi: remoteVaultAbi,
    functionName: "releaseToBridgeRecipient",
    args: [nativeMessageArgs(record, config), [...attestations]],
  });
}

/** @deprecated Use encodeRemoteReleaseData. */
export const encodeSepoliaReleaseData = encodeRemoteReleaseData;

export function executionReadiness(config: BridgeConfig = getBridgeConfigFromEnv()): ExecutionReadiness {
  const missing: string[] = [];
  const remotes: RemoteRelayerReadiness[] = [];
  let minervaPQRelayerConfigured = false;
  let minervaPQRelayerAddress: HexAddress | undefined;
  let minervaGuardianMatches: boolean | undefined;

  for (const remote of config.remoteChains) {
    try {
      const account = remoteRelayerAccount(remote);
      remotes.push({ key: remote.key, chainId: remote.chainId, deployed: remote.deployed, configured: true, address: getAddress(account.address) as HexAddress });
    } catch (error) {
      remotes.push({ key: remote.key, chainId: remote.chainId, deployed: remote.deployed, configured: false });
      if (remote.deployed) missing.push(error instanceof Error ? error.message : String(error));
    }
  }

  try {
    const key = loadMinervaPQRelayerKey();
    minervaPQRelayerConfigured = true;
    minervaPQRelayerAddress = key.address;
    const expected = optionalEnv("MINERVA_BRIDGE_GUARDIAN_ADDRESS", "MINERVA_RELAYER_EXPECTED_ADDRESS");
    minervaGuardianMatches = expected ? getAddress(expected) === getAddress(key.address) : undefined;
  } catch (error) {
    missing.push(error instanceof Error ? error.message : String(error));
  }

  const primary = remotes.find((remote) => remote.key === config.defaultRemoteChainKey) ?? remotes[0];
  const deployedRemotesReady = remotes.filter((remote) => remote.deployed).every((remote) => remote.configured);
  return {
    canExecute: deployedRemotesReady && remotes.some((remote) => remote.configured) && minervaPQRelayerConfigured && minervaGuardianMatches !== false,
    sepoliaRelayerConfigured: primary?.configured ?? false,
    sepoliaRelayerAddress: primary?.address,
    remotes,
    minervaPQRelayerConfigured,
    minervaPQRelayerAddress,
    minervaGuardianMatches,
    minervaGuardianScheme: config.minervaGuardianScheme,
    minervaGuardianSigners: minervaGuardianSigners(config).length,
    missing,
  };
}

/// Sends a native MinervaPQTxV1 call from the relayer's PQ account and waits for success.
async function sendMinervaPQCall(params: {
  client: PublicClient;
  config: BridgeConfig;
  to: HexAddress;
  data: Hex;
  gas?: bigint;
  label: string;
}): Promise<Hex> {
  const key = loadMinervaPQRelayerKey();
  const balance = await params.client.getBalance({ address: key.address });
  const gas = params.gas ?? BigInt(optionalEnv("MINERVA_RELAYER_PQ_GAS", "MINERVA_BRIDGE_RELEASE_GAS") ?? minervaAttestationGas(params.config, 1_500_000n).toString());
  const gasTipCap = BigInt(optionalEnv("MINERVA_RELAYER_PQ_GAS_TIP_CAP_WEI") ?? "1000000000");
  const gasFeeCap = BigInt(optionalEnv("MINERVA_RELAYER_PQ_GAS_FEE_CAP_WEI") ?? "2000000000");
  if (balance < gas * gasFeeCap) {
    throw new Error(`Minerva PQ relayer has insufficient gas balance (${balance.toString()} wei)`);
  }
  const nonce = await params.client.getTransactionCount({ address: key.address });
  const signed = signMinervaPQTxV1({
    chainId: params.config.minervaChainId,
    nonce,
    gasTipCap,
    gasFeeCap,
    gas,
    factorySalt: key.salt,
    to: params.to,
    value: 0n,
    data: params.data,
    pqPublicKey: key.publicKey,
    pqPrivateKey: key.privateKey,
  });
  const hash = await sendRawMinervaPQTxV1(signed.rawTransaction, { rpcUrl: params.config.minervaRpcUrl });
  const receipt = await params.client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`${params.label} reverted on Minerva: ${hash}`);
  return hash;
}

async function executeMinervaRelease(params: {
  record: BridgeMessageRecord;
  client: PublicClient;
  config: BridgeConfig;
}): Promise<Hex> {
  const attestations = await collectGuardianAttestations(params.record.messageHash as Hex, minervaGuardianSigners(params.config));
  return sendMinervaPQCall({
    client: params.client,
    config: params.config,
    to: params.config.minervaNativeBridgeVault,
    data: encodeFunctionData({
      abi: minervaNativeVaultAbi,
      functionName: "releaseNativeMRV",
      args: [nativeMessageArgs(params.record, params.config), attestations],
    }),
    label: "releaseNativeMRV",
  });
}

async function executeRemoteRelease(params: {
  record: BridgeMessageRecord;
  remote: RemoteChainConfig;
  client: PublicClient;
  config: BridgeConfig;
}): Promise<Hex> {
  const { account, wallet } = remoteWallet(params.remote);
  const attestations = await collectGuardianAttestations(params.record.messageHash as Hex, remoteGuardianSigners(params.remote));
  const request = await params.client.simulateContract({
    account,
    address: params.remote.liquidityVault,
    abi: remoteVaultAbi,
    functionName: "releaseToBridgeRecipient",
    args: [nativeMessageArgs(params.record, params.config), attestations],
  });
  const hash = await wallet.writeContract(request.request);
  const receipt = await params.client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`${params.remote.name} release reverted: ${hash}`);
  return hash;
}

async function destinationExecutionState(params: {
  record: BridgeMessageRecord;
  clients: BridgeClients;
  config: BridgeConfig;
}): Promise<{ executed: boolean; txHash?: Hex; fromLp?: bigint }> {
  const lookbackBlocks = BigInt(optionalEnv("RELAYER_EXECUTION_LOOKBACK_BLOCKS") ?? "20000");
  if (isMinervaOutbound(params.record.direction)) {
    const remote = remoteForRecord(params.record, params.config);
    const client = remoteClient(params.clients, remote.chainId);
    const executed = await client.readContract({
      address: remote.liquidityVault,
      abi: remoteVaultAbi,
      functionName: "releasedByMessage",
      args: [params.record.messageHash as Hex],
    });
    if (!executed) return { executed: false };
    try {
      const head = await client.getBlockNumber();
      const fromBlock = head > lookbackBlocks ? head - lookbackBlocks : 0n;
      const logs = await client.getLogs({
        address: remote.liquidityVault,
        event: liquidityReleasedEvent,
        args: { messageHash: params.record.messageHash as Hex },
        fromBlock,
        toBlock: head,
      });
      const last = logs.at(-1);
      return { executed: true, txHash: last?.transactionHash ?? undefined, fromLp: last?.args.fromLp };
    } catch {
      return { executed: true };
    }
  }

  const executed = await params.clients.minerva.readContract({
    address: params.config.minervaNativeBridgeVault,
    abi: minervaNativeVaultAbi,
    functionName: "releasedInboundMessages",
    args: [params.record.messageHash as Hex],
  });
  if (!executed) return { executed: false };
  try {
    const head = await params.clients.minerva.getBlockNumber();
    const fromBlock = head > lookbackBlocks ? head - lookbackBlocks : 0n;
    const logs = await params.clients.minerva.getLogs({
      address: params.config.minervaNativeBridgeVault,
      event: nativeMRVReleasedEvent,
      args: { messageHash: params.record.messageHash as Hex },
      fromBlock,
      toBlock: head,
    });
    const last = logs.at(-1);
    return { executed: true, txHash: last?.transactionHash ?? undefined, fromLp: last?.args.fromLp };
  } catch {
    return { executed: true };
  }
}

export async function reconcileDestinationExecutions(
  store: RelayerStore,
  clients: BridgeClients,
  config: BridgeConfig = getBridgeConfigFromEnv(),
): Promise<BridgeMessageRecord[]> {
  const reconciled: BridgeMessageRecord[] = [];
  for (const record of store.messages.values()) {
    if (record.status === "Executed") {
      if (record.error) {
        delete record.error;
        record.updatedAt = new Date().toISOString();
        reconciled.push(record);
      }
      continue;
    }
    if (record.status === "Reorged" || record.status === "Refunded") continue;
    if (!record.sourceFinalized && record.status !== "Failed" && record.status !== "Submitted") continue;
    try {
      const state = await destinationExecutionState({ record, clients, config });
      if (!state.executed) continue;
      if (state.txHash && !record.destinationTxHash) record.destinationTxHash = state.txHash;
      markExecuted(record);
      delete record.error;
      reconciled.push(record);
    } catch {
      // Reconciliation is a safety net. Submission/retry logic owns actionable errors.
    }
  }
  return reconciled;
}

export async function executeReadyBridgeMessages(
  store: RelayerStore,
  clients: BridgeClients = createBridgeClients(),
  config: BridgeConfig = getBridgeConfigFromEnv(),
): Promise<BridgeMessageRecord[]> {
  const executed: BridgeMessageRecord[] = [];
  for (const record of store.messages.values()) {
    if (record.status !== "ReadyToSubmit") continue;
    if (record.attempts >= config.relayerMaxRetries) {
      markFailed(record, "relayer retry limit reached");
      continue;
    }

    try {
      destinationBridgeMessage(record, config);
      const existing = await destinationExecutionState({ record, clients, config });
      if (existing.executed) {
        if (existing.txHash && !record.destinationTxHash) record.destinationTxHash = existing.txHash;
        markExecuted(record);
        delete record.error;
        executed.push(record);
        continue;
      }
      // Last look at the source chain: the lock/deposit must still sit, successful, in the block
      // we observed it in. This is what makes a fast-lane release safe against a reorg, and it
      // costs one RPC call for the full-finality path too.
      if (!(await sourceEventStillCanonical(record, clients, config))) continue;
      let txHash: Hex;
      if (isMinervaOutbound(record.direction)) {
        const remote = remoteForRecord(record, config);
        txHash = await executeRemoteRelease({ record, remote, client: remoteClient(clients, remote.chainId), config });
      } else {
        txHash = await executeMinervaRelease({ record, client: clients.minerva, config });
      }
      markDestinationSubmitted(record, txHash);
      markExecuted(record);
      executed.push(record);
    } catch (error) {
      markFailed(record, error instanceof Error ? error.message : String(error));
    }
  }
  return executed;
}

/// Re-reads the source receipt and applies it to the record (see `applySourceReceipt`).
/// A transport failure keeps the record ReadyToSubmit for the next tick rather than paying blind.
async function sourceEventStillCanonical(record: BridgeMessageRecord, clients: BridgeClients, config: BridgeConfig): Promise<boolean> {
  const client = isMinervaOutbound(record.direction) ? clients.minerva : remoteClient(clients, record.sourceChainId);
  let receipt: Awaited<ReturnType<PublicClient["getTransactionReceipt"]>> | null;
  try {
    receipt = await client.getTransactionReceipt({ hash: record.sourceTxHash as Hex });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/not (be )?found|could not be found/i.test(message)) receipt = null;
    else throw error;
  }
  return applySourceReceipt(
    record,
    receipt ? { blockHash: receipt.blockHash, blockNumber: Number(receipt.blockNumber), status: receipt.status } : null,
  );
}

/// Settles executed transfers on their source chain so escrow becomes bridge
/// inventory (confirmOutboundExecuted on Minerva, confirmDepositExecuted on the remote chain).
export async function confirmSourceExecutions(
  store: RelayerStore,
  clients: BridgeClients,
  config: BridgeConfig = getBridgeConfigFromEnv(),
): Promise<BridgeMessageRecord[]> {
  const confirmed: BridgeMessageRecord[] = [];
  for (const record of store.messages.values()) {
    if (record.status !== "Executed" || record.sourceConfirmTxHash) continue;
    try {
      const messageHash = record.messageHash as Hex;
      const remote = remoteForRecord(record, config);
      if (isMinervaOutbound(record.direction)) {
        const lock = await clients.minerva.readContract({
          address: config.minervaNativeBridgeVault,
          abi: minervaNativeVaultAbi,
          functionName: "nativeLocks",
          args: [messageHash],
        });
        const status = Number(lock[8]);
        if (status === LOCK_EXECUTED) {
          markSourceConfirmed(record);
        } else if (status === LOCK_LOCKED) {
          // The LP portion comes from the remote release log; guardians attest it for the lock's destination.
          const state = await destinationExecutionState({ record, clients, config });
          if (!state.executed) continue;
          const lpPortion = state.fromLp ?? 0n;
          const attestations = await collectGuardianAttestations(
            executedAttestationHash(messageHash, record.destinationChainId, lpPortion),
            minervaGuardianSigners(config),
          );
          const hash = await sendMinervaPQCall({
            client: clients.minerva,
            config,
            to: config.minervaNativeBridgeVault,
            data: encodeFunctionData({
              abi: minervaNativeVaultAbi,
              functionName: "confirmOutboundExecuted",
              args: [messageHash, lpPortion, attestations],
            }),
            gas: minervaAttestationGas(config, 400_000n),
            label: "confirmOutboundExecuted",
          });
          markSourceConfirmed(record, hash);
        } else {
          continue;
        }
      } else {
        const client = remoteClient(clients, remote.chainId);
        const status = Number(
          await client.readContract({
            address: remote.depositAdapter,
            abi: remoteAdapterAbi,
            functionName: "depositStatus",
            args: [messageHash],
          }),
        );
        if (status === DEPOSIT_EXECUTED) {
          markSourceConfirmed(record);
        } else if (status === DEPOSIT_ESCROWED) {
          // The LP portion comes from the Minerva release log; guardians attest it.
          const state = await destinationExecutionState({ record, clients, config });
          if (!state.executed) continue;
          const lpPortion = state.fromLp ?? 0n;
          const attestations = await collectGuardianAttestations(
            executedAttestationHash(messageHash, config.minervaChainId, lpPortion),
            remoteGuardianSigners(remote),
          );
          const { account, wallet } = remoteWallet(remote);
          const request = await client.simulateContract({
            account,
            address: remote.depositAdapter,
            abi: remoteAdapterAbi,
            functionName: "confirmDepositExecuted",
            args: [messageHash, lpPortion, attestations],
          });
          const hash = await wallet.writeContract(request.request);
          const receipt = await client.waitForTransactionReceipt({ hash });
          if (receipt.status !== "success") throw new Error(`confirmDepositExecuted reverted on ${remote.name}: ${hash}`);
          markSourceConfirmed(record, hash);
          await sweepSettledDeposits(clients, config, remote).catch(() => undefined);
        } else {
          continue;
        }
      }
      confirmed.push(record);
    } catch (error) {
      record.error = error instanceof Error ? error.message : String(error);
      record.updatedAt = new Date().toISOString();
    }
  }
  return confirmed;
}

async function destinationTimestamp(client: PublicClient): Promise<number> {
  const block = await client.getBlock({ blockTag: "latest" });
  return Number(block.timestamp);
}

/// Expiry and cancellation duties. For a message whose deadline plus margin has
/// passed on the destination chain without execution:
///   1. record the expiry on the destination (markInboundExpired), which makes
///      execution impossible there forever;
///   2. cancel the source-side lock or deposit with a guardian attestation over
///      the cancel hash, after which the sender can refund.
/// A message that turns out to have executed is marked Executed instead.
export async function processExpiredMessages(
  store: RelayerStore,
  clients: BridgeClients,
  config: BridgeConfig = getBridgeConfigFromEnv(),
): Promise<BridgeMessageRecord[]> {
  const touched: BridgeMessageRecord[] = [];
  const nowByChain = new Map<number, number>();
  const chainNow = async (chainId: number, client: PublicClient) => {
    const cached = nowByChain.get(chainId);
    if (cached !== undefined) return cached;
    const now = await destinationTimestamp(client);
    nowByChain.set(chainId, now);
    return now;
  };

  for (const record of store.messages.values()) {
    if (isTerminalStatus(record.status)) continue;
    const outbound = isMinervaOutbound(record.direction);
    const remote = remoteForRecord(record, config);
    const remoteRpc = remoteClient(clients, remote.chainId);
    const destinationClient = outbound ? remoteRpc : clients.minerva;
    const now = await chainNow(record.destinationChainId, destinationClient);
    if (now < record.deadline + config.expiryMarginSeconds) continue;
    const messageHash = record.messageHash as Hex;
    try {
      const executed = await destinationExecutionState({ record, clients, config });
      if (executed.executed) {
        if (executed.txHash && !record.destinationTxHash) record.destinationTxHash = executed.txHash;
        markExecuted(record);
        touched.push(record);
        continue;
      }
      if (record.status !== "Expired") {
        const alreadyExpired = outbound
          ? await remoteRpc.readContract({ address: remote.liquidityVault, abi: remoteVaultAbi, functionName: "expiredByMessage", args: [messageHash] })
          : await clients.minerva.readContract({ address: config.minervaNativeBridgeVault, abi: minervaNativeVaultAbi, functionName: "expiredInboundMessages", args: [messageHash] });
        if (alreadyExpired) {
          markExpired(record);
        } else if (outbound) {
          const { account, wallet } = remoteWallet(remote);
          const request = await remoteRpc.simulateContract({
            account,
            address: remote.liquidityVault,
            abi: remoteVaultAbi,
            functionName: "markInboundExpired",
            args: [nativeMessageArgs(record, config)],
          });
          const hash = await wallet.writeContract(request.request);
          const receipt = await remoteRpc.waitForTransactionReceipt({ hash });
          if (receipt.status !== "success") throw new Error(`markInboundExpired reverted on ${remote.name}: ${hash}`);
          markExpired(record, hash);
        } else {
          const hash = await sendMinervaPQCall({
            client: clients.minerva,
            config,
            to: config.minervaNativeBridgeVault,
            data: encodeFunctionData({ abi: minervaNativeVaultAbi, functionName: "markInboundExpired", args: [nativeMessageArgs(record, config)] }),
            gas: 400_000n,
            label: "markInboundExpired",
          });
          markExpired(record, hash);
        }
      }
      // Source-side cancellation with guardian evidence of the destination expiry.
      if (outbound) {
        const cancelHash = cancelAttestationHash(messageHash, record.destinationChainId);
        const attestations = await collectGuardianAttestations(cancelHash, minervaGuardianSigners(config));
        const hash = await sendMinervaPQCall({
          client: clients.minerva,
          config,
          to: config.minervaNativeBridgeVault,
          data: encodeFunctionData({ abi: minervaNativeVaultAbi, functionName: "cancelOutbound", args: [messageHash, attestations] }),
          gas: minervaAttestationGas(config, 400_000n),
          label: "cancelOutbound",
        });
        markCancelled(record, hash);
      } else {
        const cancelHash = cancelAttestationHash(messageHash, config.minervaChainId);
        const attestations = await collectGuardianAttestations(cancelHash, remoteGuardianSigners(remote));
        const { account, wallet } = remoteWallet(remote);
        const request = await remoteRpc.simulateContract({
          account,
          address: remote.depositAdapter,
          abi: remoteAdapterAbi,
          functionName: "cancelDeposit",
          args: [messageHash, attestations],
        });
        const hash = await wallet.writeContract(request.request);
        const receipt = await remoteRpc.waitForTransactionReceipt({ hash });
        if (receipt.status !== "success") throw new Error(`cancelDeposit reverted on ${remote.name}: ${hash}`);
        markCancelled(record, hash);
      }
      touched.push(record);
    } catch (error) {
      record.error = error instanceof Error ? error.message : String(error);
      record.updatedAt = new Date().toISOString();
    }
  }
  return touched;
}

/// Moves settled (executed) deposits from a remote adapter into its vault inventory in the
/// LP/protocol split recorded at settlement. Permissionless; the relayer does it after
/// each settlement so remote-side LP inventory is replenished promptly.
export async function sweepSettledDeposits(
  clients: BridgeClients,
  config: BridgeConfig = getBridgeConfigFromEnv(),
  remote: RemoteChainConfig = defaultRemoteChain(config),
): Promise<Hex | undefined> {
  const client = remoteClient(clients, remote.chainId);
  const [lp, protocol] = await Promise.all([
    client.readContract({ address: remote.depositAdapter, abi: remoteAdapterAbi, functionName: "settledLpMRV" }),
    client.readContract({ address: remote.depositAdapter, abi: remoteAdapterAbi, functionName: "settledProtocolMRV" }),
  ]);
  if (lp + protocol === 0n) return undefined;
  const { account, wallet } = remoteWallet(remote);
  const request = await client.simulateContract({
    account,
    address: remote.depositAdapter,
    abi: remoteAdapterAbi,
    functionName: "sweepSettledToVault",
  });
  const hash = await wallet.writeContract(request.request);
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`sweepSettledToVault reverted on ${remote.name}: ${hash}`);
  return hash;
}

export { createPublicClient };
