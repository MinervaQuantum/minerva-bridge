"use client";

import { useCallback, useEffect, useState } from "react";
import { concat, getAddress, type Hex } from "viem";
import { REFERRAL_SHARE } from "./deployments";
import { isEvmAddress } from "./format";

/**
 * Bridge referrals. A link with `?ref=<Robinhood Chain address>` is remembered in this browser for
 * 60 days (the latest link wins). When a transfer starts, the page appends 24 bytes to the deposit
 * call: the referrer's address and the tag "mrvr". The contracts ignore them; the fee-share service
 * reads them from the transaction and pays the referrer each week. The sender's fee is unchanged.
 */
const KEY = "minerva.bridge.referral.v1";
const MAX_AGE_MS = 60 * 24 * 60 * 60 * 1000;

export function referralSuffix(referrer: string): Hex {
  const tag = (REFERRAL_SHARE?.tag ?? "0x6d727672").replace(/^0x/, "");
  return `0x${referrer.slice(2).toLowerCase()}${tag}`;
}

/** The data to send: `data` plus the referral code, unless there is none or it would be a self-referral. */
export function withReferral(data: Hex, referrer: Hex | null, self: (string | undefined | null)[]): Hex {
  if (!referrer || !REFERRAL_SHARE) return data;
  if (self.some((a) => a && a.toLowerCase() === referrer.toLowerCase())) return data;
  return concat([data, referralSuffix(referrer)]);
}

/** Only the suffix, for wagmi's `dataSuffix`. */
export function referralDataSuffix(referrer: Hex | null, self: (string | undefined | null)[]): Hex | undefined {
  const data = withReferral("0x", referrer, self);
  return data === "0x" ? undefined : data;
}

function read(): Hex | null {
  try {
    const raw = window.localStorage.getItem(KEY);
    if (!raw) return null;
    const saved = JSON.parse(raw) as { address?: string; savedAt?: number };
    if (!saved.address || !isEvmAddress(saved.address) || !saved.savedAt || Date.now() - saved.savedAt > MAX_AGE_MS) return null;
    return getAddress(saved.address);
  } catch {
    return null;
  }
}

/** Stores the `ref` of the current URL, if it is an address. Call once per page load. */
export function captureReferral(): Hex | null {
  if (typeof window === "undefined" || !REFERRAL_SHARE) return null;
  const ref = new URLSearchParams(window.location.search).get("ref")?.trim();
  if (ref && isEvmAddress(ref)) {
    try {
      window.localStorage.setItem(KEY, JSON.stringify({ address: getAddress(ref), savedAt: Date.now() }));
    } catch {
      // Private mode: the referral only lasts for this page.
      return getAddress(ref);
    }
  }
  return read();
}

export function useReferral(): { referrer: Hex | null; clear: () => void } {
  const [referrer, setReferrer] = useState<Hex | null>(null);
  useEffect(() => setReferrer(captureReferral()), []);
  const clear = useCallback(() => {
    try {
      window.localStorage.removeItem(KEY);
    } catch {
      // nothing stored
    }
    setReferrer(null);
  }, []);
  return { referrer, clear };
}

/** Mounted once in the layout so a referral link is remembered whichever page it opens. */
export function ReferralCapture() {
  useEffect(() => {
    captureReferral();
  }, []);
  return null;
}
