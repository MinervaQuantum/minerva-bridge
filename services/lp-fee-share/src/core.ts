/**
 * Pure accounting for the LP fee share: which week is due, which transfers count, and how much
 * MRV goes to the liquidity providers. No I/O here, so every rule is unit-tested.
 */

export const BPS = 10_000n;

export interface FeeMessage {
  messageHash: string;
  /** Fee in MRV wei (18 decimals on both sides of the bridge). */
  fee: bigint;
  firstObservedAt: Date;
}

export interface ShareSettings {
  bps: bigint;
  intervalSeconds: number;
  /** Transfers first seen before this moment never count. */
  countsFrom: Date;
}

/** The most recent payout boundary at or before `now`, aligned to the Unix epoch like the reward epochs. */
export function periodEnd(now: Date, intervalSeconds: number): Date {
  const seconds = Math.floor(now.getTime() / 1000);
  return new Date((seconds - (seconds % intervalSeconds)) * 1000);
}

export function nextPeriodEnd(now: Date, intervalSeconds: number): Date {
  return new Date(periodEnd(now, intervalSeconds).getTime() + intervalSeconds * 1000);
}

/** Executed transfers inside the program window that no earlier payout has covered. */
export function eligibleMessages(messages: FeeMessage[], paid: ReadonlySet<string>, settings: ShareSettings, end: Date): FeeMessage[] {
  return messages.filter(
    (m) =>
      !paid.has(m.messageHash.toLowerCase()) &&
      m.firstObservedAt.getTime() >= settings.countsFrom.getTime() &&
      m.firstObservedAt.getTime() < end.getTime(),
  );
}

export function lpShareOf(messages: FeeMessage[], bps: bigint): { feeTotal: bigint; lpAmount: bigint } {
  const feeTotal = messages.reduce((sum, m) => sum + m.fee, 0n);
  return { feeTotal, lpAmount: (feeTotal * bps) / BPS };
}

export type Decision =
  | { kind: "wait"; reason: string }
  | { kind: "skip"; reason: string; messages: FeeMessage[] }
  | { kind: "defer"; reason: string; lpAmount: bigint; feeTotal: bigint }
  | { kind: "pay"; messages: FeeMessage[]; lpAmount: bigint; feeTotal: bigint };

export interface ChainView {
  totalShares: bigint;
  payerMrv: bigint;
  payerEth: bigint;
  minPayerEth: bigint;
}

/**
 * What to do for the period ending at `end`. Fees stay owed (and roll into a later week) when there
 * are no LPs to receive them or the payer cannot cover them; nothing is ever paid twice because each
 * transfer is linked to the payout that covered it.
 */
export function decide(end: Date, alreadyDecided: boolean, eligible: FeeMessage[], settings: ShareSettings, chain: ChainView): Decision {
  if (end.getTime() <= settings.countsFrom.getTime()) return { kind: "wait", reason: "the program has not reached its first payout" };
  if (alreadyDecided) return { kind: "wait", reason: "this week is already settled" };
  const { feeTotal, lpAmount } = lpShareOf(eligible, settings.bps);
  if (lpAmount === 0n) return { kind: "skip", reason: eligible.length ? "fees round to zero" : "no executed transfers this week", messages: eligible };
  if (chain.totalShares === 0n) return { kind: "defer", reason: "the vault has no LPs yet; the share rolls into the next week", lpAmount, feeTotal };
  if (chain.payerMrv < lpAmount) return { kind: "defer", reason: "the payer holds less MRV than this week's share", lpAmount, feeTotal };
  if (chain.payerEth < chain.minPayerEth) return { kind: "defer", reason: "the payer has too little ETH for gas", lpAmount, feeTotal };
  return { kind: "pay", messages: eligible, lpAmount, feeTotal };
}
