import http from "node:http";
import {
  NATIVE_MRV_ASSET_ID,
  confirmationsForQuote,
  describeFastLane,
  fastLaneEstimateSeconds,
  defaultRemoteChain,
  describeFinality,
  feeBpsForUtilization,
  getBridgeConfigFromEnv,
  inboundDirection,
  isMinervaOutbound,
  outboundDirection,
  quoteBridgeTransfer,
  remoteChainById,
  remoteChainForDirection,
  type BridgeDirection,
  type RemoteChainConfig,
} from "@minerva-bridge/bridge-config";

const config = getBridgeConfigFromEnv();
const port = Number(process.env.BRIDGE_INDEXER_PORT ?? 18701);

export function bridgeLiquiditySnapshot() {
  const utilizationBps = 2500;
  const ethereumMRVAvailable = "2500000000000000000000000";
  return {
    ethereumMRVAvailable,
    sepoliaMRVAvailable: ethereumMRVAvailable,
    remoteMRVAvailable: Object.fromEntries(config.remoteChains.map((remote) => [remote.key, remote.deployed ? ethereumMRVAvailable : "0"])),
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

/** Public view of a remote chain: everything a wallet or front end needs, no RPC secrets. */
export function remoteChainSnapshot(remote: RemoteChainConfig) {
  return {
    key: remote.key,
    name: remote.name,
    chainId: remote.chainId,
    testnet: remote.testnet,
    rollup: remote.rollup ?? null,
    explorerUrl: remote.explorerUrl,
    directions: { outbound: outboundDirection(remote), inbound: inboundDirection(remote) },
    finality: {
      rule: remote.finality,
      description: describeFinality(remote.finality),
      confirmations: confirmationsForQuote(remote.finality),
      expectedSeconds: remote.expectedFinalitySeconds,
      /** Fast-lane estimates per direction, for releases under `fastLane.maxAmountWei`. */
      fastSeconds: {
        inbound: fastLaneEstimateSeconds(config, inboundDirection(remote), remote),
        outbound: fastLaneEstimateSeconds(config, outboundDirection(remote), remote),
      },
    },
    blockTimeSeconds: remote.blockTimeSeconds,
    contracts: {
      mrvToken: remote.mrvToken,
      liquidityVault: remote.liquidityVault,
      messageRegistry: remote.messageRegistry,
      guardianManager: remote.guardianManager,
      feeCollector: remote.feeCollector,
      depositAdapter: remote.depositAdapter,
      rewardDistributor: remote.rewardDistributor,
    },
    depositEvent: remote.depositEvent,
    deployed: remote.deployed,
    verifiedOn: remote.verifiedOn ?? null,
  };
}

export function bridgeConfigSnapshot() {
  const primary = defaultRemoteChain(config);
  return {
    chainIds: {
      sepolia: primary.chainId,
      minerva: config.minervaChainId,
    },
    assets: {
      sepoliaMRV: primary.mrvToken,
      nativeMRV: NATIVE_MRV_ASSET_ID,
    },
    // Single-chain view kept for existing clients; it describes the default remote chain.
    sepolia: {
      mrvToken: primary.mrvToken,
      liquidityVault: primary.liquidityVault,
      messageRegistry: primary.messageRegistry,
      guardianManager: primary.guardianManager,
      feeCollector: primary.feeCollector,
      depositAdapter: primary.depositAdapter,
    },
    minerva: {
      nativeBridgeVault: config.minervaNativeBridgeVault,
      messageRegistry: config.minervaMessageRegistry,
      guardianVerifier: config.minervaGuardianVerifier,
      guardianScheme: config.minervaGuardianScheme === "mldsa65" ? "ML-DSA-65" : "ECDSA-secp256k1",
    },
    finality: {
      sepoliaConfirmations: confirmationsForQuote(primary.finality),
      minervaConfirmations: config.confirmationsMinerva,
      fastLane: describeFastLane(config),
    },
    fees: {
      bridgeFeeBps: config.bridgeFeeBps,
      minBridgeAmountWei: config.minBridgeAmountWei,
    },
    defaultRemoteChain: primary.key,
    remoteChains: config.remoteChains.map(remoteChainSnapshot),
    noWMRV: true,
  };
}

export function bridgeMessageSnapshot(messageHash: string) {
  const primary = defaultRemoteChain(config);
  return {
    messageHash,
    direction: outboundDirection(primary),
    sourceChainId: config.minervaChainId,
    destinationChainId: primary.chainId,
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
  const remote = remoteChainById(config, chainId);
  const requiredConfirmations =
    chainId === config.minervaChainId
      ? config.confirmationsMinerva
      : confirmationsForQuote((remote ?? defaultRemoteChain(config)).finality);
  return {
    chainId,
    txHash,
    confirmations: 0,
    requiredConfirmations,
    finalityRule: remote ? describeFinality(remote.finality) : `${config.confirmationsMinerva} Minerva confirmations`,
    finalized: false,
    reorgAware: true,
  };
}

function json(response: http.ServerResponse, status: number, payload: unknown) {
  response.writeHead(status, { "content-type": "application/json", "access-control-allow-origin": "*" });
  response.end(JSON.stringify(payload));
}

function route(pathname: string) {
  if (pathname === "/health") {
    return {
      ok: true,
      service: "bridge-indexer",
      chainIds: { ethereum: config.ethereumChainId, minerva: config.minervaChainId, remotes: config.remoteChains.map((remote) => remote.chainId) },
    };
  }
  if (pathname === "/bridge/config") return bridgeConfigSnapshot();
  if (pathname === "/bridge/chains") return { minervaChainId: config.minervaChainId, defaultRemoteChain: config.defaultRemoteChainKey, remoteChains: config.remoteChains.map(remoteChainSnapshot) };
  if (pathname === "/bridge/liquidity") return bridgeLiquiditySnapshot();
  if (pathname === "/bridge/fees") return { baseFeeBps: config.bridgeFeeBps, dynamicTiers: "configured", currentFeeBps: bridgeLiquiditySnapshot().currentBridgeFeeBps };
  if (pathname === "/bridge/status") {
    return {
      online: true,
      finality: {
        ethereum: config.confirmationsEthereum,
        minerva: config.confirmationsMinerva,
        remotes: Object.fromEntries(config.remoteChains.map((remote) => [remote.key, describeFinality(remote.finality)])),
      },
      noWMRV: true,
    };
  }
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

function quote(url: URL) {
  const direction = (url.searchParams.get("direction") ?? outboundDirection(defaultRemoteChain(config))) as BridgeDirection;
  const remote = remoteChainForDirection(config, direction);
  if (!remote) return { error: `unknown direction ${direction}`, directions: config.remoteChains.flatMap((chain) => [outboundDirection(chain), inboundDirection(chain)]) };
  const liquidity = bridgeLiquiditySnapshot();
  const availableLiquidityWei = isMinervaOutbound(direction)
    ? liquidity.remoteMRVAvailable[remote.key] ?? "0"
    : liquidity.nativeMRVAvailable;
  return quoteBridgeTransfer({ direction, amountWei: url.searchParams.get("amount") ?? "0", availableLiquidityWei, config });
}

export function createServer() {
  return http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "127.0.0.1"}`);
    const payload = url.pathname === "/bridge/quote" ? quote(url) : route(url.pathname);
    if (payload === undefined) {
      json(response, 404, { error: "not found" });
      return;
    }
    json(response, "error" in (payload as object) ? 400 : 200, payload);
  });
}

if (process.env.NODE_ENV !== "test") {
  createServer().listen(port, () => {
    console.log(`[minerva-bridge-indexer] listening on http://127.0.0.1:${port}`);
  });
}
