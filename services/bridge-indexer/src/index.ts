import http from "node:http";
import {
  NATIVE_MRV_ASSET_ID,
  feeBpsForUtilization,
  getBridgeConfigFromEnv,
  quoteBridgeTransfer,
  sepoliaDeploymentAddresses,
  type BridgeDirection,
} from "@minerva-bridge/bridge-config";

const config = getBridgeConfigFromEnv();
const port = Number(process.env.BRIDGE_INDEXER_PORT ?? 18701);

export function bridgeLiquiditySnapshot() {
  const utilizationBps = 2500;
  const ethereumMRVAvailable = "2500000000000000000000000";
  return {
    ethereumMRVAvailable,
    sepoliaMRVAvailable: ethereumMRVAvailable,
    ethereumMRVReserved: "100000000000000000000000",
    ethereumMRVTotalDeposited: "3000000000000000000000000",
    nativeMRVAvailable: "1800000000000000000000000",
    utilizationBps,
    currentBridgeFeeBps: feeBpsForUtilization(utilizationBps),
    maxSingleTransfer: config.maxSingleReleaseMrvWei,
    dailyRemaining: config.dailyReleaseCapMrvWei,
    paused: false,
    model: "pure-liquidity-pool",
    nativeAssetId: NATIVE_MRV_ASSET_ID,
    noWMRV: true,
  };
}

export function userVaultSnapshot(address: string) {
  return {
    address,
    depositedMRV: "0",
    shares: "0",
    activeLiquidity: "0",
    pendingWithdrawal: "0",
    claimableETH: "0",
    currentEpochShare: "0",
  };
}

export function currentEpochSnapshot() {
  const now = Math.floor(Date.now() / 1000);
  return {
    id: 1,
    startTime: now - (now % config.epochLengthSeconds),
    endTime: now - (now % config.epochLengthSeconds) + config.epochLengthSeconds,
    ethDeposited: "0",
    finalized: false,
  };
}

export function bridgeConfigSnapshot() {
  return {
    chainIds: {
      sepolia: config.sepoliaChainId,
      minerva: config.minervaChainId,
    },
    assets: {
      sepoliaMRV: config.sepoliaMrvToken,
      nativeMRV: NATIVE_MRV_ASSET_ID,
    },
    sepolia: {
      mrvToken: sepoliaDeploymentAddresses.mrvToken,
      liquidityVault: config.sepoliaLiquidityVault,
      messageRegistry: config.sepoliaMessageRegistry,
      guardianManager: config.sepoliaGuardianManager,
      feeCollector: config.sepoliaFeeCollector,
      depositAdapter: config.sepoliaDepositAdapter,
    },
    minerva: {
      nativeBridgeVault: config.minervaNativeBridgeVault,
      messageRegistry: config.minervaMessageRegistry,
      guardianVerifier: config.minervaGuardianVerifier,
    },
    finality: {
      sepoliaConfirmations: config.confirmationsSepolia,
      minervaConfirmations: config.confirmationsMinerva,
    },
    fees: {
      bridgeFeeBps: config.bridgeFeeBps,
      minBridgeAmountWei: config.minBridgeAmountWei,
    },
    noWMRV: true,
  };
}

export function bridgeMessageSnapshot(messageHash: string) {
  return {
    messageHash,
    direction: "minerva_to_sepolia",
    sourceChainId: config.minervaChainId,
    destinationChainId: config.sepoliaChainId,
    sourceTxHash: null,
    destinationTxHash: null,
    sender: null,
    recipient: null,
    amount: "0",
    fee: "0",
    status: "Unknown",
    confirmations: 0,
    requiredConfirmations: config.confirmationsMinerva,
    refundable: false,
    timeline: [
      "Created",
      "Source transaction submitted",
      "Waiting for confirmations",
      "Observed by relayer",
      "Attested",
      "Submitted to destination",
      "Executed",
      "Completed",
    ],
  };
}

export function finalitySnapshot(chainId: number, txHash: string) {
  const requiredConfirmations =
    chainId === config.minervaChainId ? config.confirmationsMinerva : config.confirmationsSepolia;
  return {
    chainId,
    txHash,
    confirmations: 0,
    requiredConfirmations,
    finalized: false,
    reorgAware: true,
  };
}

function json(response: http.ServerResponse, status: number, payload: unknown) {
  response.writeHead(status, { "content-type": "application/json", "access-control-allow-origin": "*" });
  response.end(JSON.stringify(payload));
}

function route(pathname: string) {
  if (pathname === "/health") return { ok: true, service: "bridge-indexer", chainIds: { ethereum: config.ethereumChainId, minerva: config.minervaChainId } };
  if (pathname === "/bridge/config") return bridgeConfigSnapshot();
  if (pathname === "/bridge/liquidity") return bridgeLiquiditySnapshot();
  if (pathname === "/bridge/fees") return { baseFeeBps: config.bridgeFeeBps, dynamicTiers: "configured", currentFeeBps: bridgeLiquiditySnapshot().currentBridgeFeeBps };
  if (pathname === "/bridge/status") return { online: true, finality: { ethereum: config.confirmationsEthereum, minerva: config.confirmationsMinerva }, noWMRV: true };
  if (pathname.startsWith("/bridge/messages/")) return bridgeMessageSnapshot(pathname.split("/").pop() ?? "");
  if (pathname.startsWith("/bridge/finality/")) {
    const parts = pathname.split("/");
    return finalitySnapshot(Number(parts[3]), parts[4] ?? "");
  }
  if (pathname.startsWith("/bridge/user/")) return { address: pathname.split("/").pop(), transfers: [] };
  if (pathname.startsWith("/vault/user/")) return userVaultSnapshot(pathname.split("/").pop() ?? "");
  if (pathname.startsWith("/vault/rewards/")) return { address: pathname.split("/").pop(), claimableETH: "0", epochs: [] };
  if (pathname === "/epochs/current") return currentEpochSnapshot();
  if (pathname.startsWith("/epochs/")) return { ...currentEpochSnapshot(), id: Number(pathname.split("/").pop() ?? "1") };
  return undefined;
}

export function createServer() {
  return http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "127.0.0.1"}`);
    const payload = url.pathname === "/bridge/quote"
      ? quoteBridgeTransfer({
          direction: (url.searchParams.get("direction") ?? "minerva_to_sepolia") as BridgeDirection,
          amountWei: url.searchParams.get("amount") ?? "0",
          availableLiquidityWei: bridgeLiquiditySnapshot().sepoliaMRVAvailable,
          config,
        })
      : route(url.pathname);
    if (payload === undefined) {
      json(response, 404, { error: "not found" });
      return;
    }
    json(response, 200, payload);
  });
}

if (process.env.NODE_ENV !== "test") {
  createServer().listen(port, () => {
    console.log(`[minerva-bridge-indexer] listening on http://127.0.0.1:${port}`);
  });
}
