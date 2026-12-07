"use client";

import { useEffect, useState } from "react";
import { fetchRelayerStatus, type RelayerStatus } from "@/lib/api";
import { LIVE_MINERVA, LIVE_REMOTE } from "@/lib/deployments";
import { toMrv } from "@/lib/format";
import { useMinervaLedger, useRemoteLedger } from "@/lib/inventory";

function Tile({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className="br-tile">
      <span className="br-label">{label}</span>
      <span className="mono br-tile-value">{value}</span>
      <span className="br-step-detail">{sub}</span>
    </div>
  );
}

function ago(ts: number | null): string {
  if (!ts) return "never";
  const s = Math.round((Date.now() - ts) / 1000);
  return s < 5 ? "just now" : `${s} s ago`;
}

function pct(used: bigint | null | undefined, cap: bigint | null | undefined): string {
  if (used === null || used === undefined || !cap) return "—";
  return `${((Number(used) / Number(cap)) * 100).toFixed(1)}%`;
}

export function HealthRow({ compact = false }: { compact?: boolean }) {
  const minerva = useMinervaLedger(LIVE_MINERVA.nativeBridgeVault, LIVE_MINERVA.guardianVerifier);
  const remote = useRemoteLedger(LIVE_REMOTE);
  const [relayer, setRelayer] = useState<{ status: RelayerStatus | null; seenAt: number | null }>({ status: null, seenAt: null });

  useEffect(() => {
    let alive = true;
    const poll = async () => {
      const status = await fetchRelayerStatus();
      if (!alive) return;
      setRelayer((prev) => ({ status, seenAt: status ? Date.now() : prev.seenAt }));
    };
    void poll();
    const timer = window.setInterval(poll, 15_000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);

  const guardianValue = minerva
    ? `${minerva.threshold} of ${minerva.guardians}`
    : remote?.threshold !== null && remote?.threshold !== undefined
      ? `${remote.threshold} of ${remote.guardians ?? "?"}`
      : "—";
  const sameSet = minerva && remote?.threshold !== null && remote?.threshold !== undefined ? minerva.threshold === remote.threshold && minerva.guardians === remote.guardians : null;

  if (compact) {
    const relayerLabel = relayer.status ? (relayer.status.ok ? "Relayer online" : "Relayer degraded") : relayer.seenAt ? "Relayer unreachable" : "Relayer: checking";
    return (
      <p aria-label="Bridge health" className="bx-health">
        <span className={`br-status ${relayer.status ? (relayer.status.ok ? "ok" : "warn") : "muted"}`}>{relayerLabel}</span>
        <span>
          On Minerva <span className="mono">{minerva ? toMrv(minerva.lp + minerva.protocol, 0) : "—"}</span> MRV
        </span>
        <span>
          On {LIVE_REMOTE.name} <span className="mono">{remote ? toMrv(remote.lp + remote.protocol, 0) : "—"}</span> MRV
        </span>
        <span>Guardians {guardianValue}</span>
      </p>
    );
  }

  return (
    <section aria-label="Bridge health" className="br-tiles">
      <Tile
        label="MRV on Minerva"
        value={minerva ? `${toMrv(minerva.lp + minerva.protocol)} MRV` : "—"}
        sub={minerva ? `${toMrv(minerva.escrow)} MRV in transfers · ${pct(minerva.dailyReleased, minerva.dailyCap)} of today's limit used` : "Loading"}
      />
      <Tile
        label={`MRV on ${LIVE_REMOTE.name}`}
        value={remote ? `${toMrv(remote.lp + remote.protocol)} MRV` : "—"}
        sub={remote ? `${toMrv(remote.queuedWithdrawals)} MRV waiting to be withdrawn · ${pct(remote.dailyReleased, remote.dailyCap)} of today's limit used` : "Loading"}
      />
      <Tile label="Guardians" value={guardianValue} sub={sameSet === null ? "Loading" : sameSet ? "Same guardians on both chains" : "Different guardians on each chain"} />
      <Tile
        label="Relayer"
        value={relayer.status ? (relayer.status.ok ? "Online" : "Degraded") : relayer.seenAt ? "Unreachable" : "—"}
        sub={relayer.status ? `${relayer.status.pendingMessages ?? 0} in progress · checked ${ago(relayer.seenAt)}` : relayer.seenAt ? `Last seen ${ago(relayer.seenAt)}` : "Checking"}
      />
    </section>
  );
}
