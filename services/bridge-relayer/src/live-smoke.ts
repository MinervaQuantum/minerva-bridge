import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

function loadEnvFile(filePath: string) {
  if (!existsSync(filePath)) return;
  for (const rawLine of readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}

loadEnvFile(resolve("../../.env.testnet"));
loadEnvFile(resolve("../../.env.testnet.local"));

async function main() {
  const [{ createRelayerStore }, { refreshBridgeMessageReadiness, scanBridgeEvents }] = await Promise.all([
    import("./index.js"),
    import("./live.js"),
  ]);
  const store = createRelayerStore();
  const scans = await scanBridgeEvents(store);
  await refreshBridgeMessageReadiness(store);
  console.log(
    JSON.stringify(
      {
        ok: true,
        scans,
        messages: store.messages.size,
        heads: Array.from(store.chainHeads.entries()),
      },
      null,
      2,
    ),
  );
}

main().catch((error) => {
  console.error(`[minerva-bridge-relayer-smoke] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
