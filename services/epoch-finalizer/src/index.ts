import http from "node:http";
import { getBridgeConfigFromEnv } from "@minerva-bridge/bridge-config";

const config = getBridgeConfigFromEnv();
const port = Number(process.env.EPOCH_FINALIZER_PORT ?? 18703);

export function currentEpoch() {
  const now = Math.floor(Date.now() / 1000);
  const startTime = now - (now % config.epochLengthSeconds);
  return {
    id: 1,
    startTime,
    endTime: startTime + config.epochLengthSeconds,
    readyToFinalize: now >= startTime + config.epochLengthSeconds,
    finalizerMode: "keeper-shell",
  };
}

export function finalizerStatus() {
  return {
    ok: true,
    service: "epoch-finalizer",
    epochLengthSeconds: config.epochLengthSeconds,
    currentEpoch: currentEpoch(),
  };
}

export function createServer() {
  return http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "127.0.0.1"}`);
    if (url.pathname === "/health" || url.pathname === "/epochs/current") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(url.pathname === "/health" ? finalizerStatus() : currentEpoch()));
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "not found" }));
  });
}

if (process.env.NODE_ENV !== "test") {
  createServer().listen(port, () => {
    console.log(`[minerva-bridge-epoch-finalizer] listening on http://127.0.0.1:${port}`);
  });
}
