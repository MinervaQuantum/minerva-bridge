import {
  defaultBridgeConfig,
  quoteBridgeTransfer,
  type BridgeDirection,
  type BridgeMessageStatus,
  type FinalityRule,
  type RemoteChainKey,
} from "@minerva-bridge/bridge-config";

const API_BASE =
  process.env.NEXT_PUBLIC_BRIDGE_API_URL?.trim() || "http://127.0.0.1:18701";

export type LiquiditySnapshot = {
  ethereumMRVAvailable: string;
  sepoliaMRVAvailable: string;
  /** Available ERC-20 MRV per remote chain key (indexer >= remote-chain support). */
  remoteMRVAvailable?: Partial<Record<RemoteChainKey, string>>;
  ethereumMRVReserved: string;
  ethereumMRVTotalDeposited: string;
  nativeMRVAvailable: string;
  utilizationBps: number;
  currentBridgeFeeBps: number;
  maxSingleTransfer: string;
  dailyRemaining: string;
  paused: boolean;
  model: string;
  noWMRV: boolean;
};

export type Quote = {
  direction: BridgeDirection;
  amountIn: string;
  fee: string;
  amountOut: string;
  availableLiquidity: string;
  canBridge: boolean;
  /** `fast` under the fast-lane cap (released on block inclusion), `final` after full finality. */
  lane?: "fast" | "final";
  fastLaneMaxAmountWei?: string;
  estimatedSourceConfirmations: number;
  estimatedTimeSeconds: number;
};

/** The relayer's fast lane as the indexer and relayer publish it. */
export type PublicFastLane = {
  enabled: boolean;
  /** False when only releases to Minerva take the fast lane (services from 2026-12-06). */
  minervaOutbound?: boolean;
  maxAmountWei: string;
  maxExposureWei: string;
  minervaConfirmations: number;
  remoteConfirmations: number;
  rule: string;
};

/** A remote chain as the indexer publishes it (`/bridge/config` and `/bridge/chains`). */
export type PublicRemoteChain = {
  key: RemoteChainKey;
  name: string;
  chainId: number;
  testnet: boolean;
  rollup: { stack: "arbitrum-orbit"; parentChainId: number; parentName: string } | null;
  explorerUrl: string;
  directions: { outbound: BridgeDirection; inbound: BridgeDirection };
  finality: {
    rule: FinalityRule;
    description: string;
    confirmations: number;
    expectedSeconds: number;
    /** Fast-lane estimates per direction (indexer >= fast-lane support). */
    fastSeconds?: { inbound: number; outbound: number };
  };
  blockTimeSeconds: number;
  contracts: {
    mrvToken: `0x${string}`;
    liquidityVault: `0x${string}`;
    messageRegistry: `0x${string}`;
    guardianManager: `0x${string}`;
    feeCollector: `0x${string}`;
    depositAdapter: `0x${string}`;
    rewardDistributor: `0x${string}`;
  };
  depositEvent: "SepoliaMRVBridgeDeposit" | "MRVBridgeDeposit";
  deployed: boolean;
  verifiedOn: string | null;
};

export type PublicBridgeConfig = {
  chainIds: {
    sepolia: number;
    minerva: number;
  };
  defaultRemoteChain?: RemoteChainKey;
  remoteChains?: PublicRemoteChain[];
  assets: {
    sepoliaMRV: `0x${string}`;
    nativeMRV: `0x${string}`;
  };
  sepolia: {
    mrvToken: `0x${string}`;
    liquidityVault: `0x${string}`;
    messageRegistry: `0x${string}`;
    guardianManager: `0x${string}`;
    feeCollector: `0x${string}`;
    depositAdapter: `0x${string}`;
  };
  minerva: {
    nativeBridgeVault: `0x${string}`;
    messageRegistry: `0x${string}`;
    guardianVerifier: `0x${string}`;
  };
  finality: {
    sepoliaConfirmations: number;
    minervaConfirmations: number;
    fastLane?: PublicFastLane;
  };
  fees: {
    bridgeFeeBps: number;
    minBridgeAmountWei: string;
  };
  noWMRV: boolean;
};

