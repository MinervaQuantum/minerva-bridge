"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isMinervaOutbound, type BridgeDirection, type BridgeMessageStatus } from "@minerva-bridge/bridge-config";
import { fetchRelayerFinality, fetchRelayerMessage, type RelayerFinality, type RelayerMessage } from "@/lib/api";

/** A transfer this browser submitted. Kept in localStorage so the tracker survives a reload. */
export type StoredTransfer = {
  id: string;
  createdAt: number;
  direction: BridgeDirection;
  sourceChainId: number;
  destinationChainId: number;
  sourceChainName: string;
  destinationChainName: string;
  sourceTxHash: `0x${string}`;
  messageHash?: `0x${string}`;
  sourceBlockNumber?: number;
  sender: `0x${string}`;
  recipient: `0x${string}`;
  amountInWei: string;
  amountOutWei: string;
  feeWei: string;
  sourceExplorerUrl?: string;
  destinationExplorerUrl?: string;
  /**
   * Set when the source transaction reverted or emitted no bridge event: nothing was escrowed and
   * the relayer will never see a message for it.
   */
  failure?: string;
  /**
   * How the source chain becomes final, for the progress bar. On the fast lane `kind` is
   * `confirmations` with the fast-lane block count, whatever the chain's full rule is.
   */
  finality: { kind: "finalized-tag" | "confirmations"; confirmations: number; expectedSeconds: number; blockTimeSeconds: number; lane?: "fast" | "final" };
};

const STORAGE_KEY = "minerva-bridge.transfers.v1";
const CHANGE_EVENT = "minerva-bridge:transfers";

