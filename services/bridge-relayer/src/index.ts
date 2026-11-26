import http from "node:http";
import {
  getBridgeConfigFromEnv,
  type BridgeConfig,
  type BridgeDirection,
  type BridgeMessageStatus,
} from "@minerva-bridge/bridge-config";
import type { ObservedBridgeEvent } from "./events.js";
import { loadConfiguredRelayerStore, loadRelayerStore, saveConfiguredRelayerStore } from "./persistence.js";

const config = getBridgeConfigFromEnv();
const port = Number(process.env.BRIDGE_RELAYER_PORT ?? 18700);
const stateFile = process.env.RELAYER_STATE_FILE ?? "data/bridge-relayer/state.json";
const relayerMode = process.env.RELAYER_MODE === "execute" ? "execute" : "dry-run";

export interface BridgeMessageRecord {
  messageHash: string;
  direction: BridgeDirection;
  sourceChainId: number;
  destinationChainId: number;
  sourceTxHash: string;
  encodedSourceTxHash: string;
  sourceBlockHash?: string;
  sourceBlockNumber: number;
  sourceLogIndex?: number;
  sourceFinalized: boolean;
  sender: string;
  recipient: string;
  amount: string;
  fee: string;
  nonce: string;
  deadline: number;
  status: BridgeMessageStatus;
  attempts: number;
  destinationTxHash?: string;
  /// Source-side settlement of an executed transfer (confirmOutboundExecuted / confirmDepositExecuted).
  sourceConfirmTxHash?: string;
  /// Destination-side expiry record (markInboundExpired).
  expiryTxHash?: string;
  /// Source-side guardian-attested cancellation (cancelOutbound / cancelDeposit); the user may then refund.
  cancelTxHash?: string;
  error?: string;
  firstObservedAt: string;
  updatedAt: string;
}

export interface ScannerCursor {
  chainId: number;
  address: string;
  lastScannedBlock: number;
}

export interface RelayerStore {
  messages: Map<string, BridgeMessageRecord>;
  chainHeads: Map<number, { latestBlock: number; finalizedBlock: number }>;
  scannerCursors: Map<string, ScannerCursor>;
}

export function createRelayerStore(): RelayerStore {
  return { messages: new Map(), chainHeads: new Map(), scannerCursors: new Map() };
}

export const relayerStore = loadRelayerStore(stateFile, createRelayerStore());

export function requiredConfirmations(direction: BridgeDirection, bridgeConfig: BridgeConfig = config): number {
  return direction === "minerva_to_sepolia" ? bridgeConfig.confirmationsMinerva : bridgeConfig.confirmationsSepolia;
}

export function confirmationCount(latestBlock: number, sourceBlockNumber: number): number {
  return Math.max(0, latestBlock - sourceBlockNumber + 1);
}

export function observeBridgeMessage(
  store: RelayerStore,
  record: Omit<BridgeMessageRecord, "sourceFinalized" | "status" | "attempts" | "firstObservedAt" | "updatedAt"> &
    Partial<Pick<BridgeMessageRecord, "firstObservedAt" | "updatedAt">>,
) {
  const existing = store.messages.get(record.messageHash);
  if (existing) return existing;
  const now = new Date().toISOString();
  const next: BridgeMessageRecord = {
    ...record,
    sourceFinalized: false,
    status: "Observed",
    attempts: 0,
    firstObservedAt: record.firstObservedAt || now,
    updatedAt: record.updatedAt || now,
  };
  store.messages.set(next.messageHash, next);
  return next;
}

