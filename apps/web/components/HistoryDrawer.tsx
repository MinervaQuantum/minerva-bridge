"use client";

import { useEffect } from "react";
import { TransferTracker } from "@/components/TransferTracker";
import { statusView, when } from "@/components/TransfersTable";
import { toMrv } from "@/lib/format";
import { useTransferStatuses, type LiveTransfer, type StoredTransfer } from "@/lib/transfers";

/** Slide-over with the live tracker for the selected transfer and this browser's transfer list. */
export function HistoryDrawer({
  open,
  onClose,
  transfers,
  selected,
  live,
  onSelect,
}: {
  open: boolean;
  onClose: () => void;
  transfers: StoredTransfer[];
  selected: StoredTransfer | null;
  live: LiveTransfer;
  onSelect: (id: string) => void;
}) {
  const records = useTransferStatuses(open ? transfers : []);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = previous;
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <>
      <button type="button" className="bx-backdrop" aria-label="Close transfers" onClick={onClose} />
      <aside className="bx-drawer" aria-label="Your transfers">
        <div className="bx-drawer-head">
          <h2>Your transfers</h2>
          <button type="button" className="bx-iconbtn" aria-label="Close" onClick={onClose}>
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
              <path d="M3 3 L9 9 M9 3 L3 9" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
          </button>
        </div>
        <div className="bx-drawer-body">
          {selected ? (
            <TransferTracker transfer={selected} live={live} embedded />
          ) : (
            <div className="bx-live">
              <span className="br-step-title">Nothing in flight</span>
              <p className="br-step-detail">
                Send MRV from the card and it appears here while it runs: the source transaction, finality, the guardian signatures and the release on the other chain.
              </p>
            </div>
          )}

          {transfers.length > 0 ? (
            <ul className="bx-list" aria-label="Past transfers">
              {transfers.map((t) => {
                const record = t.messageHash ? records[t.messageHash] : undefined;
                const status = statusView(record, t);
                return (
                  <li key={t.id}>
                    <button type="button" data-selected={t.id === selected?.id || undefined} onClick={() => onSelect(t.id)}>
                      <span className="l">
                        <span>
                          {t.sourceChainName} → {t.destinationChainName}
                        </span>
                        <small>{when(t.createdAt)}</small>
                      </span>
                      <span className="r">
                        <span className="mono">{toMrv(t.amountInWei)} MRV</span>
                        <small className={`br-status ${status.tone}`}>{status.label}</small>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : null}
          <p className="br-step-detail">Kept in this browser. Any transfer can be found by message hash on the Transfers page.</p>
        </div>
      </aside>
    </>
  );
}