function readAll(): StoredTransfer[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as StoredTransfer[]) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeAll(list: StoredTransfer[]) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(list.slice(0, 50)));
  } catch {
    /* storage full or blocked: the in-memory list still updates */
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function useStoredTransfers() {
  const [transfers, setTransfers] = useState<StoredTransfer[]>([]);
  useEffect(() => {
    const sync = () => setTransfers(readAll().sort((a, b) => b.createdAt - a.createdAt));
    sync();
    window.addEventListener(CHANGE_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(CHANGE_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);

  const add = useCallback((transfer: StoredTransfer) => {
    const list = readAll().filter((item) => item.id !== transfer.id);
    writeAll([transfer, ...list]);
  }, []);

  const update = useCallback((id: string, patch: Partial<StoredTransfer>) => {
    writeAll(readAll().map((item) => (item.id === id ? { ...item, ...patch } : item)));
  }, []);

  const remove = useCallback((id: string) => {
    writeAll(readAll().filter((item) => item.id !== id));
  }, []);

  return { transfers, add, update, remove };
}

export const TERMINAL_STATUSES: ReadonlySet<BridgeMessageStatus | "Unknown"> = new Set([
  "Refunded",
  "Cancelled",
  "Expired",
  "Failed",
  "Reorged",
]);

export type LiveTransfer = {
  record: RelayerMessage | null;
  finality: RelayerFinality | null;
  /** Whether the relayer answered the last poll. */
  relayerReachable: boolean;
  lastPolledAt: number | null;
};

/**
 * Polls the relayer for one transfer: its message record and the source chain's head.
 * Stops polling once the message has settled or reached a terminal failure.
 */
export function useLiveTransfer(transfer: StoredTransfer | null, intervalMs = 10_000): LiveTransfer {
  const [state, setState] = useState<LiveTransfer>({ record: null, finality: null, relayerReachable: true, lastPolledAt: null });
  const settledRef = useRef(false);

  useEffect(() => {
    settledRef.current = false;
    setState({ record: null, finality: null, relayerReachable: true, lastPolledAt: null });
    if (!transfer) return;
    let alive = true;
    const ac = new AbortController();

    const poll = async () => {
      if (!alive || settledRef.current) return;
      const [record, finality] = await Promise.all([
        transfer.messageHash ? fetchRelayerMessage(transfer.messageHash, ac.signal) : Promise.resolve(null),
        fetchRelayerFinality(transfer.sourceChainId, transfer.sourceTxHash, ac.signal),
      ]);
      if (!alive) return;
      const reachable = record !== null || finality !== null;
      setState({ record, finality, relayerReachable: reachable, lastPolledAt: Date.now() });
      if (record && (TERMINAL_STATUSES.has(record.status) || (record.status === "Executed" && record.sourceConfirmTxHash))) {
        settledRef.current = true;
      }
    };
    void poll();
    const timer = window.setInterval(poll, intervalMs);
    return () => {
      alive = false;
      ac.abort();
      window.clearInterval(timer);
    };
  }, [transfer?.id, transfer?.messageHash, transfer?.sourceChainId, transfer?.sourceTxHash, intervalMs]); // eslint-disable-line react-hooks/exhaustive-deps

  return state;
}

/** Statuses for a list of transfers, polled together. */
export function useTransferStatuses(transfers: StoredTransfer[], intervalMs = 15_000) {
  const [records, setRecords] = useState<Record<string, RelayerMessage>>({});
  const hashes = useMemo(() => transfers.map((t) => t.messageHash).filter((h): h is `0x${string}` => Boolean(h)), [transfers]);
  const key = hashes.join(",");

  useEffect(() => {
    if (hashes.length === 0) return;
    let alive = true;
    const ac = new AbortController();
    const poll = async () => {
      const results = await Promise.all(hashes.map((hash) => fetchRelayerMessage(hash, ac.signal)));
      if (!alive) return;
      setRecords((prev) => {
        const next = { ...prev };
        results.forEach((record, index) => {
          if (record) next[hashes[index]] = record;
        });
        return next;
      });
    };
    void poll();
    const timer = window.setInterval(poll, intervalMs);
    return () => {
      alive = false;
      ac.abort();
      window.clearInterval(timer);
    };
  }, [key, intervalMs]); // eslint-disable-line react-hooks/exhaustive-deps

  return records;
}

export type StepState = "done" | "active" | "todo" | "failed";
export type TrackerStep = { key: string; label: string; detail: string; state: StepState; txHash?: `0x${string}`; txUrl?: string };
export type TrackerPhase = "observing" | "finality" | "liquidity" | "signing" | "releasing" | "settling" | "settled" | "failed";

export type TrackerView = {
  phase: TrackerPhase;
  statusLabel: string;
  tone: "ok" | "warn" | "bad" | "muted";
  steps: TrackerStep[];
  progress: { pct: number; finalized: number | null; latest: number | null; target: number | null } | null;
  etaSeconds: number | null;
  failure: string | null;
};

const FAILURE_TEXT: Partial<Record<BridgeMessageStatus, string>> = {
  Expired: "The destination refused the release after the deadline and its 15-minute margin. Your funds are still in escrow on the source chain; guardians must attest the cancellation before a refund is possible.",
  Cancelled: "Guardians attested that this transfer will never execute. The source vault can now refund the escrow to the sender.",
  Refundable: "The cancellation is recorded on the source vault. The sender can claim the refund from the escrow.",
  Refunded: "The escrow was refunded to the sender on the source chain.",
  Failed: "The relayer stopped retrying this transfer. Nothing was paid on the destination; the escrow stays on the source chain until guardians attest a cancellation.",
  Reorged: "The source chain reorganised below the deposit. The relayer dropped the message; check the source transaction before trying again.",
};

function pctFromBlocks(transfer: StoredTransfer, source: number | undefined, finality: RelayerFinality | null) {
  if (!finality || !source) return null;
  const { kind, confirmations, expectedSeconds, blockTimeSeconds } = transfer.finality;
  if (kind === "confirmations") {
    const pct = Math.max(0, Math.min(1, (finality.latestBlock - source) / Math.max(1, confirmations)));
    return { pct, finalized: finality.latestBlock, latest: finality.latestBlock, target: source + confirmations };
  }
  const span = Math.max(1, Math.round(expectedSeconds / Math.max(0.05, blockTimeSeconds)));
  const finalized = finality.finalizedBlock >= 0 ? finality.finalizedBlock : null;
  const pct = finalized === null ? 0 : Math.max(0, Math.min(1, (finalized - (source - span)) / span));
  return { pct, finalized, latest: finality.latestBlock, target: source };
}

/** Turns a stored transfer plus the relayer's view of it into the five-step tracker. */
export function deriveTracker(transfer: StoredTransfer, live: LiveTransfer): TrackerView {
  const record = live.record && live.record.status !== "Unknown" ? live.record : null;
  const status = record?.status ?? "Unknown";
  const outbound = isMinervaOutbound(transfer.direction);
  const src = transfer.sourceChainName;
  const dst = transfer.destinationChainName;
  const sourceBlock = record?.sourceBlockNumber ?? transfer.sourceBlockNumber;
  const elapsed = (Date.now() - transfer.createdAt) / 1000;
  const fast = transfer.finality.lane === "fast";
  const etaFloor = fast ? 5 : 60;

  const steps: TrackerStep[] = [
    {
      key: "source",
      label: outbound ? `Locked on ${src}` : `Deposited on ${src}`,
      detail: sourceBlock ? `Block ${sourceBlock.toLocaleString("en-US")}` : "Transaction sent",
      state: "done",
      txHash: transfer.sourceTxHash,
      txUrl: transfer.sourceExplorerUrl,
    },
    {
      key: "finality",
      label: fast ? `${src} block confirmed` : `Waiting for ${src} finality`,
      detail: fast
        ? `Instant lane: the relayer releases once the source transaction sits in ${transfer.finality.confirmations === 1 ? "a block" : `${transfer.finality.confirmations} blocks`} and re-checks it right before paying.`
        : transfer.finality.kind === "finalized-tag"
          ? "The rollup posts its batch to the parent chain; the node's finalized tag must pass the source block."
          : `${transfer.finality.confirmations} ${src} confirmations on top of the source block.`,
      state: "todo",
    },
    { key: "signing", label: "Guardians sign the release", detail: "Two of three guardian signatures are required.", state: "todo" },
    {
      key: "release",
      label: `Released on ${dst}`,
      detail: `Paid from vault inventory to ${transfer.recipient.slice(0, 6)}…${transfer.recipient.slice(-4)}`,
      state: "todo",
    },
    {
      key: "settle",
      label: `Settled on ${src}`,
      detail: "Your escrow becomes vault inventory. Bookkeeping only; the released MRV is already yours.",
      state: "todo",
    },
  ];

  // A source transaction that reverted (or was mined without the bridge event) never produced a
  // message: nothing was escrowed, nothing will be released. Older entries recorded before the
  // receipt status was checked are recognised by a mined block with no message hash.
  const sourceFailure =
    transfer.failure ??
    (status === "Unknown" && sourceBlock && !transfer.messageHash
      ? `The ${src} transaction was mined but reverted, so nothing was escrowed and only gas was spent. Check it on the explorer and send the deposit again; the amount after the fee must reach the bridge minimum.`
      : null);
  if (sourceFailure) {
    steps[0].state = "failed";
    steps[0].detail = sourceBlock ? `Reverted in block ${sourceBlock.toLocaleString("en-US")}` : "Reverted";
    return { phase: "failed", statusLabel: "Reverted", tone: "bad", steps, progress: null, etaSeconds: null, failure: sourceFailure };
  }

  const failure = status !== "Unknown" ? (FAILURE_TEXT[status as BridgeMessageStatus] ?? null) : null;
  if (failure) {
    const failedAt = status === "Reorged" ? 0 : 1;
    steps[failedAt].state = "failed";
    steps[failedAt].detail = `${status}. ${record?.error ?? ""}`.trim();
    if (status === "Refunded") steps[failedAt].detail = "Refunded to the sender.";
    return { phase: "failed", statusLabel: status, tone: "bad", steps, progress: null, etaSeconds: null, failure };
  }

  let phase: TrackerPhase = "observing";
  let statusLabel = "Waiting for the relayer";
  let tone: TrackerView["tone"] = "warn";
  let progress: TrackerView["progress"] = null;
  let etaSeconds: number | null = null;

  const markDoneUpTo = (index: number) => {
    for (let i = 0; i <= index; i += 1) steps[i].state = "done";
  };

  switch (status) {
    case "Unknown":
      steps[1].state = "active";
      steps[1].detail = live.relayerReachable
        ? "The relayer has not observed the source transaction yet; it scans every few blocks."
        : "The relayer is not reachable from this page right now. The transfer continues on-chain regardless.";
      progress = pctFromBlocks(transfer, sourceBlock, live.finality);
      etaSeconds = Math.max(etaFloor, transfer.finality.expectedSeconds - elapsed);
      break;
    case "Locked":
    case "Observed":
    case "WaitingFinality":
      phase = "finality";
      statusLabel = "Waiting for finality";
      steps[1].state = "active";
      progress = pctFromBlocks(transfer, sourceBlock, live.finality);
      etaSeconds = Math.max(etaFloor, transfer.finality.expectedSeconds - elapsed);
      break;
    case "PendingLiquidity":
      phase = "liquidity";
      statusLabel = "Waiting for destination inventory";
      markDoneUpTo(1);
      steps[2].state = "active";
      steps[2].detail = `${dst} does not hold enough inventory for this release yet. The relayer retries until the deadline.`;
      break;
    case "Attested":
    case "ReadyToSubmit":
      phase = "signing";
      statusLabel = "Guardians signing";
      markDoneUpTo(1);
      steps[2].state = "active";
      etaSeconds = fast ? 10 : 60;
      break;
    case "Submitted":
      phase = "releasing";
      statusLabel = "Release submitted";
      markDoneUpTo(2);
      steps[3].state = "active";
      etaSeconds = fast ? 10 : 30;
      break;
    case "Executed":
      markDoneUpTo(3);
      steps[3].txHash = record?.destinationTxHash;
      steps[3].txUrl = record?.destinationTxHash && transfer.destinationExplorerUrl ? `${transfer.destinationExplorerUrl}/tx/${record.destinationTxHash}` : undefined;
      if (record?.sourceConfirmTxHash) {
        phase = "settled";
        statusLabel = "Settled";
        tone = "ok";
        steps[4].state = "done";
        steps[4].txHash = record.sourceConfirmTxHash;
        steps[4].txUrl = transfer.sourceExplorerUrl ? `${transfer.sourceExplorerUrl.replace(/\/tx\/.*$/, "")}/tx/${record.sourceConfirmTxHash}` : undefined;
      } else {
        phase = "settling";
        statusLabel = "Released";
        tone = "ok";
        steps[4].state = "active";
      }
      break;
    default:
      break;
  }

  return { phase, statusLabel, tone, steps, progress, etaSeconds, failure: null };
}

export function formatEta(seconds: number | null): string {
  if (seconds === null) return "";
  if (seconds <= 20) return "seconds";
  if (seconds < 60) return "under a minute";
  if (seconds < 90) return "under 2 min";
  return `~${Math.round(seconds / 60)} min`;
}
