"use client";

import { useEffect, useMemo, useState } from "react";
import { TopNav } from "@/components/TopNav";
import { TransferCard } from "@/components/TransferCard";
import { EmptyTracker, TransferTracker } from "@/components/TransferTracker";
import { TransfersTable } from "@/components/TransfersTable";
import { HealthRow } from "@/components/HealthRow";
import { MAINNET_MRV } from "@/lib/deployments";
import { TERMINAL_STATUSES, useLiveTransfer, useStoredTransfers } from "@/lib/transfers";

/** The bridge page: transfer card, live tracker, this browser's transfers, bridge health. */
export function BridgeExperience() {
  const { transfers } = useStoredTransfers();
  const [selectedId, setSelectedId] = useState<string | null>(null);

  // Default to the newest transfer that is still running.
  useEffect(() => {
    if (selectedId && transfers.some((t) => t.id === selectedId)) return;
    const running = transfers.find((t) => Date.now() - t.createdAt < 6 * 60 * 60 * 1000);
    setSelectedId(running?.id ?? transfers[0]?.id ?? null);
  }, [transfers, selectedId]);

  const selected = useMemo(() => transfers.find((t) => t.id === selectedId) ?? null, [transfers, selectedId]);
  const live = useLiveTransfer(selected);
  const showTracker = selected && !(live.record && TERMINAL_STATUSES.has(live.record.status) && Date.now() - selected.createdAt > 24 * 60 * 60 * 1000);

  return (
    <div className="br-page">
      <TopNav />
      <main className="br-wrap br-main">
        <div className="br-intro">
          <p className="br-eyebrow">Robinhood Chain ↔ Minerva</p>
          <h1 className="br-h1">Move MRV between chains. Nothing is minted.</h1>
          <p className="br-lede">
            The destination pays you from inventory it already holds, once the source chain confirms and two of three guardians have signed; under 1,000 MRV that takes about fifteen seconds. Every step is on-chain and listed here while it happens.
          </p>
        </div>

        <div className="br-grid-2">
          <TransferCard onTracked={setSelectedId} />
          {showTracker && selected ? <TransferTracker transfer={selected} live={live} /> : <EmptyTracker />}
        </div>

        <TransfersTable transfers={transfers} selectedId={selectedId} onSelect={setSelectedId} />
        <HealthRow />

        <p className="br-foot">
          Test tokens only. The MRV token on {MAINNET_MRV.chainName},{" "}
          <a href={MAINNET_MRV.tokenPage} className="mono">
            {MAINNET_MRV.address}
          </a>
          , is not connected to this bridge yet; it becomes bridgeable with the Minerva mainnet.
        </p>
      </main>
    </div>
  );
}
