import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import {
  NATIVE_MRV_ASSET_ID,
  ZERO_BYTES32,
  getBridgeConfigFromEnv,
  hashBridgeMessage,
  type BridgeConfig,
  type BridgeMessage,
  type HexAddress,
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
  markSourceConfirmed,
  type BridgeMessageRecord,
  type RelayerStore,
} from "./index.js";
import type { BridgeClients } from "./live.js";
import {
  cancelAttestationHash,
  collectGuardianAttestations,
  executedAttestationHash,
  localGuardianSigners,
  signerFromPrivateKey,
  type GuardianSigner,
} from "./attestations.js";

const sepoliaVaultAbi = parseAbi([
  "function releasedByMessage(bytes32 messageHash) view returns (bool)",
  "function expiredByMessage(bytes32 messageHash) view returns (bool)",
  "function releaseToBridgeRecipient((uint256 sourceChainId,uint256 destinationChainId,address sourceAsset,address destinationAsset,address sender,address recipient,uint256 amount,uint256 fee,uint256 nonce,uint256 deadline,bytes32 sourceTxHash) message,bytes[] guardianAttestations) returns (bytes32)",
  "function markInboundExpired((uint256 sourceChainId,uint256 destinationChainId,address sourceAsset,address destinationAsset,address sender,address recipient,uint256 amount,uint256 fee,uint256 nonce,uint256 deadline,bytes32 sourceTxHash) message) returns (bytes32)",
  "event LiquidityReleased(bytes32 indexed messageHash,address indexed recipient,uint256 amount,uint256 fromLp,uint256 fromProtocol)",
]);

