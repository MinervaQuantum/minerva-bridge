import { decodeAbiParameters, encodeAbiParameters, getAddress, keccak256, type Hex } from "viem";

export type HexAddress = `0x${string}`;

// ---------------------------------------------------------------------------
// Remote chains
//
// Minerva bridges native MRV to an ERC-20 MRV on one or more EVM "remote" chains. Each remote
// chain carries the same contract set (liquidity vault, message registry, guardian manager, fee
// collector, deposit adapter) and its own finality rule. Sepolia is the original remote chain;
// Robinhood Chain (an Arbitrum Orbit rollup) is the launch target; Ethereum mainnet is reserved.
// ---------------------------------------------------------------------------

export type RemoteChainKey = "sepolia" | "robinhood-testnet" | "robinhood" | "ethereum";

/** Chain keys as they appear inside direction strings ("-" is not allowed there). */
export type RemoteDirectionKey = "sepolia" | "robinhood_testnet" | "robinhood" | "ethereum";

export type BridgeDirection = `minerva_to_${RemoteDirectionKey}` | `${RemoteDirectionKey}_to_minerva`;

/**
 * How the relayer decides that a source-chain event is final.
 *
 * - `confirmations`: the classic rule, N blocks on top of the event block (Sepolia, Ethereum, Minerva).
 * - `finalized-tag`: for Arbitrum Orbit rollups. A block is final only once the node reports it
 *   at or below `eth_getBlockByNumber("finalized")`, which Nitro sets when the batch holding the
 *   block is posted to the parent chain and that parent block is itself finalized. Soft
 *   (sequencer) confirmations are never trusted; `minConfirmations` is only a sanity floor.
 */
export type FinalityRule =
  | { kind: "confirmations"; confirmations: number }
  | { kind: "finalized-tag"; minConfirmations: number };

/**
 * The fast lane: releases bounded by an amount cap that go out as soon as the source transaction
 * sits in a block, instead of waiting for full finality.
 *
 * - On Minerva the lock needs `minervaConfirmations` blocks including its own (1 = seen in a block).
 * - On a remote chain the deposit needs `remoteConfirmations` blocks including its own. For
 *   Arbitrum Orbit chains this trusts the sequencer's ordering (soft confirmation); the finalized
 *   tag is NOT awaited. The sequencer can only drop such a block by misbehaving or by a parent-chain
 *   reorg, and the cap bounds what that could cost.
 * - `maxAmountWei` is the largest release that may take the fast lane (0 disables it). Larger
 *   transfers keep the chain's full finality rule.
 * - `maxExposureWei` caps the sum of fast releases whose source block is not yet fully final
 *   (0 = no cap). Once the budget is spent, further transfers wait for full finality until
 *   earlier fast releases finalise.
 *
 * Before any release, fast or not, the relayer re-reads the source receipt and refuses to pay if
 * the transaction is gone, reverted, or moved to another block.
 */
export interface FastLaneConfig {
  maxAmountWei: string;
  maxExposureWei: string;
  minervaConfirmations: number;
  remoteConfirmations: number;
}

export interface RemoteChainRollup {
  stack: "arbitrum-orbit";
  parentChainId: number;
  parentName: string;
}

export interface RemoteChainConfig {
  key: RemoteChainKey;
  name: string;
  chainId: number;
  testnet: boolean;
  rollup?: RemoteChainRollup;
  rpcUrl: string;
  explorerUrl: string;
  /** Observed average block interval, used for time estimates only. */
  blockTimeSeconds: number;
  /** Observed lag between the head and the finality point, used for time estimates only. */
  expectedFinalitySeconds: number;
  finality: FinalityRule;
  /** Largest eth_getLogs block span the public RPC accepts; the relayer scans in chunks of this size. */
  maxLogRangeBlocks: number;
  mrvToken: HexAddress;
  liquidityVault: HexAddress;
  messageRegistry: HexAddress;
  guardianManager: HexAddress;
  feeCollector: HexAddress;
  depositAdapter: HexAddress;
  rewardDistributor: HexAddress;
  /** Event the deposit adapter emits; the first Sepolia adapter predates the generic name. */
  depositEvent: "SepoliaMRVBridgeDeposit" | "MRVBridgeDeposit";
  /**
   * False until the contract set above has been deployed on this chain and the bridge is open on
   * it. A profile may ship addresses with `deployed: false` (contracts live, deposits paused);
   * BRIDGE_<KEY>_DEPLOYED=1 flips it on.
   */
  deployed: boolean;
  /** Chain id, RPC, client and finality tags checked against the live network on this date. */
  verifiedOn?: string;
}

export type BridgeMessageStatus =
  | "Unknown"
  | "Locked"
  | "Observed"
  | "WaitingFinality"
  | "PendingLiquidity"
  | "Attested"
  | "ReadyToSubmit"
  | "Submitted"
  | "Executed"
  | "Refundable"
  | "Refunded"
  | "Failed"
  | "Reorged"
  | "Expired"
  | "Cancelled";

export interface BridgeMessage {
  sourceChainId: number | bigint;
  destinationChainId: number | bigint;
  sourceAsset: HexAddress;
  destinationAsset: HexAddress;
  sender: HexAddress;
  recipient: HexAddress;
  amount: string | bigint;
  fee: string | bigint;
  nonce: number | bigint | string;
  deadline: number | bigint | string;
  sourceTxHash: Hex;
}

export interface BridgeConfig {
  /** Remote chains the relayer, indexer and web app serve, in display order. */
  remoteChains: RemoteChainConfig[];
  /** The remote chain the single-chain fields below mirror. */
  defaultRemoteChainKey: RemoteChainKey;

