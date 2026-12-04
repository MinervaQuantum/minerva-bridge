"use client";

import { toMrv, truncate } from "@/lib/format";
import { useTransferStatuses, type StoredTransfer } from "@/lib/transfers";
import type { RelayerMessage } from "@/lib/api";

export function statusView(record: RelayerMessage | undefined, transfer?: StoredTransfer): { label: string; tone: "ok" | "warn" | "bad" | "muted" } {
  const status = record?.status ?? "Unknown";
  if (status === "Unknown" && transfer && (transfer.failure || (transfer.sourceBlockNumber && !transfer.messageHash))) {
    return { label: "Reverted", tone: "bad" };
  }
  switch (status) {
    case "Executed":
      return record?.sourceConfirmTxHash ? { label: "Settled", tone: "ok" } : { label: "Released", tone: "ok" };
    case "Submitted":
      return { label: "Release submitted", tone: "warn" };
    case "Attested":
    case "ReadyToSubmit":
      return { label: "Guardians signing", tone: "warn" };
    case "PendingLiquidity":
      return { label: "Waiting for inventory", tone: "warn" };
    case "Locked":
    case "Observed":
    case "WaitingFinality":
      return { label: "Waiting for finality", tone: "warn" };
    case "Refunded":
      return { label: "Refunded", tone: "muted" };
    case "Refundable":
    case "Cancelled":
    case "Expired":
    case "Failed":
    case "Reorged":
      return { label: status, tone: "bad" };
    default:
      return { label: "Waiting for the relayer", tone: "muted" };
  }
}

export function when(ts: number): string {
  const d = new Date(ts);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  return sameDay ? `Today ${time}` : `${d.toLocaleDateString("en-GB", { day: "numeric", month: "short" })} ${time}`;
}

export function TransfersTable({
  transfers,
  selectedId,
  onSelect,
}: {
  transfers: StoredTransfer[];
  selectedId?: string | null;
  onSelect?: (id: string) => void;
}) {
  const records = useTransferStatuses(transfers);

  return (
    <section aria-labelledby="history-heading" className="br-stack-14">
      <div className="br-row-between">
        <h2 id="history-heading" className="br-h2">
          Your transfers
        </h2>
        <span className="br-step-detail">Kept in this browser only</span>
      </div>
      {transfers.length === 0 ? (
        <p className="br-panel br-step-detail">No transfers from this browser yet.</p>
      ) : (
        <div className="br-tablewrap">
          <table className="br-table">
            <thead>
              <tr>
                <th scope="col">When</th>
                <th scope="col">Route</th>
                <th scope="col">Amount</th>
                <th scope="col">Status</th>
                <th scope="col">Source tx</th>
                <th scope="col">Destination tx</th>
              </tr>
            </thead>
            <tbody>
              {transfers.map((t) => {
                const record = t.messageHash ? records[t.messageHash] : undefined;
                const status = statusView(record, t);
                return (
                  <tr key={t.id} data-selected={t.id === selectedId || undefined} onClick={onSelect ? () => onSelect(t.id) : undefined} style={onSelect ? { cursor: "pointer" } : undefined}>
                    <td style={{ whiteSpace: "nowrap" }}>{when(t.createdAt)}</td>
                    <td>
                      {t.sourceChainName} → {t.destinationChainName}
                    </td>
                    <td className="mono">
                      {toMrv(t.amountInWei)} → {toMrv(t.amountOutWei)} MRV
                    </td>
                    <td>
                      <span className={`br-status ${status.tone}`}>{status.label}</span>
                    </td>
                    <td className="mono">
                      {t.sourceExplorerUrl ? (
                        <a href={t.sourceExplorerUrl} target="_blank" rel="noreferrer noopener">
                          {truncate(t.sourceTxHash, 6, 4)}
                        </a>
                      ) : (
                        truncate(t.sourceTxHash, 6, 4)
                      )}
                    </td>
                    <td className="mono">
                      {record?.destinationTxHash ? (
                        t.destinationExplorerUrl ? (
                          <a href={`${t.destinationExplorerUrl}/tx/${record.destinationTxHash}`} target="_blank" rel="noreferrer noopener">
                            {truncate(record.destinationTxHash, 6, 4)}
                          </a>
                        ) : (
                          truncate(record.destinationTxHash, 6, 4)
                        )
                      ) : (
                        <span className="dim">pending</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
