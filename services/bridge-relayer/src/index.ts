import http from "node:http";
import {
  confirmationsForQuote,
  defaultRemoteChain,
  describeFastLane,
  describeFinality,
  fastLaneConfirmations,
  fastLaneEligible,
  getBridgeConfigFromEnv,
  inboundDirection,
  isMinervaOutbound,
  outboundDirection,
  remoteChainForDirection,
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
  /** The source event may be acted on: fully final, or admitted to the fast lane. */
  sourceFinalized: boolean;
  /** The source event satisfies the chain's full finality rule (never true before `sourceFinalized`). */
  sourceFullyFinal?: boolean;
  /** How the release was (or will be) authorised: `fast` under the fast-lane cap, `final` after full finality. */
  lane?: "fast" | "final";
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

/**
 * Confirmations a source event needs before the relayer acts on it. Minerva locks use the
 * Minerva PoW confirmation count; remote deposits use their chain's rule (a block count on
 * Sepolia and Ethereum, the node's finalized tag plus a floor on Arbitrum Orbit chains).
 */
export function requiredConfirmations(direction: BridgeDirection, bridgeConfig: BridgeConfig = config): number {
  if (isMinervaOutbound(direction)) return bridgeConfig.confirmationsMinerva;
  const remote = remoteChainForDirection(bridgeConfig, direction) ?? defaultRemoteChain(bridgeConfig);
  return confirmationsForQuote(remote.finality);
}

/** Whether the source chain's finality rule is the finalized tag rather than a block count. */
export function usesFinalizedTag(direction: BridgeDirection, bridgeConfig: BridgeConfig = config): boolean {
  if (isMinervaOutbound(direction)) return false;
  const remote = remoteChainForDirection(bridgeConfig, direction);
  return remote?.finality.kind === "finalized-tag";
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

/**
 * Updates a record's finality from the source chain head. `finalizedBlock` is the newest block
 * the chain's rule accepts as final (see `finalizedBlockFor`); for finalized-tag chains it is
 * required and the confirmation count alone never suffices.
 */
export function refreshFinality(
  record: BridgeMessageRecord,
  latestBlock: number,
  bridgeConfig: BridgeConfig = config,
  finalizedBlock?: number,
  /**
   * Fast-lane budget still available this tick (wei). `undefined` means no exposure cap applies;
   * a value smaller than the record's amount keeps it on the full-finality path for now.
   */
  fastLaneBudgetWei?: bigint,
): BridgeMessageRecord {
  const confirmations = confirmationCount(latestBlock, record.sourceBlockNumber);
  const enoughConfirmations = confirmations >= requiredConfirmations(record.direction, bridgeConfig);
  const tagRequired = usesFinalizedTag(record.direction, bridgeConfig);
  const tagSatisfied = finalizedBlock !== undefined && record.sourceBlockNumber <= finalizedBlock;
  const fullyFinal = enoughConfirmations && (!tagRequired || tagSatisfied);
  record.sourceFullyFinal = fullyFinal;

  // The fast lane: a bounded release goes out on block inclusion (sequencer confirmation on a
  // rollup) instead of waiting for the finalized tag or the PoW confirmation count. The amount
  // cap and the exposure budget bound what a reorg below the source block could cost.
  const fastAdmitted =
    !fullyFinal &&
    fastLaneEligible(bridgeConfig, record.amount, record.direction) &&
    confirmations >= fastLaneConfirmations(bridgeConfig, record.direction) &&
    (fastLaneBudgetWei === undefined || BigInt(record.amount) <= fastLaneBudgetWei);

  if (fullyFinal || fastAdmitted || record.sourceFinalized) {
    if (!record.sourceFinalized) record.lane = fullyFinal ? "final" : "fast";
    record.sourceFinalized = true;
    if (record.status === "Observed" || record.status === "WaitingFinality") record.status = "Attested";
  } else if (record.status === "Observed") {
    record.status = "WaitingFinality";
  }
  record.updatedAt = new Date().toISOString();
  return record;
}

/// Statuses in which a fast-lane release is committed or imminent and therefore counts as exposure.
const FAST_EXPOSURE_STATUSES: ReadonlySet<BridgeMessageStatus> = new Set([
  "Attested",
  "PendingLiquidity",
  "ReadyToSubmit",
  "Submitted",
  "Executed",
]);

/** Sum of fast-lane releases whose source block is not yet fully final. */
export function fastLaneExposureWei(store: RelayerStore): bigint {
  let total = 0n;
  for (const record of store.messages.values()) {
    if (record.lane !== "fast" || record.sourceFullyFinal) continue;
    if (!FAST_EXPOSURE_STATUSES.has(record.status)) continue;
    total += BigInt(record.amount);
  }
  return total;
}

/** What `eth_getTransactionReceipt` tells us about a source transaction right before a release. */
export interface SourceReceiptView {
  blockHash: string;
  blockNumber: number;
  status: "success" | "reverted";
}

/**
 * Re-checks the source event against a fresh receipt before paying out. A missing or reverted
 * transaction marks the record Reorged; one that moved to another block is re-observed at its
 * new position and must satisfy finality again. Returns whether the release may proceed.
 */
export function applySourceReceipt(record: BridgeMessageRecord, receipt: SourceReceiptView | null): boolean {
  if (!receipt) {
    markReorged(record);
    return false;
  }
  if (receipt.status !== "success") {
    markReorged(record);
    record.error = "source transaction reverted";
    return false;
  }
  const sameBlock =
    receipt.blockNumber === record.sourceBlockNumber &&
    (!record.sourceBlockHash || receipt.blockHash.toLowerCase() === record.sourceBlockHash.toLowerCase());
  if (sameBlock) return true;
  record.sourceBlockHash = receipt.blockHash;
  record.sourceBlockNumber = receipt.blockNumber;
  record.sourceFinalized = false;
  record.sourceFullyFinal = false;
  delete record.lane;
  record.status = "Observed";
  record.error = "source block changed before release; waiting for finality again";
  record.updatedAt = new Date().toISOString();
  return false;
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
    directions: config.remoteChains.flatMap((remote) => [outboundDirection(remote), inboundDirection(remote)]),
    remoteChains: config.remoteChains.map((remote) => ({
      key: remote.key,
      name: remote.name,
      chainId: remote.chainId,
      rollup: remote.rollup ?? null,
      deployed: remote.deployed,
      finality: describeFinality(remote.finality),
      head: relayerStore.chainHeads.get(remote.chainId) ?? null,
    })),
    finality: {
      sepoliaConfirmations: config.confirmationsSepolia,
      minervaConfirmations: config.confirmationsMinerva,
      remotes: Object.fromEntries(config.remoteChains.map((remote) => [remote.key, remote.finality])),
    },
    fastLane: { ...describeFastLane(config), exposureWei: fastLaneExposureWei(relayerStore).toString() },
    guardianMode: config.guardianMode,
    guardianScheme: config.minervaGuardianScheme === "mldsa65" ? "ML-DSA-65" : "ECDSA-secp256k1",
    idempotency: "message-hash keyed jobs",
    reorgHandling: "the source receipt is re-read right before every release; a missing, reverted or moved transaction is never paid",
    cancellation: "guardian-attested after the destination records expiry; no timer-based refunds",
    expiryMarginSeconds: config.expiryMarginSeconds,
    pendingMessages: Array.from(relayerStore.messages.values()).filter((message) => !isTerminalStatus(message.status)).length,
    storedMessages: relayerStore.messages.size,
    scanners: Array.from(relayerStore.scannerCursors.values()),
    noWMRV: true,
  };
}

function respond(response: http.ServerResponse, contentType: string, body: string) {
  // Read-only status endpoints; the bridge web app polls them from the browser.
  response.writeHead(200, { "content-type": contentType, "access-control-allow-origin": "*" });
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
