/**
 * Pure rules for the bridge referral share. A referral is recorded on-chain by the sender: the
 * bridge page appends a 24-byte code to the deposit call's data (20-byte referrer address, then the
 * 4-byte tag "mrvr"). Solidity ignores trailing call data, so the contracts are unchanged, and only
 * the sender of a transfer can attach a referrer to it.
 *
 * Each week the referrer is paid `bps` of the fee of every executed transfer they referred, in MRV
 * on Robinhood Chain, from the fee-share payer (on top of the LP share, not out of it).
 */

export const REFERRAL_TAG = "6d727672"; // "mrvr"
const SUFFIX_HEX = 40 + REFERRAL_TAG.length; // 24 bytes
const ZERO = "0x0000000000000000000000000000000000000000";

export function isAddress(value: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(value);
}

/** The bytes the sender appends to the deposit call to name `referrer`. */
export function referralSuffix(referrer: string): `0x${string}` {
  if (!isAddress(referrer)) throw new Error(`not an address: ${referrer}`);
  return `0x${referrer.slice(2).toLowerCase()}${REFERRAL_TAG}`;
}

/**
 * The referrer named by a call's data, or null. ABI-encoded calls are 4 + 32·k bytes, so a code is
 * only accepted when exactly 24 extra bytes follow the arguments; a deadline that happens to end in
 * the tag cannot be misread as a referral.
 */
export function parseReferral(input: string | undefined | null): string | null {
  if (!input) return null;
  const hex = input.toLowerCase().replace(/^0x/, "");
  if (hex.length % 2 !== 0) return null;
  const bytes = hex.length / 2;
  if (bytes < 4 + 24 || (bytes - 4) % 32 !== 24) return null;
  if (!hex.endsWith(REFERRAL_TAG)) return null;
  const address = `0x${hex.slice(hex.length - SUFFIX_HEX, hex.length - REFERRAL_TAG.length)}`;
  return address === ZERO ? null : address;
}

/** A referral counts unless the referrer is the transfer's own sender or recipient, or excluded (payer, vaults). */
export function countsAsReferral(referrer: string | null, sender: string, recipient: string, excluded: ReadonlySet<string>): referrer is string {
  if (!referrer) return false;
  const r = referrer.toLowerCase();
  return r !== sender.toLowerCase() && r !== recipient.toLowerCase() && !excluded.has(r);
}

export interface Attribution {
  messageHash: string;
  referrer: string;
  fee: bigint;
  firstObservedAt: Date;
}

export interface ReferralSettings {
  bps: bigint;
  countsFrom: Date;
  minPayoutWei: bigint;
}

export interface ReferrerDue {
  referrer: string;
  messages: Attribution[];
  feeTotal: bigint;
  amount: bigint;
}

/**
 * What each referrer is owed for transfers first seen before `end` and not yet paid, grouped by
 * referrer. Amounts below the minimum stay owed and roll into a later week.
 */
export function referralDues(attributions: Attribution[], paid: ReadonlySet<string>, settings: ReferralSettings, end: Date): { due: ReferrerDue[]; below: ReferrerDue[] } {
  const groups = new Map<string, ReferrerDue>();
  for (const a of attributions) {
    if (paid.has(a.messageHash.toLowerCase())) continue;
    if (a.firstObservedAt.getTime() < settings.countsFrom.getTime() || a.firstObservedAt.getTime() >= end.getTime()) continue;
    const key = a.referrer.toLowerCase();
    const group = groups.get(key) ?? { referrer: key, messages: [], feeTotal: 0n, amount: 0n };
    group.messages.push(a);
    group.feeTotal += a.fee;
    groups.set(key, group);
  }
  const due: ReferrerDue[] = [];
  const below: ReferrerDue[] = [];
  for (const group of groups.values()) {
    group.amount = (group.feeTotal * settings.bps) / 10_000n;
    if (group.amount === 0n || group.amount < settings.minPayoutWei) below.push(group);
    else due.push(group);
  }
  due.sort((a, b) => (a.referrer < b.referrer ? -1 : 1));
  return { due, below };
}