  // Single-chain fields. They mirror the default remote chain so code written for the
  // Sepolia-only bridge keeps working; new code should read `remoteChains`.
  ethereumChainId: number;
  sepoliaChainId: number;
  minervaChainId: number;
  ethereumRpcUrl: string;
  sepoliaRpcUrl: string;
  minervaRpcUrl: string;
  ethereumMrvAddress: HexAddress;
  sepoliaMrvToken: HexAddress;
  minervaBridgeAddress: HexAddress;
  minervaNativeBridgeVault: HexAddress;
  minervaMessageRegistry: HexAddress;
  minervaGuardianVerifier: HexAddress;
  sepoliaDepositAdapter: HexAddress;
  ethereumVaultAddress: HexAddress;
  sepoliaLiquidityVault: HexAddress;
  sepoliaMessageRegistry: HexAddress;
  sepoliaGuardianManager: HexAddress;
  sepoliaFeeCollector: HexAddress;
  rewardDistributorAddress: HexAddress;
  confirmationsEthereum: number;
  confirmationsSepolia: number;
  confirmationsMinerva: number;
  bridgeFeeBps: number;
  /** @deprecated Timer-based refunds no longer exist; kept for old deployments' records. */
  refundDelaySeconds: number;
  /** Seconds after a message deadline before the destination may mark it expired. */
  expiryMarginSeconds: number;
  minBridgeAmountWei: string;
  withdrawalCooldownSeconds: number;
  epochLengthSeconds: number;
  maxSingleReleaseMrvWei: string;
  dailyReleaseCapMrvWei: string;
  relayerPollIntervalMs: number;
  relayerMaxRetries: number;
  guardianMode: "devnet_single" | "threshold";
  /** Signature scheme of the Minerva-side guardian verifier: secp256k1 recovery or ML-DSA-65 via the node precompile. */
  minervaGuardianScheme: MinervaGuardianScheme;
  fastLane: FastLaneConfig;
}

export type MinervaGuardianScheme = "ecdsa" | "mldsa65";

/** ML-DSA context string of Minerva guardian attestations (MinervaPQGuardianVerifier.ATTESTATION_CONTEXT). */
export const MINERVA_GUARDIAN_PQ_CONTEXT = "MINERVA_BRIDGE_GUARDIAN_V1";
export const ML_DSA_65_GUARDIAN_PUBLIC_KEY_BYTES = 1952;
export const ML_DSA_65_GUARDIAN_SIGNATURE_BYTES = 3309;

export interface FeeTier {
  minUtilizationBps: number;
  feeBps: number;
}

export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as const;
export const ZERO_BYTES32 = "0x0000000000000000000000000000000000000000000000000000000000000000" as const;
export const NATIVE_MRV_ASSET_ID = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE" as const;
/** keccak256("MINERVA_BRIDGE_MESSAGE_V1"), see contracts/src/BridgeMessageCodec.sol. */
export const BRIDGE_MESSAGE_DOMAIN = "0x252fd9d3ebc1d3fe9893fbf84f15ebee1e328d5ae367318ecacba55d32f66b08" as const;
export const DEFAULT_EPOCH_LENGTH_SECONDS = 7 * 24 * 60 * 60;
export const DEFAULT_WITHDRAWAL_COOLDOWN_SECONDS = 7 * 24 * 60 * 60;
export const DEFAULT_REFUND_DELAY_SECONDS = 7 * 24 * 60 * 60;
export const DEFAULT_EXPIRY_MARGIN_SECONDS = 15 * 60;
/** keccak256("MINERVA_BRIDGE_CANCEL_V1"), see contracts/src/BridgeAttestations.sol. */
export const BRIDGE_CANCEL_DOMAIN = keccak256(`0x${Buffer.from("MINERVA_BRIDGE_CANCEL_V1", "utf8").toString("hex")}`);
/** keccak256("MINERVA_BRIDGE_EXECUTED_V1"), see contracts/src/BridgeAttestations.sol. */
export const BRIDGE_EXECUTED_DOMAIN = keccak256(`0x${Buffer.from("MINERVA_BRIDGE_EXECUTED_V1", "utf8").toString("hex")}`);

export const sepoliaDeploymentAddresses = {
  mrvToken: "0x24D621B1f5f1CF295313C88dC331012140e52D54",
  rewardDistributor: "0xEf28C803e3F7c707A4d61581CDFa5c0A4B735Ba0",
  liquidityVault: "0x322EEA31e067372B90FCE410a5b7d80e1214a1C0",
  messageRegistry: "0xa53Af4cdEC640a9A47Ba87e74751Cac1192c7D26",
  guardianManager: "0x7AaB08Cd2765401c65Dd2acD57170354215559b2",
  feeCollector: "0xDD497dD21C1C1C7E2b5f5eD91c3e70e3af510AA4",
  depositAdapter: "0x7f5f240B6fa0e2d26eC2b6A2E08A0f016f8D4196",
} as const satisfies Record<string, HexAddress>;

/** Minerva genesis system addresses for the native bridge (scripts/minerva/install-native-bridge-genesis.mjs). */
export const minervaNativeBridgeDeploymentAddresses = {
  messageRegistry: "0x0000000000000000000000000000000000000301",
  guardianVerifier: "0x0000000000000000000000000000000000000302",
  nativeBridgeVault: "0x0000000000000000000000000000000000000303",
} as const satisfies Record<string, HexAddress>;

