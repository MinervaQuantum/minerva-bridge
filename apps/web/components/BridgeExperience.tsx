"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { TopNav } from "@/components/TopNav";
import { TransferCard } from "@/components/TransferCard";
import { HistoryDrawer } from "@/components/HistoryDrawer";
import { HealthRow } from "@/components/HealthRow";
import { LIVE_MINERVA, LIVE_REMOTE, MAINNET_MRV } from "@/lib/deployments";
import { IS_MAINNET } from "@/lib/network";
import { toMrv } from "@/lib/format";
import { deriveTracker, TERMINAL_STATUSES, useLiveTransfer, useStoredTransfers } from "@/lib/transfers";

const RECENT_MS = 6 * 60 * 60 * 1000;

function Dot({ tone }: { tone: "ok" | "warn" | "bad" | "muted" }) {
  const fill = tone === "ok" ? "var(--ok)" : tone === "warn" ? "var(--warn)" : tone === "bad" ? "var(--bad)" : "var(--ink-3)";
  return <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: 999, background: fill, flex: "none" }} />;
}

/** The bridge page: one card, a status row for the transfer in flight, trust strip, health line, history drawer. */
export function BridgeExperience() {
  const { transfers } = useStoredTransfers();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);

  // Default to the newest transfer that is still running.
  useEffect(() => {
    if (selectedId && transfers.some((t) => t.id === selectedId)) return;
    const running = transfers.find((t) => Date.now() - t.createdAt < RECENT_MS);
    setSelectedId(running?.id ?? transfers[0]?.id ?? null);
  }, [transfers, selectedId]);

  const selected = useMemo(() => transfers.find((t) => t.id === selectedId) ?? null, [transfers, selectedId]);
  const live = useLiveTransfer(selected);
  const settledLongAgo = selected && live.record && TERMINAL_STATUSES.has(live.record.status) && Date.now() - selected.createdAt > 24 * 60 * 60 * 1000;
  const inFlight = selected && !settledLongAgo ? deriveTracker(selected, live) : null;
  const recentCount = transfers.filter((t) => Date.now() - t.createdAt < RECENT_MS).length;

  const onTracked = useCallback((id: string) => {
    setSelectedId(id);
    setDrawerOpen(true);
  }, []);
  const closeDrawer = useCallback(() => setDrawerOpen(false), []);

  return (
    <div className="br-page has-tabbar">
      <TopNav history={{ open: drawerOpen, onToggle: () => setDrawerOpen((v) => !v), active: recentCount }} />
      <main className="bx-main">
        <div className="bx-col">
          <TransferCard onTracked={onTracked} />

          {selected && inFlight ? (
            <button type="button" className="bx-sent" onClick={() => setDrawerOpen(true)}>
              <span className="l">
                <Dot tone={inFlight.tone} />
                <span>
                  <span className="mono">{toMrv(selected.amountInWei)} MRV</span> {selected.sourceChainName} → {selected.destinationChainName} · {inFlight.statusLabel}
                </span>
              </span>
              <span style={{ color: "var(--accent)", flex: "none" }}>Track</span>
            </button>
          ) : null}

          <ul className="bx-trust" aria-label="How the bridge is secured">
            <li>
              <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
                <circle cx="9" cy="9" r="7" fill="none" stroke="var(--ok)" strokeWidth="1.5" />
                <path d="M5.5 9 L8 11.5 L12.5 6.5" fill="none" stroke="var(--ok)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              <strong>No wrapped token</strong>
              <span>Paid from inventory the destination vault already holds.</span>
            </li>
            <li>
              <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
                <path d="M9 2 L15 4.5 V9 C15 12.5 12.5 15 9 16.5 C5.5 15 3 12.5 3 9 V4.5 Z" fill="none" stroke="var(--accent)" strokeWidth="1.5" strokeLinejoin="round" />
              </svg>
              <strong>
                {LIVE_MINERVA.threshold} of {LIVE_MINERVA.guardians} guardians
              </strong>
              <span>{IS_MAINNET ? "ML-DSA-65 signatures on Minerva; a relayer alone moves nothing." : "Two signatures per release; a relayer alone moves nothing."}</span>
            </li>
            <li>
              <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
                <rect x="3" y="3" width="12" height="12" rx="2" fill="none" stroke="var(--warn)" strokeWidth="1.5" />
                <path d="M6 9 H12 M6 6.5 H12 M6 11.5 H9.5" fill="none" stroke="var(--warn)" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
              <strong>Ledger on-chain</strong>
              <span>
                <a href="/status">Inventory and escrow</a>, every block.
              </span>
            </li>
          </ul>

          <HealthRow compact />

          <p className="bx-fine">
            {IS_MAINNET
              ? `${LIVE_MINERVA.name} to ${LIVE_REMOTE.name} opens when the ${LIVE_REMOTE.name} vault holds liquidity. Unaudited contracts; use amounts you can afford to lose.`
              : "Test tokens only. Both vaults hold test MRV with no value."}
          </p>
        </div>
      </main>

      <footer className="bx-footer">
        <span>
          {IS_MAINNET ? "MRV on " : "Mainnet MRV on "}
          {MAINNET_MRV.chainName}{" "}
          <a href={MAINNET_MRV.tokenPage} className="mono">
            {MAINNET_MRV.address}
          </a>
          {IS_MAINNET ? "" : " is not connected to this testnet bridge"}
        </span>
        <a href="/status">Relayer status</a>
        <a href="https://minervachain.org/bridge/">How it works</a>
        <a href="https://minervachain.org/docs/bridge-security-assumptions/">Security assumptions</a>
      </footer>

      <HistoryDrawer open={drawerOpen} onClose={closeDrawer} transfers={transfers} selected={selected} live={live} onSelect={setSelectedId} />
    </div>
  );
}
