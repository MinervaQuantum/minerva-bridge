import http from "node:http";
import { describeFastLane, describeFinality, fastLaneEnabled, getBridgeConfigFromEnv } from "@minerva-bridge/bridge-config";

const config = getBridgeConfigFromEnv();
const port = Number(process.env.BRIDGE_MONITOR_PORT ?? 18702);

export function monitorStatus() {
  return {
    ok: true,
    service: "bridge-monitor",
    alertsEnabled: false,
    watchedSurfaces: [
      ...config.remoteChains.map((remote) => `${remote.key}-vault-liquidity`),
      "minerva-native-liquidity",
      "reserved-liquidity",
      "relayer-lag",
      "guardian-quorum",
      "source-chain-reorgs",
      // Orbit rollups: the sequencer feed can run far ahead of the finalized tag; alert when the gap grows.
      ...config.remoteChains.filter((remote) => remote.finality.kind === "finalized-tag").map((remote) => `${remote.key}-finality-lag`),
      // Fast-lane releases paid before full finality; the relayer reports the open exposure.
      ...(fastLaneEnabled(config) ? ["fast-lane-exposure"] : []),
      "refund-queue",
      "epoch-finalization",
    ],
    chainIds: {
      ethereum: config.ethereumChainId,
      minerva: config.minervaChainId,
      remotes: Object.fromEntries(config.remoteChains.map((remote) => [remote.key, remote.chainId])),
    },
    finality: {
      sepolia: config.confirmationsSepolia,
      minerva: config.confirmationsMinerva,
      remotes: Object.fromEntries(config.remoteChains.map((remote) => [remote.key, describeFinality(remote.finality)])),
      fastLane: describeFastLane(config),
    },
  };
}

export function createServer() {
  return http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "127.0.0.1"}`);
    if (url.pathname === "/health" || url.pathname === "/bridge/status") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(monitorStatus()));
      return;
    }
    if (url.pathname === "/metrics") {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("minerva_bridge_monitor_up 1\nminerva_bridge_monitor_active_alerts 0\n");
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "not found" }));
  });
}

if (process.env.NODE_ENV !== "test") {
  createServer().listen(port, () => {
    console.log(`[minerva-bridge-monitor] listening on http://127.0.0.1:${port}`);
  });
}