const RELAYER_BASE =
  process.env.NEXT_PUBLIC_BRIDGE_RELAYER_URL?.trim() || "http://127.0.0.1:18700";

/** A message as the relayer tracks it (`BridgeMessageRecord`); `Unknown` means the relayer has not observed it. */
export type RelayerMessage = {
  messageHash: `0x${string}`;
  status: BridgeMessageStatus | "Unknown";
  direction?: BridgeDirection;
  sourceChainId?: number;
  destinationChainId?: number;
  sourceTxHash?: `0x${string}`;
  sourceBlockNumber?: number;
  sourceFinalized?: boolean;
  sender?: `0x${string}`;
  recipient?: `0x${string}`;
  amount?: string;
  fee?: string;
  nonce?: string;
  deadline?: number;
  attempts?: number;
  destinationTxHash?: `0x${string}`;
  sourceConfirmTxHash?: `0x${string}`;
  expiryTxHash?: `0x${string}`;
  cancelTxHash?: `0x${string}`;
  error?: string;
  firstObservedAt?: string;
  updatedAt?: string;
};

export type RelayerChainHead = { latestBlock: number; finalizedBlock?: number };

export type RelayerStatus = {
  ok?: boolean;
  mode?: string;
  guardianMode?: string;
  guardianScheme?: string;
  pendingMessages?: number;
  storedMessages?: number;
  remoteChains?: Array<{ key: RemoteChainKey; name: string; chainId: number; deployed: boolean; finality: string; head: RelayerChainHead | null }>;
  [key: string]: unknown;
};

/** Source-chain heads as the relayer last saw them; `finalizedBlock` is -1 until the finalized tag is known. */
export type RelayerFinality = { chainId: number; txHash: string; latestBlock: number; finalizedBlock: number };

async function getJson<T>(path: string, signal?: AbortSignal, base: string = API_BASE): Promise<T | null> {
  try {
    const res = await fetch(`${base}${path}`, { signal, cache: "no-store" });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export function fetchRelayerStatus(signal?: AbortSignal) {
  return getJson<RelayerStatus>("/bridge/status", signal, RELAYER_BASE);
}

export function fetchRelayerMessage(messageHash: `0x${string}`, signal?: AbortSignal) {
  return getJson<RelayerMessage>(`/bridge/messages/${messageHash}`, signal, RELAYER_BASE);
}

export function fetchRelayerFinality(chainId: number, txHash: `0x${string}`, signal?: AbortSignal) {
  return getJson<RelayerFinality>(`/bridge/finality/${chainId}/${txHash}`, signal, RELAYER_BASE);
}

export function fetchBridgeConfig(signal?: AbortSignal) {
  return getJson<PublicBridgeConfig>("/bridge/config", signal);
}

export function fetchLiquidity(signal?: AbortSignal) {
  return getJson<LiquiditySnapshot>("/bridge/liquidity", signal);
}

export function fetchStatus(signal?: AbortSignal) {
  return getJson<{ online: boolean; noWMRV: boolean }>("/bridge/status", signal);
}

/**
 * Quote the transfer. Tries the indexer's /bridge/quote; on failure computes
 * locally with the same `quoteBridgeTransfer` the indexer uses, against a
 * supplied available-liquidity figure.
 */
export async function fetchQuote(
  direction: BridgeDirection,
  amountWei: bigint,
  availableLiquidityWei: string,
  signal?: AbortSignal,
): Promise<Quote> {
  const remote = await getJson<Quote>(
    `/bridge/quote?direction=${direction}&amount=${amountWei.toString()}`,
    signal,
  );
  if (remote) return remote;
  return quoteBridgeTransfer({
    direction,
    amountWei,
    availableLiquidityWei,
    config: defaultBridgeConfig,
  }) as Quote;
}