export function observeBridgeEvent(store: RelayerStore, event: ObservedBridgeEvent): BridgeMessageRecord {
  return observeBridgeMessage(store, {
    messageHash: event.messageHash,
    direction: event.direction,
    sourceChainId: Number(event.message.sourceChainId),
    destinationChainId: Number(event.message.destinationChainId),
    sourceTxHash: event.sourceTxHash,
    encodedSourceTxHash: event.message.sourceTxHash,
    sourceBlockHash: event.sourceBlockHash,
    sourceBlockNumber: event.sourceBlockNumber,
    sourceLogIndex: event.sourceLogIndex,
    sender: event.message.sender,
    recipient: event.message.recipient,
    amount: event.message.amount.toString(),
    fee: event.message.fee.toString(),
    nonce: event.message.nonce.toString(),
    deadline: Number(event.message.deadline),
    firstObservedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
}

export function updateChainHead(store: RelayerStore, chainId: number, latestBlock: number, confirmations: number) {
  store.chainHeads.set(chainId, {
    latestBlock,
    finalizedBlock: Math.max(0, latestBlock - confirmations),
  });
}

export function refreshFinality(
  record: BridgeMessageRecord,
  latestBlock: number,
  bridgeConfig: BridgeConfig = config,
): BridgeMessageRecord {
  const confirmations = confirmationCount(latestBlock, record.sourceBlockNumber);
  if (confirmations >= requiredConfirmations(record.direction, bridgeConfig)) {
    record.sourceFinalized = true;
    if (record.status === "Observed" || record.status === "WaitingFinality") record.status = "Attested";
  } else if (record.status === "Observed") {
    record.status = "WaitingFinality";
  }
  record.updatedAt = new Date().toISOString();
  return record;
}

export function classifyLiquidity(
  record: BridgeMessageRecord,
  availableLiquidityWei: string,
  bridgeConfig: BridgeConfig = config,
): BridgeMessageRecord {
  if (!record.sourceFinalized) return record;
  const amount = BigInt(record.amount);
  const availableLiquidity = BigInt(availableLiquidityWei);
  const cap = BigInt(bridgeConfig.maxSingleReleaseMrvWei);
  const canRelease = amount <= availableLiquidity && (cap === 0n || amount <= cap);
  record.status = canRelease ? "ReadyToSubmit" : "PendingLiquidity";
  if (!canRelease) record.error = "insufficient destination bridge liquidity";
  else delete record.error;
  record.updatedAt = new Date().toISOString();
  return record;
}

export function markDestinationSubmitted(record: BridgeMessageRecord, txHash: string): BridgeMessageRecord {
  record.destinationTxHash = txHash;
  record.status = "Submitted";
  record.attempts++;
  record.updatedAt = new Date().toISOString();
  return record;
}

export function markExecuted(record: BridgeMessageRecord): BridgeMessageRecord {
  record.status = "Executed";
  delete record.error;
  record.updatedAt = new Date().toISOString();
  return record;
}

export function markSourceConfirmed(record: BridgeMessageRecord, txHash?: string): BridgeMessageRecord {
  if (txHash) record.sourceConfirmTxHash = txHash;
  else if (!record.sourceConfirmTxHash) record.sourceConfirmTxHash = "already-confirmed";
  record.updatedAt = new Date().toISOString();
  return record;
}

export function markExpired(record: BridgeMessageRecord, txHash?: string): BridgeMessageRecord {
  record.status = "Expired";
  if (txHash) record.expiryTxHash = txHash;
  delete record.error;
  record.updatedAt = new Date().toISOString();
  return record;
}

export function markCancelled(record: BridgeMessageRecord, txHash?: string): BridgeMessageRecord {
  record.status = "Cancelled";
  if (txHash) record.cancelTxHash = txHash;
  delete record.error;
  record.updatedAt = new Date().toISOString();
  return record;
}

/// Terminal states: nothing further happens to the message on either chain.
export function isTerminalStatus(status: BridgeMessageStatus): boolean {
  return status === "Executed" || status === "Refunded" || status === "Cancelled" || status === "Reorged";
}

export function markReorged(record: BridgeMessageRecord): BridgeMessageRecord {
  record.status = "Reorged";
  record.sourceFinalized = false;
  record.error = "source event disappeared before finality";
  record.updatedAt = new Date().toISOString();
  return record;
}

export function markFailed(record: BridgeMessageRecord, error: string): BridgeMessageRecord {
  record.status = "Failed";
  record.error = error;
  record.attempts++;
  record.updatedAt = new Date().toISOString();
  return record;
}

export function scannerCursorKey(chainId: number, address: string, eventName: string): string {
  return `${chainId}:${address.toLowerCase()}:${eventName}`;
}

export function updateScannerCursor(
  store: RelayerStore,
  chainId: number,
  address: string,
  eventName: string,
  lastScannedBlock: number,
): ScannerCursor {
  const cursor = { chainId, address, lastScannedBlock };
  store.scannerCursors.set(scannerCursorKey(chainId, address, eventName), cursor);
  return cursor;
}

export function relayerStatus() {
  return {
    ok: true,
    service: "bridge-relayer",
    mode: relayerMode,
    directions: ["minerva-to-ethereum", "ethereum-to-minerva"],
    finality: {
      sepoliaConfirmations: config.confirmationsSepolia,
      minervaConfirmations: config.confirmationsMinerva,
    },
    guardianMode: config.guardianMode,
    idempotency: "message-hash keyed jobs",
    reorgHandling: "observed events are rechecked after configured finality before execution",
    cancellation: "guardian-attested after the destination records expiry; no timer-based refunds",
    expiryMarginSeconds: config.expiryMarginSeconds,
    pendingMessages: Array.from(relayerStore.messages.values()).filter((message) => !isTerminalStatus(message.status)).length,
    storedMessages: relayerStore.messages.size,
    scanners: Array.from(relayerStore.scannerCursors.values()),
    noWMRV: true,
  };
}

function respond(response: http.ServerResponse, contentType: string, body: string) {
  response.writeHead(200, { "content-type": contentType });
  response.end(body);
}

export function createServer() {
  return http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "127.0.0.1"}`);
    if (url.pathname === "/health" || url.pathname === "/bridge/status") {
      respond(response, "application/json", JSON.stringify(relayerStatus()));
      return;
    }
    if (url.pathname.startsWith("/bridge/messages/")) {
      const messageHash = url.pathname.split("/").pop() ?? "";
      respond(
        response,
        "application/json",
        JSON.stringify(relayerStore.messages.get(messageHash) ?? { messageHash, status: "Unknown" }),
      );
      return;
    }
    if (url.pathname.startsWith("/bridge/finality/")) {
      const [, , , chainIdRaw, txHash] = url.pathname.split("/");
      const chainId = Number(chainIdRaw);
      const head = relayerStore.chainHeads.get(chainId);
      respond(
        response,
        "application/json",
        JSON.stringify({
          chainId,
          txHash,
          latestBlock: head?.latestBlock ?? 0,
          finalizedBlock: head?.finalizedBlock ?? 0,
        }),
      );
      return;
    }
    if (url.pathname === "/metrics") {
      respond(
        response,
        "text/plain",
        `minerva_bridge_relayer_up 1\nminerva_bridge_relayer_pending_jobs ${relayerStatus().pendingMessages}\n`,
      );
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "not found" }));
  });
}

async function persistAndExit(exitCode = 0) {
  try {
    await saveConfiguredRelayerStore(stateFile, relayerStore);
  } finally {
    process.exit(exitCode);
  }
}

async function main() {
  await loadConfiguredRelayerStore(stateFile, relayerStore);
  createServer().listen(port, () => {
    console.log(`[minerva-bridge-relayer] listening on http://127.0.0.1:${port}`);
  });

  if (process.env.RELAYER_WATCHERS_ENABLED === "1") {
    const { startRelayerPolling } = await import("./live.js");
    startRelayerPolling({ store: relayerStore, stateFile, config });
    console.log("[minerva-bridge-relayer] live watchers enabled");
  }

  const saveInterval = setInterval(() => {
    void saveConfiguredRelayerStore(stateFile, relayerStore).catch((error) => {
      console.error("[minerva-bridge-relayer] state save failed", error);
    });
  }, 10_000);
  saveInterval.unref();
  process.once("SIGINT", () => void persistAndExit(0));
  process.once("SIGTERM", () => void persistAndExit(0));
}

if (process.env.NODE_ENV !== "test" && process.env.BRIDGE_RELAYER_DISABLE_SERVER !== "1") {
  void main().catch((error) => {
    console.error("[minerva-bridge-relayer] startup failed", error);
    process.exit(1);
  });
}
