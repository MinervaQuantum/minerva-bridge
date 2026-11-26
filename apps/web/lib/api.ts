import {
  defaultBridgeConfig,
  quoteBridgeTransfer,
  type BridgeDirection,
  type BridgeMessageStatus,
} from "@minerva-bridge/bridge-config";

const API_BASE =
  process.env.NEXT_PUBLIC_BRIDGE_API_URL?.trim() || "http://127.0.0.1:18701";

export type LiquiditySnapshot = {
  ethereumMRVAvailable: string;
  sepoliaMRVAvailable: string;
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
  estimatedSourceConfirmations: number;
  estimatedTimeSeconds: number;
};

export type PublicBridgeConfig = {
  chainIds: {
    sepolia: number;
    minerva: number;
  };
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
  };
  fees: {
    bridgeFeeBps: number;
    minBridgeAmountWei: string;
  };
  noWMRV: boolean;
};

const RELAYER_BASE =
  process.env.NEXT_PUBLIC_BRIDGE_RELAYER_URL?.trim() || "http://127.0.0.1:18700";

/** A message as the relayer tracks it; statuses include Expired, Cancelled, Refundable and Refunded. */
export type RelayerMessage = {
  messageHash: `0x${string}`;
  status: BridgeMessageStatus | "Unknown";
  direction?: BridgeDirection;
  sourceTxHash?: `0x${string}`;
  destinationTxHash?: `0x${string}`;
  deadline?: number;
  attempts?: number;
  error?: string;
};

export type RelayerStatus = {
  online?: boolean;
  pendingMessages?: number;
  [key: string]: unknown;
};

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