const undeployedContracts = {
  mrvToken: ZERO_ADDRESS,
  liquidityVault: ZERO_ADDRESS,
  messageRegistry: ZERO_ADDRESS,
  guardianManager: ZERO_ADDRESS,
  feeCollector: ZERO_ADDRESS,
  depositAdapter: ZERO_ADDRESS,
  rewardDistributor: ZERO_ADDRESS,
} as const;

/**
 * Built-in remote chain profiles. Addresses and RPC URLs can be overridden per chain through
 * the environment (see `remoteChainFromEnv`); chain ids and finality rules cannot.
 *
 * Robinhood Chain parameters were checked against the public RPCs on 2026-11-26: both report
 * `nitro/v3.13.0`, carry `l1BlockNumber` on every block, and serve the `safe` and `finalized`
 * tags. The finalized tag trailed the head by about 18 minutes on mainnet and 23 minutes on the
 * testnet at that time. Parent chains come from the chainid.network registry.
 */
export const remoteChainProfiles: Record<RemoteChainKey, RemoteChainConfig> = {
  sepolia: {
    key: "sepolia",
    name: "Ethereum Sepolia",
    chainId: 11155111,
    testnet: true,
    rpcUrl: "http://127.0.0.1:8545",
    explorerUrl: "https://sepolia.etherscan.io",
    blockTimeSeconds: 12,
    expectedFinalitySeconds: 32 * 12,
    finality: { kind: "confirmations", confirmations: 32 },
    maxLogRangeBlocks: 10_000,
    ...sepoliaDeploymentAddresses,
    depositEvent: "SepoliaMRVBridgeDeposit",
    deployed: true,
  },
  "robinhood-testnet": {
    key: "robinhood-testnet",
    name: "Robinhood Chain Testnet",
    chainId: 46630,
    testnet: true,
    rollup: { stack: "arbitrum-orbit", parentChainId: 11155111, parentName: "Ethereum Sepolia" },
    rpcUrl: "https://rpc.testnet.chain.robinhood.com",
    explorerUrl: "https://explorer.testnet.chain.robinhood.com",
    blockTimeSeconds: 0.16,
    expectedFinalitySeconds: 25 * 60,
    finality: { kind: "finalized-tag", minConfirmations: 64 },
    maxLogRangeBlocks: 50_000,
    ...undeployedContracts,
    depositEvent: "MRVBridgeDeposit",
    deployed: false,
    verifiedOn: "2026-11-26",
  },
  robinhood: {
    key: "robinhood",
    name: "Robinhood Chain",
    chainId: 4663,
    testnet: false,
    rollup: { stack: "arbitrum-orbit", parentChainId: 1, parentName: "Ethereum" },
    rpcUrl: "https://rpc.mainnet.chain.robinhood.com",
    explorerUrl: "https://robinhoodchain.blockscout.com",
    blockTimeSeconds: 0.28,
    expectedFinalitySeconds: 20 * 60,
    finality: { kind: "finalized-tag", minConfirmations: 64 },
    maxLogRangeBlocks: 50_000,
    // The official MRV ERC-20 (name Minerva, symbol MRV, 18 decimals; docs/05-supply-statement.md)
    // and the bridge contracts deployed against it on 2026-12-04 (deployments/robinhood.json). They
    // are dormant: deposits are paused and no relayer runs until the Minerva mainnet (77139) exists,
    // so `deployed` stays false and the services ignore the chain until an operator flips it.
    mrvToken: "0xBCc08d83dEFafd003ec20dBAB1De2bf9E9E5E880",
    rewardDistributor: "0xCb5FBF52477dB34cF4744421717d7ea42B3f78eB",
    liquidityVault: "0xA69b9c5c46431C746a0761c8D1F48452c39D999a",
    messageRegistry: "0xd61cefD46eA650325Cf998387E8d7e9019d66106",
    guardianManager: "0xC318F1C206985393B8C348A67669d5c31c105ea0",
    feeCollector: "0x17B1DE604709d4757fe4Bc66b01cC5293A6A731f",
    depositAdapter: "0xB0E7dF10A93F4cbb49AF21CD433cFF661A19cD9e",
    depositEvent: "MRVBridgeDeposit",
    deployed: false,
    verifiedOn: "2026-12-04",
  },
  ethereum: {
    key: "ethereum",
    name: "Ethereum",
    chainId: 1,
    testnet: false,
    rpcUrl: "",
    explorerUrl: "https://etherscan.io",
    blockTimeSeconds: 12,
    expectedFinalitySeconds: 64 * 12,
    finality: { kind: "confirmations", confirmations: 64 },
    maxLogRangeBlocks: 10_000,
    ...undeployedContracts,
    depositEvent: "MRVBridgeDeposit",
    deployed: false,
  },
};

export const REMOTE_CHAIN_KEYS = Object.keys(remoteChainProfiles) as RemoteChainKey[];

export function isRemoteChainKey(value: string): value is RemoteChainKey {
  return (REMOTE_CHAIN_KEYS as string[]).includes(value);
}

export function directionKeyOf(key: RemoteChainKey): RemoteDirectionKey {
  return key.replace(/-/g, "_") as RemoteDirectionKey;
}

export function remoteKeyOfDirectionKey(key: string): RemoteChainKey | undefined {
  const candidate = key.replace(/_/g, "-");
  return isRemoteChainKey(candidate) ? candidate : undefined;
}

/** Direction for a Minerva lock released on `remote`. */
export function outboundDirection(remote: Pick<RemoteChainConfig, "key">): BridgeDirection {
  return `minerva_to_${directionKeyOf(remote.key)}`;
}

/** Direction for a deposit on `remote` released on Minerva. */
export function inboundDirection(remote: Pick<RemoteChainConfig, "key">): BridgeDirection {
  return `${directionKeyOf(remote.key)}_to_minerva`;
}

