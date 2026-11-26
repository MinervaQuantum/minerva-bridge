"use client";

import { useEffect, useState } from "react";
import { defaultBridgeConfig } from "@minerva-bridge/bridge-config";
import { fetchLiquidity, type LiquiditySnapshot } from "@/lib/api";
import { toMrvCompact } from "@/lib/format";

export function StatsRow() {
  const [liq, setLiq] = useState<LiquiditySnapshot | null>(null);

  useEffect(() => {
    const ac = new AbortController();
    fetchLiquidity(ac.signal).then(setLiq);
    return () => ac.abort();
  }, []);

  const feeBps = liq?.currentBridgeFeeBps ?? defaultBridgeConfig.bridgeFeeBps;
  const available = liq?.sepoliaMRVAvailable;
  const dailyCap = defaultBridgeConfig.dailyReleaseCapMrvWei;
  const minAmt = defaultBridgeConfig.minBridgeAmountWei;

  return (
    <div className="mv-stats">
      <div className="mv-stat">
        <div className="k">Available liquidity</div>
        <div className="v">{available ? `${toMrvCompact(available)} MRV` : "—"}</div>
      </div>
      <div className="mv-stat">
        <div className="k">Bridge fee</div>
        <div className="v">{(feeBps / 100).toFixed(2)}%</div>
      </div>
      <div className="mv-stat">
        <div className="k">Min transfer</div>
        <div className="v">{toMrvCompact(minAmt)} MRV</div>
      </div>
      <div className="mv-stat">
        <div className="k">Daily cap</div>
        <div className="v">{toMrvCompact(dailyCap)} MRV</div>
      </div>
    </div>
  );
}