const minervaNativeVaultAbi = parseAbi([
  "function releasedInboundMessages(bytes32 messageHash) view returns (bool)",
  "function expiredInboundMessages(bytes32 messageHash) view returns (bool)",
  "function nativeLocks(bytes32 messageHash) view returns (address sender,address ethereumRecipient,uint256 amount,uint256 fee,uint256 grossAmount,uint256 nonce,uint256 createdAt,uint256 deadline,uint8 status)",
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

const sepoliaAdapterAbi = parseAbi([
  "function depositStatus(bytes32 messageHash) view returns (uint8)",
  "function confirmDepositExecuted(bytes32 messageHash,uint256 lpPortion,bytes[] guardianAttestations)",
  "function cancelDeposit(bytes32 messageHash,bytes[] guardianAttestations)",
  "function settledLpMRV() view returns (uint256)",
  "function settledProtocolMRV() view returns (uint256)",
  "function sweepSettledToVault() returns (uint256 lpAmount,uint256 protocolAmount)",
]);

// MinervaNativeBridgeVault.LockStatus and SepoliaMRVBridgeDepositAdapter.DepositStatus
const LOCK_LOCKED = 1;
const LOCK_EXECUTED = 2;
const DEPOSIT_ESCROWED = 1;
const DEPOSIT_EXECUTED = 2;

/// Guardian signers for Sepolia-side attestations: SEPOLIA_GUARDIAN_PRIVATE_KEYS
/// (comma separated) or, failing that, the relayer key when it is itself a guardian.
function sepoliaGuardianSigners(): GuardianSigner[] {
  const configured = localGuardianSigners("SEPOLIA_GUARDIAN_PRIVATE_KEYS");
  if (configured.length > 0) return configured;
  const privateKey = optionalEnv("SEPOLIA_RELAYER_PRIVATE_KEY", "ETHEREUM_DEPLOYER_PRIVATE_KEY");
  return privateKey ? [signerFromPrivateKey(requireHex(privateKey, "Sepolia relayer private key"))] : [];
}

/// Guardian signers for Minerva-side attestations in threshold mode. In devnet
/// single-guardian mode the verifier checks the executor, so no signatures are needed.
function minervaGuardianSigners(config: BridgeConfig): GuardianSigner[] {
  if (config.guardianMode !== "threshold") return [];
  return localGuardianSigners("MINERVA_GUARDIAN_PRIVATE_KEYS");
}

export interface MinervaPQRelayerKey {
  publicKey: Hex;
  privateKey: Hex;
  address: HexAddress;
  salt: Hex;
  source: "env-private-key" | "env-seed" | "service-key-file";
}

export interface ExecutionReadiness {
  canExecute: boolean;
  sepoliaRelayerConfigured: boolean;
  sepoliaRelayerAddress?: HexAddress;
  minervaPQRelayerConfigured: boolean;
  minervaPQRelayerAddress?: HexAddress;
  minervaGuardianMatches?: boolean;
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

function sepoliaRelayerAccount() {
  const privateKey = optionalEnv("SEPOLIA_RELAYER_PRIVATE_KEY", "ETHEREUM_DEPLOYER_PRIVATE_KEY");
  if (!privateKey) throw new Error("missing SEPOLIA_RELAYER_PRIVATE_KEY or ETHEREUM_DEPLOYER_PRIVATE_KEY");
  return privateKeyToAccount(requireHex(privateKey, "Sepolia relayer private key"));
}

export function destinationBridgeMessage(record: BridgeMessageRecord, config: BridgeConfig = getBridgeConfigFromEnv()): BridgeMessage {
  const message: BridgeMessage = {
    sourceChainId: record.sourceChainId,
    destinationChainId: record.destinationChainId,
    sourceAsset: record.direction === "minerva_to_sepolia" ? NATIVE_MRV_ASSET_ID : config.sepoliaMrvToken,
    destinationAsset: record.direction === "minerva_to_sepolia" ? config.sepoliaMrvToken : NATIVE_MRV_ASSET_ID,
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

export function encodeSepoliaReleaseData(
  record: BridgeMessageRecord,
  attestations: readonly Hex[] = [],
  config: BridgeConfig = getBridgeConfigFromEnv(),
): Hex {
  return encodeFunctionData({
    abi: sepoliaVaultAbi,
    functionName: "releaseToBridgeRecipient",
    args: [nativeMessageArgs(record, config), [...attestations]],
  });
}

export function executionReadiness(): ExecutionReadiness {
  const missing: string[] = [];
  let sepoliaRelayerConfigured = false;
  let sepoliaRelayerAddress: HexAddress | undefined;
  let minervaPQRelayerConfigured = false;
  let minervaPQRelayerAddress: HexAddress | undefined;
  let minervaGuardianMatches: boolean | undefined;

  try {
    const account = sepoliaRelayerAccount();
    sepoliaRelayerConfigured = true;
    sepoliaRelayerAddress = getAddress(account.address) as HexAddress;
  } catch (error) {
    missing.push(error instanceof Error ? error.message : String(error));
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

  return {
    canExecute: sepoliaRelayerConfigured && minervaPQRelayerConfigured && minervaGuardianMatches !== false,
    sepoliaRelayerConfigured,
    sepoliaRelayerAddress,
    minervaPQRelayerConfigured,
    minervaPQRelayerAddress,
    minervaGuardianMatches,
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
  const gas = params.gas ?? BigInt(optionalEnv("MINERVA_RELAYER_PQ_GAS", "MINERVA_BRIDGE_RELEASE_GAS") ?? "1500000");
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

function sepoliaWallet(config: BridgeConfig) {
  const account = sepoliaRelayerAccount();
  return { account, wallet: createWalletClient({ account, transport: http(config.sepoliaRpcUrl) }) };
}

async function executeSepoliaRelease(params: {
  record: BridgeMessageRecord;
  client: PublicClient;
  config: BridgeConfig;
}): Promise<Hex> {
  const { account, wallet } = sepoliaWallet(params.config);
  const attestations = await collectGuardianAttestations(params.record.messageHash as Hex, sepoliaGuardianSigners());
  const request = await params.client.simulateContract({
    account,
    address: params.config.sepoliaLiquidityVault,
    abi: sepoliaVaultAbi,
    functionName: "releaseToBridgeRecipient",
    args: [nativeMessageArgs(params.record, params.config), attestations],
  });
  const hash = await wallet.writeContract(request.request);
  const receipt = await params.client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`Sepolia release reverted: ${hash}`);
  return hash;
}

async function destinationExecutionState(params: {
  record: BridgeMessageRecord;
  clients: BridgeClients;
  config: BridgeConfig;
}): Promise<{ executed: boolean; txHash?: Hex; fromLp?: bigint }> {
  const lookbackBlocks = BigInt(optionalEnv("RELAYER_EXECUTION_LOOKBACK_BLOCKS") ?? "20000");
  if (params.record.direction === "minerva_to_sepolia") {
    const executed = await params.clients.sepolia.readContract({
      address: params.config.sepoliaLiquidityVault,
      abi: sepoliaVaultAbi,
      functionName: "releasedByMessage",
      args: [params.record.messageHash as Hex],
    });
    if (!executed) return { executed: false };
    try {
      const head = await params.clients.sepolia.getBlockNumber();
      const fromBlock = head > lookbackBlocks ? head - lookbackBlocks : 0n;
      const logs = await params.clients.sepolia.getLogs({
        address: params.config.sepoliaLiquidityVault,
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
  clients: BridgeClients = {
    sepolia: createPublicClient({ transport: http(getBridgeConfigFromEnv().sepoliaRpcUrl) }),
    minerva: createPublicClient({ transport: http(getBridgeConfigFromEnv().minervaRpcUrl) }),
  },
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
      const txHash =
        record.direction === "minerva_to_sepolia"
          ? await executeSepoliaRelease({ record, client: clients.sepolia, config })
          : await executeMinervaRelease({ record, client: clients.minerva, config });
      markDestinationSubmitted(record, txHash);
      markExecuted(record);
      executed.push(record);
    } catch (error) {
      markFailed(record, error instanceof Error ? error.message : String(error));
    }
  }
  return executed;
}

/// Settles executed transfers on their source chain so escrow becomes bridge
/// inventory (confirmOutboundExecuted on Minerva, confirmDepositExecuted on Sepolia).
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
      if (record.direction === "minerva_to_sepolia") {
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
          // The LP portion comes from the Ethereum release log; guardians attest it.
          const state = await destinationExecutionState({ record, clients, config });
          if (!state.executed) continue;
          const lpPortion = state.fromLp ?? 0n;
          const attestations = await collectGuardianAttestations(
            executedAttestationHash(messageHash, config.sepoliaChainId, lpPortion),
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
            gas: 400_000n,
            label: "confirmOutboundExecuted",
          });
          markSourceConfirmed(record, hash);
        } else {
          continue;
        }
      } else {
        const status = Number(
          await clients.sepolia.readContract({
            address: config.sepoliaDepositAdapter,
            abi: sepoliaAdapterAbi,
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
            sepoliaGuardianSigners(),
          );
          const { account, wallet } = sepoliaWallet(config);
          const request = await clients.sepolia.simulateContract({
            account,
            address: config.sepoliaDepositAdapter,
            abi: sepoliaAdapterAbi,
            functionName: "confirmDepositExecuted",
            args: [messageHash, lpPortion, attestations],
          });
          const hash = await wallet.writeContract(request.request);
          const receipt = await clients.sepolia.waitForTransactionReceipt({ hash });
          if (receipt.status !== "success") throw new Error(`confirmDepositExecuted reverted: ${hash}`);
          markSourceConfirmed(record, hash);
          await sweepSettledDeposits(clients, config).catch(() => undefined);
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
  let sepoliaNow: number | undefined;
  let minervaNow: number | undefined;
  for (const record of store.messages.values()) {
    if (isTerminalStatus(record.status)) continue;
    const toSepolia = record.direction === "minerva_to_sepolia";
    const destinationClient = toSepolia ? clients.sepolia : clients.minerva;
    const now = toSepolia
      ? (sepoliaNow ??= await destinationTimestamp(clients.sepolia))
      : (minervaNow ??= await destinationTimestamp(clients.minerva));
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
        const alreadyExpired = toSepolia
          ? await clients.sepolia.readContract({ address: config.sepoliaLiquidityVault, abi: sepoliaVaultAbi, functionName: "expiredByMessage", args: [messageHash] })
          : await clients.minerva.readContract({ address: config.minervaNativeBridgeVault, abi: minervaNativeVaultAbi, functionName: "expiredInboundMessages", args: [messageHash] });
        if (alreadyExpired) {
          markExpired(record);
        } else if (toSepolia) {
          const { account, wallet } = sepoliaWallet(config);
          const request = await destinationClient.simulateContract({
            account,
            address: config.sepoliaLiquidityVault,
            abi: sepoliaVaultAbi,
            functionName: "markInboundExpired",
            args: [nativeMessageArgs(record, config)],
          });
          const hash = await wallet.writeContract(request.request);
          const receipt = await destinationClient.waitForTransactionReceipt({ hash });
          if (receipt.status !== "success") throw new Error(`markInboundExpired reverted on Sepolia: ${hash}`);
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
      if (toSepolia) {
        const cancelHash = cancelAttestationHash(messageHash, config.sepoliaChainId);
        const attestations = await collectGuardianAttestations(cancelHash, minervaGuardianSigners(config));
        const hash = await sendMinervaPQCall({
          client: clients.minerva,
          config,
          to: config.minervaNativeBridgeVault,
          data: encodeFunctionData({ abi: minervaNativeVaultAbi, functionName: "cancelOutbound", args: [messageHash, attestations] }),
          gas: 400_000n,
          label: "cancelOutbound",
        });
        markCancelled(record, hash);
      } else {
        const cancelHash = cancelAttestationHash(messageHash, config.minervaChainId);
        const attestations = await collectGuardianAttestations(cancelHash, sepoliaGuardianSigners());
        const { account, wallet } = sepoliaWallet(config);
        const request = await clients.sepolia.simulateContract({
          account,
          address: config.sepoliaDepositAdapter,
          abi: sepoliaAdapterAbi,
          functionName: "cancelDeposit",
          args: [messageHash, attestations],
        });
        const hash = await wallet.writeContract(request.request);
        const receipt = await clients.sepolia.waitForTransactionReceipt({ hash });
        if (receipt.status !== "success") throw new Error(`cancelDeposit reverted on Sepolia: ${hash}`);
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

/// Moves settled (executed) deposits from the adapter into vault inventory in the
/// LP/protocol split recorded at settlement. Permissionless; the relayer does it
/// after each settlement so Ethereum-side LP inventory is replenished promptly.
export async function sweepSettledDeposits(clients: BridgeClients, config: BridgeConfig = getBridgeConfigFromEnv()): Promise<Hex | undefined> {
  const [lp, protocol] = await Promise.all([
    clients.sepolia.readContract({ address: config.sepoliaDepositAdapter, abi: sepoliaAdapterAbi, functionName: "settledLpMRV" }),
    clients.sepolia.readContract({ address: config.sepoliaDepositAdapter, abi: sepoliaAdapterAbi, functionName: "settledProtocolMRV" }),
  ]);
  if (lp + protocol === 0n) return undefined;
  const { account, wallet } = sepoliaWallet(config);
  const request = await clients.sepolia.simulateContract({
    account,
    address: config.sepoliaDepositAdapter,
    abi: sepoliaAdapterAbi,
    functionName: "sweepSettledToVault",
  });
  const hash = await wallet.writeContract(request.request);
  const receipt = await clients.sepolia.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`sweepSettledToVault reverted: ${hash}`);
  return hash;
}