export function isMinervaOutbound(direction: BridgeDirection | string): boolean {
  return direction.startsWith("minerva_to_");
}

export function remoteKeyOfDirection(direction: BridgeDirection | string): RemoteChainKey | undefined {
  const match = /^minerva_to_(.+)$/.exec(direction) ?? /^(.+)_to_minerva$/.exec(direction);
  return match ? remoteKeyOfDirectionKey(match[1]) : undefined;
}

export function remoteChainByKey(config: BridgeConfig, key: RemoteChainKey): RemoteChainConfig | undefined {
  return config.remoteChains.find((chain) => chain.key === key);
}

export function remoteChainById(config: BridgeConfig, chainId: number | bigint): RemoteChainConfig | undefined {
  const id = Number(chainId);
  return config.remoteChains.find((chain) => chain.chainId === id);
}

export function requireRemoteChainById(config: BridgeConfig, chainId: number | bigint): RemoteChainConfig {
  const chain = remoteChainById(config, chainId);
  if (!chain) throw new Error(`chain ${chainId} is not a configured remote chain`);
  return chain;
}

export function remoteChainForDirection(config: BridgeConfig, direction: BridgeDirection | string): RemoteChainConfig | undefined {
  const key = remoteKeyOfDirection(direction);
  return key ? remoteChainByKey(config, key) : undefined;
}

export function defaultRemoteChain(config: BridgeConfig): RemoteChainConfig {
  return remoteChainByKey(config, config.defaultRemoteChainKey) ?? config.remoteChains[0];
}

/** Direction of a message from its chain ids, or undefined when neither side is Minerva + a known remote. */
export function directionBetween(
  config: BridgeConfig,
  sourceChainId: number | bigint,
  destinationChainId: number | bigint,
): BridgeDirection | undefined {
  if (Number(sourceChainId) === config.minervaChainId) {
    const remote = remoteChainById(config, destinationChainId);
    return remote ? outboundDirection(remote) : undefined;
  }
  if (Number(destinationChainId) === config.minervaChainId) {
    const remote = remoteChainById(config, sourceChainId);
    return remote ? inboundDirection(remote) : undefined;
  }
  return undefined;
}

/**
 * The newest block the relayer may treat as final under `rule`.
 * `finalizedTagBlock` is the number behind `eth_getBlockByNumber("finalized")` and is
 * required for the finalized-tag rule; without it nothing is final.
 */
export function finalizedBlockFor(rule: FinalityRule, latestBlock: number, finalizedTagBlock?: number): number {
  if (rule.kind === "confirmations") return Math.max(0, latestBlock - rule.confirmations);
  if (finalizedTagBlock === undefined) return -1;
  return Math.max(-1, Math.min(finalizedTagBlock, latestBlock - rule.minConfirmations));
}

export function describeFinality(rule: FinalityRule): string {
  return rule.kind === "confirmations"
    ? `${rule.confirmations} confirmations`
    : `node finalized tag (batch posted and parent block finalized), at least ${rule.minConfirmations} blocks`;
}

/** Confirmations a quote reports for a source chain under `rule`. */
export function confirmationsForQuote(rule: FinalityRule): number {
  return rule.kind === "confirmations" ? rule.confirmations : rule.minConfirmations;
}

export const defaultDynamicFeeTiers: FeeTier[] = [
  { minUtilizationBps: 0, feeBps: 20 },
  { minUtilizationBps: 3000, feeBps: 40 },
  { minUtilizationBps: 6000, feeBps: 75 },
  { minUtilizationBps: 8000, feeBps: 125 },
  { minUtilizationBps: 9000, feeBps: 200 },
];

function singleChainFields(remote: RemoteChainConfig) {
  const confirmations = confirmationsForQuote(remote.finality);
  return {
    ethereumChainId: remote.chainId,
    sepoliaChainId: remote.chainId,
    ethereumRpcUrl: remote.rpcUrl,
    sepoliaRpcUrl: remote.rpcUrl,
    ethereumMrvAddress: remote.mrvToken,
    sepoliaMrvToken: remote.mrvToken,
    sepoliaDepositAdapter: remote.depositAdapter,
    ethereumVaultAddress: remote.liquidityVault,
    sepoliaLiquidityVault: remote.liquidityVault,
    sepoliaMessageRegistry: remote.messageRegistry,
    sepoliaGuardianManager: remote.guardianManager,
    sepoliaFeeCollector: remote.feeCollector,
    rewardDistributorAddress: remote.rewardDistributor,
    confirmationsEthereum: confirmations,
    confirmationsSepolia: confirmations,
  };
}

export const defaultBridgeConfig: BridgeConfig = {
  remoteChains: [remoteChainProfiles.sepolia],
  defaultRemoteChainKey: "sepolia",
  ...singleChainFields(remoteChainProfiles.sepolia),
  minervaChainId: 77137,
  minervaRpcUrl: "http://127.0.0.1:8545",
  minervaBridgeAddress: minervaNativeBridgeDeploymentAddresses.nativeBridgeVault,
  minervaNativeBridgeVault: minervaNativeBridgeDeploymentAddresses.nativeBridgeVault,
  minervaMessageRegistry: minervaNativeBridgeDeploymentAddresses.messageRegistry,
  minervaGuardianVerifier: minervaNativeBridgeDeploymentAddresses.guardianVerifier,
  confirmationsMinerva: 50,
  bridgeFeeBps: 30,
  refundDelaySeconds: DEFAULT_REFUND_DELAY_SECONDS,
  expiryMarginSeconds: DEFAULT_EXPIRY_MARGIN_SECONDS,
  minBridgeAmountWei: "1000000000000000000",
  withdrawalCooldownSeconds: DEFAULT_WITHDRAWAL_COOLDOWN_SECONDS,
  epochLengthSeconds: DEFAULT_EPOCH_LENGTH_SECONDS,
  maxSingleReleaseMrvWei: "100000000000000000000000",
  dailyReleaseCapMrvWei: "500000000000000000000000",
  relayerPollIntervalMs: 5000,
  relayerMaxRetries: 10,
  guardianMode: "devnet_single",
  minervaGuardianScheme: "ecdsa",
  // Off unless an operator sets BRIDGE_FAST_LANE_MAX_MRV_WEI.
  fastLane: { maxAmountWei: "0", maxExposureWei: "0", minervaConfirmations: 1, remoteConfirmations: 1 },
};

