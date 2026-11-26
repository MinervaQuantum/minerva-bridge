import { encodeAbiParameters, getAddress, keccak256, type Hex } from "viem";

export type HexAddress = `0x${string}`;

export type BridgeDirection = "minerva_to_sepolia" | "sepolia_to_minerva";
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
}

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

export const defaultDynamicFeeTiers: FeeTier[] = [
  { minUtilizationBps: 0, feeBps: 20 },
  { minUtilizationBps: 3000, feeBps: 40 },
  { minUtilizationBps: 6000, feeBps: 75 },
  { minUtilizationBps: 8000, feeBps: 125 },
  { minUtilizationBps: 9000, feeBps: 200 },
];

export const defaultBridgeConfig: BridgeConfig = {
  ethereumChainId: 11155111,
  sepoliaChainId: 11155111,
  minervaChainId: 77137,
  ethereumRpcUrl: "http://127.0.0.1:8545",
  sepoliaRpcUrl: "http://127.0.0.1:8545",
  minervaRpcUrl: "http://127.0.0.1:8545",
  ethereumMrvAddress: sepoliaDeploymentAddresses.mrvToken,
  sepoliaMrvToken: sepoliaDeploymentAddresses.mrvToken,
  minervaBridgeAddress: minervaNativeBridgeDeploymentAddresses.nativeBridgeVault,
  minervaNativeBridgeVault: minervaNativeBridgeDeploymentAddresses.nativeBridgeVault,
  minervaMessageRegistry: minervaNativeBridgeDeploymentAddresses.messageRegistry,
  minervaGuardianVerifier: minervaNativeBridgeDeploymentAddresses.guardianVerifier,
  sepoliaDepositAdapter: sepoliaDeploymentAddresses.depositAdapter,
  ethereumVaultAddress: sepoliaDeploymentAddresses.liquidityVault,
  sepoliaLiquidityVault: sepoliaDeploymentAddresses.liquidityVault,
  sepoliaMessageRegistry: sepoliaDeploymentAddresses.messageRegistry,
  sepoliaGuardianManager: sepoliaDeploymentAddresses.guardianManager,
  sepoliaFeeCollector: sepoliaDeploymentAddresses.feeCollector,
  rewardDistributorAddress: sepoliaDeploymentAddresses.rewardDistributor,
  confirmationsEthereum: 32,
  confirmationsSepolia: 32,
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
};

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

function addressFromEnv(name: string, fallback: HexAddress): HexAddress {
  const value = process.env[name] || fallback;
  if (!/^0x[0-9a-fA-F]{40}$/.test(value)) throw new Error(`${name} must be a 0x Ethereum address`);
  return value as HexAddress;
}

