"use client";

import { useCallback, useEffect, useState } from "react";

/** Reads from the fee-share service through /api/rewards (see app/api/rewards). Amounts are wei strings. */
export interface DirectionStats {
  count: number;
  volumeWei: string;
  feesWei: string;
  medianSeconds: number | null;
}

export interface RewardStats {
  updatedAt: string;
  vault: {
    address: string;
    chainId: number;
    lpInventoryWei: string;
    protocolInventoryWei: string;
    reservedWei: string;
    queuedWithdrawalsWei: string;
    availableWei: string;
    totalShares: string;
    shareValueWei: string;
  };
  lpShare: {
    bps: number;
    payer: string;
    intervalSeconds: number;
    countsFrom: string;
    nextPayoutAt: string;
    paidTotalWei: string;
    owedWei: string;
    payouts: { periodEnd: string; amountWei: string; tx: string | null }[];
  };
  referral: {
    bps: number;
    minPayoutWei: string;
    countsFrom: string;
    paidTotalWei: string;
    owedWei: string;
    referrers: number;
    referredTransfers: number;
  } | null;
  transfers: {
    count: number;
    volumeWei: string;
    feesWei: string;
    byDirection: { minerva_to_robinhood: DirectionStats; robinhood_to_minerva: DirectionStats };
  };
  weeks: { start: string; end: string; count: number; volumeWei: string; feesWei: string; lpPaidWei: string; referralPaidWei: string }[];
}

export interface ReferrerStats {
  address: string;
  link: string;
  referredTransfers: number;
  volumeWei: string;
  feesWei: string;
  paidWei: string;
  owedWei: string;
  payouts: { periodEnd: string; amountWei: string; tx: string | null; status: string }[];
}

const basePath = process.env.NEXT_PUBLIC_BASE_PATH?.trim().replace(/\/$/, "") ?? "";

export function rewardsUrl(path: string): string {
  return `${basePath}/api/rewards/${path}`;
}

/** Fetches `path` (null = nothing to fetch) and refreshes it every minute. */
export function useRewards<T>(path: string | null): { data: T | null; error: string | null; reload: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((n) => n + 1), []);

  useEffect(() => {
    if (!path) {
      setData(null);
      return;
    }
    let live = true;
    const load = async () => {
      try {
        const response = await fetch(rewardsUrl(path), { cache: "no-store" });
        const body = (await response.json()) as T & { error?: string };
        if (!live) return;
        if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
        setData(body);
        setError(null);
      } catch (e) {
        if (live) setError(e instanceof Error ? e.message : "The stats service did not answer.");
      }
    };
    void load();
    const timer = setInterval(load, 60_000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [path, tick]);

  return { data, error, reload };
}

export function shortDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
}