/** Whether any transfer may take the fast lane under `config`. */
export function fastLaneEnabled(config: BridgeConfig): boolean {
  return BigInt(config.fastLane.maxAmountWei) > 0n;
}

/**
 * Whether the fast lane serves `direction`. A Minerva-outbound fast lane that waits as many blocks
 * as full finality would release nothing earlier, so it counts as closed: operators close the
 * outbound lane alone by setting BRIDGE_FAST_LANE_MINERVA_CONFIRMATIONS to MINERVA_CONFIRMATIONS
 * or more (for example while one miner holds most of Minerva's hashrate).
 */
export function fastLaneOpen(config: BridgeConfig, direction: BridgeDirection | string): boolean {
  if (!fastLaneEnabled(config)) return false;
  return !isMinervaOutbound(direction) || config.fastLane.minervaConfirmations < config.confirmationsMinerva;
}

/**
 * Whether a release of `amountWei` (the amount paid on the destination) fits under the fast-lane
 * cap and, when `direction` is given, whether the fast lane serves that direction.
 */
export function fastLaneEligible(config: BridgeConfig, amountWei: string | bigint, direction?: BridgeDirection | string): boolean {
  const cap = BigInt(config.fastLane.maxAmountWei);
  const amount = typeof amountWei === "bigint" ? amountWei : BigInt(amountWei);
  if (direction !== undefined && !fastLaneOpen(config, direction)) return false;
  return cap > 0n && amount > 0n && amount <= cap;
}

/** Source blocks (including the event's own) a fast-lane transfer in `direction` waits for. */
export function fastLaneConfirmations(config: BridgeConfig, direction: BridgeDirection | string): number {
  return Math.max(1, isMinervaOutbound(direction) ? config.fastLane.minervaConfirmations : config.fastLane.remoteConfirmations);
}

/** Minerva's observed block interval, used for time estimates only (live testnet ~11 s). */
export const MINERVA_BLOCK_TIME_SECONDS = 11;

/**
 * Rough seconds from the source block to the destination release on the fast lane: the extra
 * source blocks, one relayer poll, and the destination chain's block interval.
 */
export function fastLaneEstimateSeconds(config: BridgeConfig, direction: BridgeDirection | string, remote: Pick<RemoteChainConfig, "blockTimeSeconds">): number {
  const confirmations = fastLaneConfirmations(config, direction);
  const outbound = isMinervaOutbound(direction);
  const sourceBlockTime = outbound ? MINERVA_BLOCK_TIME_SECONDS : remote.blockTimeSeconds;
  const destinationBlockTime = outbound ? remote.blockTimeSeconds : MINERVA_BLOCK_TIME_SECONDS;
  return Math.ceil((confirmations - 1) * sourceBlockTime + config.relayerPollIntervalMs / 1000 + destinationBlockTime + 2);
}

/** Public, non-secret description of the fast lane for status endpoints and the web app. */
export function describeFastLane(config: BridgeConfig) {
  return {
    enabled: fastLaneEnabled(config),
    /** False when only the Robinhood/remote-to-Minerva direction takes the fast lane. */
    minervaOutbound: fastLaneEnabled(config) && config.fastLane.minervaConfirmations < config.confirmationsMinerva,
    maxAmountWei: config.fastLane.maxAmountWei,
    maxExposureWei: config.fastLane.maxExposureWei,
    minervaConfirmations: config.fastLane.minervaConfirmations,
    remoteConfirmations: config.fastLane.remoteConfirmations,
    rule: !fastLaneEnabled(config)
      ? "disabled; every release waits for full finality"
      : config.fastLane.minervaConfirmations >= config.confirmationsMinerva
        ? `releases to Minerva up to ${config.fastLane.maxAmountWei} wei go out after ${config.fastLane.remoteConfirmations} remote block(s) (sequencer confirmation); releases from Minerva wait for ${config.confirmationsMinerva} Minerva confirmations`
        : `releases up to ${config.fastLane.maxAmountWei} wei go out after ${config.fastLane.minervaConfirmations} Minerva block(s) or ${config.fastLane.remoteConfirmations} remote block(s) (sequencer confirmation); larger releases wait for full finality`,
  };
}

function numberFromEnv(name: string, fallback: number): number {
  const value = process.env[name];
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`${name} must be a non-negative number`);
  return parsed;
}

function stringFromEnv(name: string, fallback: string): string {
  return process.env[name] || fallback;
}

function weiFromEnv(name: string, fallback: string): string {
  const value = process.env[name];
  if (!value) return fallback;
  if (!/^\d+$/.test(value.trim())) throw new Error(`${name} must be a non-negative integer wei amount`);
  return BigInt(value.trim()).toString();
}

