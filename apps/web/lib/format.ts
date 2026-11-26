import { formatUnits, parseUnits } from "viem";

export const MRV_DECIMALS = 18;

export function toMrv(wei: bigint | string, maxFrac = 4): string {
  const v = typeof wei === "bigint" ? wei : BigInt(wei || "0");
  const s = formatUnits(v, MRV_DECIMALS);
  const [whole, frac = ""] = s.split(".");
  const wholeFmt = BigInt(whole).toLocaleString("en-US");
  const fracTrim = frac.slice(0, maxFrac).replace(/0+$/, "");
  return fracTrim ? `${wholeFmt}.${fracTrim}` : wholeFmt;
}

export function toMrvCompact(wei: bigint | string): string {
  const v = Number(formatUnits(typeof wei === "bigint" ? wei : BigInt(wei || "0"), MRV_DECIMALS));
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return v.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

/** Parse a user MRV string to wei; returns 0n on invalid input. */
export function parseMrv(input: string): bigint {
  const cleaned = input.trim().replace(/,/g, "");
  if (!cleaned || !/^\d*\.?\d*$/.test(cleaned)) return 0n;
  try {
    return parseUnits(cleaned, MRV_DECIMALS);
  } catch {
    return 0n;
  }
}

export function truncate(s: string | undefined | null, head = 6, tail = 4): string {
  if (!s) return "";
  if (s.length <= head + tail + 2) return s;
  return `${s.slice(0, head)}…${s.slice(-tail)}`;
}

export function isEvmAddress(s: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(s.trim());
}