export function getBridgeConfigFromEnv(): BridgeConfig {
  const ethereumRpcUrl = stringFromEnv("ETHEREUM_RPC_URL", defaultBridgeConfig.ethereumRpcUrl);
  const sepoliaRpcUrl = stringFromEnv("SEPOLIA_RPC_URL", ethereumRpcUrl);
  const ethereumMrvAddress = addressFromEnv("ETHEREUM_MRV_ADDRESS", defaultBridgeConfig.ethereumMrvAddress);
  const sepoliaMrvToken = addressFromEnv("SEPOLIA_MRV_TOKEN", ethereumMrvAddress);
  const ethereumVaultAddress = addressFromEnv("ETHEREUM_VAULT_ADDRESS", defaultBridgeConfig.ethereumVaultAddress);
  const sepoliaLiquidityVault = addressFromEnv("SEPOLIA_LIQUIDITY_VAULT", ethereumVaultAddress);
  const rewardDistributorAddress = addressFromEnv("REWARD_DISTRIBUTOR_ADDRESS", defaultBridgeConfig.rewardDistributorAddress);
  const confirmationsEthereum = numberFromEnv("CONFIRMATIONS_ETHEREUM", defaultBridgeConfig.confirmationsEthereum);

  return {
    ethereumChainId: numberFromEnv("ETHEREUM_CHAIN_ID", defaultBridgeConfig.ethereumChainId),
    sepoliaChainId: numberFromEnv("SEPOLIA_CHAIN_ID", defaultBridgeConfig.sepoliaChainId),
    minervaChainId: numberFromEnv("MINERVA_CHAIN_ID", defaultBridgeConfig.minervaChainId),
    ethereumRpcUrl,
    sepoliaRpcUrl,
    minervaRpcUrl: stringFromEnv("MINERVA_RPC_URL", defaultBridgeConfig.minervaRpcUrl),
    ethereumMrvAddress,
    sepoliaMrvToken,
    minervaBridgeAddress: addressFromEnv("MINERVA_BRIDGE_ADDRESS", defaultBridgeConfig.minervaBridgeAddress),
    minervaNativeBridgeVault: addressFromEnv(
      "MINERVA_NATIVE_BRIDGE_VAULT",
      addressFromEnv("MINERVA_BRIDGE_ADDRESS", defaultBridgeConfig.minervaNativeBridgeVault),
    ),
    minervaMessageRegistry: addressFromEnv("MINERVA_MESSAGE_REGISTRY", defaultBridgeConfig.minervaMessageRegistry),
    minervaGuardianVerifier: addressFromEnv("MINERVA_GUARDIAN_VERIFIER", defaultBridgeConfig.minervaGuardianVerifier),
    sepoliaDepositAdapter: addressFromEnv("SEPOLIA_DEPOSIT_ADAPTER", defaultBridgeConfig.sepoliaDepositAdapter),
    ethereumVaultAddress,
    sepoliaLiquidityVault,
    sepoliaMessageRegistry: addressFromEnv("SEPOLIA_MESSAGE_REGISTRY", defaultBridgeConfig.sepoliaMessageRegistry),
    sepoliaGuardianManager: addressFromEnv("SEPOLIA_GUARDIAN_MANAGER", defaultBridgeConfig.sepoliaGuardianManager),
    sepoliaFeeCollector: addressFromEnv("SEPOLIA_FEE_COLLECTOR", defaultBridgeConfig.sepoliaFeeCollector),
    rewardDistributorAddress,
    confirmationsEthereum,
    confirmationsSepolia: numberFromEnv("SEPOLIA_CONFIRMATIONS", confirmationsEthereum),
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
  };
}

export function feeBpsForUtilization(utilizationBps: number, tiers: readonly FeeTier[] = defaultDynamicFeeTiers): number {
  return tiers.reduce((selected, tier) => (utilizationBps >= tier.minUtilizationBps ? tier.feeBps : selected), tiers[0]?.feeBps ?? 0);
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

export function quoteBridgeTransfer(params: {
  direction: BridgeDirection;
  amountWei: string | bigint;
  availableLiquidityWei: string | bigint;
  config?: BridgeConfig;
}) {
  const config = params.config ?? getBridgeConfigFromEnv();
  const amountIn = bigintFromNumberish(params.amountWei);
  const fee = (amountIn * BigInt(config.bridgeFeeBps)) / 10_000n;
  const amountOut = amountIn > fee ? amountIn - fee : 0n;
  const availableLiquidity = bigintFromNumberish(params.availableLiquidityWei);
  const liquidityBound = amountOut <= availableLiquidity;
  const capBound = BigInt(config.maxSingleReleaseMrvWei) === 0n || amountOut <= BigInt(config.maxSingleReleaseMrvWei);

  return {
    direction: params.direction,
    amountIn: amountIn.toString(),
    fee: fee.toString(),
    amountOut: amountOut.toString(),
    availableLiquidity: availableLiquidity.toString(),
    canBridge: amountOut >= BigInt(config.minBridgeAmountWei) && liquidityBound && capBound,
    estimatedSourceConfirmations:
      params.direction === "minerva_to_sepolia" ? config.confirmationsMinerva : config.confirmationsSepolia,
    estimatedTimeSeconds:
      params.direction === "minerva_to_sepolia"
        ? config.confirmationsMinerva * 12
        : config.confirmationsSepolia * 12,
  };
}