function addressFromEnv(name: string, fallback: HexAddress): HexAddress {
  const value = process.env[name] || fallback;
  if (!/^0x[0-9a-fA-F]{40}$/.test(value)) throw new Error(`${name} must be a 0x Ethereum address`);
  return value as HexAddress;
}

function firstEnv(...names: string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name];
    if (value && value.trim()) return value.trim();
  }
  return undefined;
}

/** `BRIDGE_<KEY>_<FIELD>` with the chain key upper-cased and dashes turned into underscores. */
export function remoteChainEnvName(key: RemoteChainKey, field: string): string {
  return `BRIDGE_${key.toUpperCase().replace(/-/g, "_")}_${field}`;
}

/**
 * A remote chain profile with its environment overrides applied. Sepolia also honours the
 * variable names the single-chain bridge used (SEPOLIA_RPC_URL, SEPOLIA_MRV_TOKEN, ...).
 */
export function remoteChainFromEnv(key: RemoteChainKey): RemoteChainConfig {
  const profile = remoteChainProfiles[key];
  const legacy = key === "sepolia";
  const env = (field: string, ...legacyNames: string[]) =>
    firstEnv(remoteChainEnvName(key, field), ...(legacy ? legacyNames : []));
  const address = (field: string, fallback: HexAddress, ...legacyNames: string[]): HexAddress => {
    const value = env(field, ...legacyNames) ?? fallback;
    if (!/^0x[0-9a-fA-F]{40}$/.test(value)) throw new Error(`${remoteChainEnvName(key, field)} must be a 0x address`);
    return value as HexAddress;
  };
  const number = (field: string, fallback: number, ...legacyNames: string[]): number => {
    const value = env(field, ...legacyNames);
    if (value === undefined) return fallback;
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`${remoteChainEnvName(key, field)} must be a non-negative number`);
    return parsed;
  };

  const finality: FinalityRule =
    profile.finality.kind === "confirmations"
      ? { kind: "confirmations", confirmations: number("CONFIRMATIONS", profile.finality.confirmations, "SEPOLIA_CONFIRMATIONS", "CONFIRMATIONS_ETHEREUM") }
      : { kind: "finalized-tag", minConfirmations: number("MIN_CONFIRMATIONS", profile.finality.minConfirmations) };

  const mrvToken = address("MRV_TOKEN", profile.mrvToken, "SEPOLIA_MRV_TOKEN", "ETHEREUM_MRV_ADDRESS");
  const liquidityVault = address("LIQUIDITY_VAULT", profile.liquidityVault, "SEPOLIA_LIQUIDITY_VAULT", "ETHEREUM_VAULT_ADDRESS");
  const chain: RemoteChainConfig = {
    ...profile,
    rpcUrl: env("RPC_URL", "SEPOLIA_RPC_URL", "ETHEREUM_RPC_URL") ?? profile.rpcUrl,
    explorerUrl: env("EXPLORER_URL") ?? profile.explorerUrl,
    finality,
    maxLogRangeBlocks: number("MAX_LOG_RANGE_BLOCKS", profile.maxLogRangeBlocks),
    mrvToken,
    liquidityVault,
    messageRegistry: address("MESSAGE_REGISTRY", profile.messageRegistry, "SEPOLIA_MESSAGE_REGISTRY"),
    guardianManager: address("GUARDIAN_MANAGER", profile.guardianManager, "SEPOLIA_GUARDIAN_MANAGER"),
    feeCollector: address("FEE_COLLECTOR", profile.feeCollector, "SEPOLIA_FEE_COLLECTOR"),
    depositAdapter: address("DEPOSIT_ADAPTER", profile.depositAdapter, "SEPOLIA_DEPOSIT_ADAPTER"),
    rewardDistributor: address("REWARD_DISTRIBUTOR", profile.rewardDistributor, "REWARD_DISTRIBUTOR_ADDRESS"),
  };
  const depositEvent = env("DEPOSIT_EVENT");
  if (depositEvent === "SepoliaMRVBridgeDeposit" || depositEvent === "MRVBridgeDeposit") chain.depositEvent = depositEvent;
  const contractsPresent = chain.depositAdapter !== ZERO_ADDRESS && chain.liquidityVault !== ZERO_ADDRESS && chain.mrvToken !== ZERO_ADDRESS;
  // A profile that ships addresses with `deployed: false` is dormant (contracts exist, bridge not
  // open); BRIDGE_<KEY>_DEPLOYED=1 opens it, =0 closes any chain. Profiles without addresses become
  // deployed as soon as the environment supplies them.
  const profileDormant = profile.depositAdapter !== ZERO_ADDRESS && !profile.deployed;
  const deployedOverride = env("DEPLOYED");
  chain.deployed = contractsPresent && (deployedOverride === undefined ? !profileDormant : deployedOverride === "1" || deployedOverride === "true");
  return chain;
}

/** Remote chain keys enabled by BRIDGE_REMOTE_CHAINS (comma separated), default `sepolia`. */
export function remoteChainKeysFromEnv(): RemoteChainKey[] {
  const raw = process.env.BRIDGE_REMOTE_CHAINS;
  if (!raw || !raw.trim()) return ["sepolia"];
  const keys = raw.split(",").map((value) => value.trim()).filter(Boolean);
  const unknown = keys.filter((key) => !isRemoteChainKey(key));
  if (unknown.length > 0) throw new Error(`BRIDGE_REMOTE_CHAINS has unknown chains: ${unknown.join(", ")} (known: ${REMOTE_CHAIN_KEYS.join(", ")})`);
  return [...new Set(keys as RemoteChainKey[])];
}

