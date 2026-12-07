import assert from "node:assert/strict";
import { decide, eligibleMessages, lpShareOf, nextPeriodEnd, periodEnd, type FeeMessage, type ShareSettings } from "./core.js";

const WEEK = 604_800;
const MRV = 10n ** 18n;
const settings: ShareSettings = { bps: 5000n, intervalSeconds: WEEK, countsFrom: new Date("2026-12-07T00:00:00Z") };
const chain = { totalShares: 10n * MRV, payerMrv: 1_000n * MRV, payerEth: 10n ** 16n, minPayerEth: 10n ** 14n };

// Boundaries are aligned to the Unix epoch (Thursdays 00:00 UTC), like the reward epochs.
const end = periodEnd(new Date("2026-12-12T15:00:00Z"), WEEK);
assert.equal(end.toISOString(), "2026-12-10T00:00:00.000Z");
assert.equal(nextPeriodEnd(new Date("2026-12-12T15:00:00Z"), WEEK).toISOString(), "2026-12-17T00:00:00.000Z");
assert.equal(periodEnd(new Date("2026-12-10T00:00:00Z"), WEEK).toISOString(), "2026-12-10T00:00:00.000Z");

const msg = (hash: string, fee: bigint, at: string): FeeMessage => ({ messageHash: hash, fee, firstObservedAt: new Date(at) });
const messages = [
  msg("0xAA", 3n * MRV, "2026-12-06T23:59:59Z"), // before the program: never counts
  msg("0xbb", 3n * MRV, "2026-12-07T10:00:00Z"),
  msg("0xcc", 1n * MRV, "2026-12-09T23:59:59Z"),
  msg("0xdd", 5n * MRV, "2026-12-10T00:00:00Z"), // belongs to the next week
];

// Window and de-duplication (case-insensitive hashes).
const eligible = eligibleMessages(messages, new Set(["0xcc"]), settings, end);
assert.deepEqual(eligible.map((m) => m.messageHash), ["0xbb"]);
assert.deepEqual(eligibleMessages(messages, new Set(), settings, end).map((m) => m.messageHash), ["0xbb", "0xcc"]);

// 50 % of the fees, rounded down in wei.
assert.deepEqual(lpShareOf([msg("x", 3n, "2026-12-08T00:00:00Z")], 5000n), { feeTotal: 3n, lpAmount: 1n });
assert.equal(lpShareOf(eligibleMessages(messages, new Set(), settings, end), 5000n).lpAmount, 2n * MRV);

// Decisions.
const all = eligibleMessages(messages, new Set(), settings, end);
assert.equal(decide(new Date("2026-12-03T00:00:00Z"), false, all, settings, chain).kind, "wait");
assert.equal(decide(end, true, all, settings, chain).kind, "wait");
assert.equal(decide(end, false, [], settings, chain).kind, "skip");
assert.equal(decide(end, false, all, settings, { ...chain, totalShares: 0n }).kind, "defer");
assert.equal(decide(end, false, all, settings, { ...chain, payerMrv: MRV }).kind, "defer");
assert.equal(decide(end, false, all, settings, { ...chain, payerEth: 0n }).kind, "defer");
const pay = decide(end, false, all, settings, chain);
assert.equal(pay.kind, "pay");
if (pay.kind === "pay") {
  assert.equal(pay.lpAmount, 2n * MRV);
  assert.equal(pay.feeTotal, 4n * MRV);
  assert.equal(pay.messages.length, 2);
}

console.log("lp-fee-share core: ok");
