"use client";

import { useEffect, useMemo, useState } from "react";
import { TopNav } from "@/components/TopNav";
import { EmptyTracker, TransferTracker } from "@/components/TransferTracker";
import { TransfersTable } from "@/components/TransfersTable";
import { HealthRow } from "@/components/HealthRow";
import { useLiveTransfer, useStoredTransfers } from "@/lib/transfers";

/** /transfers: the tracker for the transfer named in the URL hash, else the newest, plus the list. */
export function TransfersView() {
  const { transfers } = useStoredTransfers();
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    const fromHash = () => {
      const hash = window.location.hash.replace(/^#/, "").toLowerCase();
      if (!hash) return;
      const match = transfers.find((t) => t.messageHash?.toLowerCase() === hash || t.sourceTxHash.toLowerCase() === hash || t.id.toLowerCase() === hash);
      if (match) setSelectedId(match.id);
    };
    fromHash();
    window.addEventListener("hashchange", fromHash);
    return () => window.removeEventListener("hashchange", fromHash);
  }, [transfers]);

  useEffect(() => {
    if (!selectedId && transfers[0]) setSelectedId(transfers[0].id);
  }, [transfers, selectedId]);

  const selected = useMemo(() => transfers.find((t) => t.id === selectedId) ?? null, [transfers, selectedId]);
  const live = useLiveTransfer(selected);

  return (
    <div className="br-page has-tabbar">
      <TopNav />
      <main className="br-wrap br-main">
        <div className="br-intro">
          <p className="br-eyebrow">Transfers</p>
          <h1 className="br-h1">Where your MRV is right now</h1>
          <p className="br-lede">Transfers made from this browser, with the relayer&apos;s view of each one. A tracking link opens the same view on another device.</p>
        </div>
        {selected ? <TransferTracker transfer={selected} live={live} /> : <EmptyTracker />}
        <TransfersTable transfers={transfers} selectedId={selectedId} onSelect={setSelectedId} />
        <HealthRow />
      </main>
    </div>
  );
}