export function getBridgeConfigFromEnv(): BridgeConfig {
  const keys = remoteChainKeysFromEnv();
  const remoteChains = keys.map((key) => remoteChainFromEnv(key));
  const defaultKeyRaw = process.env.BRIDGE_DEFAULT_REMOTE_CHAIN?.trim();
  if (defaultKeyRaw && !keys.includes(defaultKeyRaw as RemoteChainKey)) {
    throw new Error(`BRIDGE_DEFAULT_REMOTE_CHAIN=${defaultKeyRaw} is not in BRIDGE_REMOTE_CHAINS`);
  }
  const defaultRemoteChainKey = (defaultKeyRaw as RemoteChainKey | undefined) ?? keys[0];
  const primary = remoteChains.find((chain) => chain.key === defaultRemoteChainKey) ?? remoteChains[0];

  return {
    remoteChains,
    defaultRemoteChainKey,
    ...singleChainFields(primary),
    minervaChainId: numberFromEnv("MINERVA_CHAIN_ID", defaultBridgeConfig.minervaChainId),
    minervaRpcUrl: stringFromEnv("MINERVA_RPC_URL", defaultBridgeConfig.minervaRpcUrl),
    minervaBridgeAddress: addressFromEnv("MINERVA_BRIDGE_ADDRESS", defaultBridgeConfig.minervaBridgeAddress),
    minervaNativeBridgeVault: addressFromEnv(
      "MINERVA_NATIVE_BRIDGE_VAULT",
      addressFromEnv("MINERVA_BRIDGE_ADDRESS", defaultBridgeConfig.minervaNativeBridgeVault),
    ),
    minervaMessageRegistry: addressFromEnv("MINERVA_MESSAGE_REGISTRY", defaultBridgeConfig.minervaMessageRegistry),
    minervaGuardianVerifier: addressFromEnv("MINERVA_GUARDIAN_VERIFIER", defaultBridgeConfig.minervaGuardianVerifier),
    confirmationsMinerva: numberFromEnv(
      "MINERVA_CONFIRMATIONS",
      numberFromEnv("CONFIRMATIONS_MINERVA", defaultBridgeConfig.confirmationsMinerva),
    ),
    bridgeFeeBps: numberFromEnv("BRIDGE_FEE_BPS", defaultBridgeConfig.bridgeFeeBps),
    refundDelaySeconds: numberFromEnv("BRIDGE_REFUND_DELAY_SECONDS", defaultBridgeConfig.refundDelaySeconds),
    expiryMarginSeconds: numberFromEnv("BRIDGE_EXPIRY_MARGIN_SECONDS", defaultBridgeConfig.expiryMarginSeconds),
    minBridgeAmountWei: stringFromEnv("MIN_BRIDGE_AMOUNT_WEI", defaultBridgeConfig.minBridgeAmountWei),
    withdrawalCooldownSeconds: numberFromEnv(
      "WITHDRAWAL_COOLDOWN_SECONDS",
      defaultBridgeConfig.withdrawalCooldownSeconds,
    ),
    epochLengthSeconds: numberFromEnv("EPOCH_LENGTH_SECONDS", defaultBridgeConfig.epochLengthSeconds),
    maxSingleReleaseMrvWei: stringFromEnv("MAX_SINGLE_RELEASE_MRV_WEI", defaultBridgeConfig.maxSingleReleaseMrvWei),
    dailyReleaseCapMrvWei: stringFromEnv("DAILY_RELEASE_CAP_MRV_WEI", defaultBridgeConfig.dailyReleaseCapMrvWei),
    relayerPollIntervalMs: numberFromEnv("RELAYER_POLL_INTERVAL_MS", defaultBridgeConfig.relayerPollIntervalMs),
    relayerMaxRetries: numberFromEnv("RELAYER_MAX_RETRIES", defaultBridgeConfig.relayerMaxRetries),
    guardianMode: guardianModeFromEnv(),
    minervaGuardianScheme: minervaGuardianSchemeFromEnv(),
    fastLane: {
      maxAmountWei: weiFromEnv("BRIDGE_FAST_LANE_MAX_MRV_WEI", defaultBridgeConfig.fastLane.maxAmountWei),
      maxExposureWei: weiFromEnv("BRIDGE_FAST_LANE_MAX_EXPOSURE_MRV_WEI", defaultBridgeConfig.fastLane.maxExposureWei),
      minervaConfirmations: numberFromEnv("BRIDGE_FAST_LANE_MINERVA_CONFIRMATIONS", defaultBridgeConfig.fastLane.minervaConfirmations),
      remoteConfirmations: numberFromEnv("BRIDGE_FAST_LANE_REMOTE_CONFIRMATIONS", defaultBridgeConfig.fastLane.remoteConfirmations),
    },
  };
}

export function feeBpsForUtilization(utilizationBps: number, tiers: readonly FeeTier[] = defaultDynamicFeeTiers): number {
  return tiers.reduce((selected, tier) => (utilizationBps >= tier.minUtilizationBps ? tier.feeBps : selected), tiers[0]?.feeBps ?? 0);
}

function minervaGuardianSchemeFromEnv(): MinervaGuardianScheme {
  const value = process.env.MINERVA_GUARDIAN_SCHEME ?? defaultBridgeConfig.minervaGuardianScheme;
  if (value === "ecdsa" || value === "mldsa65") return value;
  throw new Error("MINERVA_GUARDIAN_SCHEME must be ecdsa or mldsa65");
}

function guardianModeFromEnv(): BridgeConfig["guardianMode"] {
  const value = process.env.GUARDIAN_MODE ?? defaultBridgeConfig.guardianMode;
  if (value === "devnet_single" || value === "threshold") return value;
  throw new Error("GUARDIAN_MODE must be devnet_single or threshold");
}

function bigintFromNumberish(value: BridgeMessage["amount"] | BridgeMessage["nonce"]): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(value);
  return BigInt(value);
}

function normalizedAddress(value: HexAddress): HexAddress {
  return getAddress(value) as HexAddress;
}

export function hashBridgeMessage(message: BridgeMessage): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "address" },
        { type: "address" },
        { type: "address" },
        { type: "address" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "bytes32" },
      ],
      [
        BRIDGE_MESSAGE_DOMAIN,
        bigintFromNumberish(message.sourceChainId),
        bigintFromNumberish(message.destinationChainId),
        normalizedAddress(message.sourceAsset),
        normalizedAddress(message.destinationAsset),
        normalizedAddress(message.sender),
        normalizedAddress(message.recipient),
        bigintFromNumberish(message.amount),
        bigintFromNumberish(message.fee),
        bigintFromNumberish(message.nonce),
        bigintFromNumberish(message.deadline),
        message.sourceTxHash,
      ],
    ),
  );
}

/** The hash guardians sign to cancel a message: keccak256(abi.encode(CANCEL_DOMAIN, messageHash, destinationChainId)). */
export function cancelAttestationHash(messageHash: Hex, destinationChainId: number | bigint): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }],
      [BRIDGE_CANCEL_DOMAIN, messageHash, bigintFromNumberish(destinationChainId)],
    ),
  );
}

/** The hash guardians sign to settle an executed message: keccak256(abi.encode(EXECUTED_DOMAIN, messageHash, destinationChainId, lpPortion)). */
export function executedAttestationHash(messageHash: Hex, destinationChainId: number | bigint, lpPortion: bigint | string): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }, { type: "uint256" }],
      [BRIDGE_EXECUTED_DOMAIN, messageHash, bigintFromNumberish(destinationChainId), BigInt(lpPortion)],
    ),
  );
}

/** Guardian identity in MinervaPQGuardianVerifier: keccak256 of the 1952-byte ML-DSA-65 public key. */
export function pqGuardianKeyHash(publicKey: Hex): Hex {
  if (!/^0x[0-9a-fA-F]+$/.test(publicKey) || (publicKey.length - 2) / 2 !== ML_DSA_65_GUARDIAN_PUBLIC_KEY_BYTES) {
    throw new Error(`ML-DSA-65 guardian public key must be ${ML_DSA_65_GUARDIAN_PUBLIC_KEY_BYTES} bytes`);
  }
  return keccak256(publicKey);
}

/** One MinervaPQGuardianVerifier attestation: abi.encode(bytes32 keyHash, bytes signature). */
export function encodePQGuardianAttestation(keyHash: Hex, signature: Hex): Hex {
  if ((signature.length - 2) / 2 !== ML_DSA_65_GUARDIAN_SIGNATURE_BYTES) {
    throw new Error(`ML-DSA-65 guardian signature must be ${ML_DSA_65_GUARDIAN_SIGNATURE_BYTES} bytes`);
  }
  return encodeAbiParameters([{ type: "bytes32" }, { type: "bytes" }], [keyHash, signature]);
}

export function decodePQGuardianAttestation(attestation: Hex): { keyHash: Hex; signature: Hex } {
  const [keyHash, signature] = decodeAbiParameters([{ type: "bytes32" }, { type: "bytes" }], attestation);
  return { keyHash, signature };
}

export function quoteBridgeTransfer(params: {
  direction: BridgeDirection;
  amountWei: string | bigint;
  availableLiquidityWei: string | bigint;
  config?: BridgeConfig;
}) {
  const config = params.config ?? getBridgeConfigFromEnv();
  const remote = remoteChainForDirection(config, params.direction) ?? defaultRemoteChain(config);
  const amountIn = bigintFromNumberish(params.amountWei);
  const fee = (amountIn * BigInt(config.bridgeFeeBps)) / 10_000n;
  const amountOut = amountIn > fee ? amountIn - fee : 0n;
  const availableLiquidity = bigintFromNumberish(params.availableLiquidityWei);
  const liquidityBound = amountOut <= availableLiquidity;
  const capBound = BigInt(config.maxSingleReleaseMrvWei) === 0n || amountOut <= BigInt(config.maxSingleReleaseMrvWei);
  const outbound = isMinervaOutbound(params.direction);
  const fast = fastLaneEligible(config, amountOut, params.direction);

  return {
    direction: params.direction,
    remoteChainKey: remote.key,
    remoteChainId: remote.chainId,
    amountIn: amountIn.toString(),
    fee: fee.toString(),
    amountOut: amountOut.toString(),
    availableLiquidity: availableLiquidity.toString(),
    canBridge: amountOut >= BigInt(config.minBridgeAmountWei) && liquidityBound && capBound,
    /** `fast`: released on sequencer/one-block confirmation under the fast-lane cap; `final`: waits for full finality. */
    lane: fast ? ("fast" as const) : ("final" as const),
    fastLaneMaxAmountWei: config.fastLane.maxAmountWei,
    estimatedSourceConfirmations: fast
      ? fastLaneConfirmations(config, params.direction)
      : outbound
        ? config.confirmationsMinerva
        : confirmationsForQuote(remote.finality),
    estimatedTimeSeconds: fast
      ? fastLaneEstimateSeconds(config, params.direction, remote)
      : outbound
        ? config.confirmationsMinerva * MINERVA_BLOCK_TIME_SECONDS
        : remote.expectedFinalitySeconds,
  };
}
