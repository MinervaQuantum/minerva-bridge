import assert from "node:assert/strict";
import { encodeFunctionData, parseAbi, concat } from "viem";
import { countsAsReferral, parseReferral, referralDues, referralSuffix, type Attribution } from "./referral.js";

const MRV = 10n ** 18n;
const REF = "0x1111111111111111111111111111111111111111";
const USER = "0x2222222222222222222222222222222222222222";

// The two calls that start a transfer, with and without a code.
const abi = parseAbi([
  "function bridgeToMinerva(address minervaRecipient, uint256 amount, uint256 deadline)",
  "function lockNativeMRVTo(uint256 destinationChainId, address remoteRecipient, uint256 deadline)",
]);
const inbound = encodeFunctionData({ abi, functionName: "bridgeToMinerva", args: [USER, 5n * MRV, 1_900_000_000n] });
const outbound = encodeFunctionData({ abi, functionName: "lockNativeMRVTo", args: [4663n, USER, 1_900_000_000n] });

assert.equal(referralSuffix(REF), "0x11111111111111111111111111111111111111116d727672");
assert.equal(parseReferral(concat([inbound, referralSuffix(REF)])), REF);
assert.equal(parseReferral(concat([outbound, referralSuffix(REF.toUpperCase().replace("0X", "0x"))])), REF);
assert.equal(parseReferral(inbound), null);
assert.equal(parseReferral(outbound), null);
assert.equal(parseReferral(null), null);
assert.equal(parseReferral("0x"), null);

// A deadline whose low bytes equal the tag is not a referral: no 24 extra bytes follow the arguments.
const tagDeadline = encodeFunctionData({ abi, functionName: "lockNativeMRVTo", args: [4663n, USER, 0x6d727672n] });
assert.ok(tagDeadline.endsWith("6d727672"));
assert.equal(parseReferral(tagDeadline), null);

// Wrong tag, zero referrer, odd extra length.
assert.equal(parseReferral(concat([inbound, "0x11111111111111111111111111111111111111116d727673"])), null);
assert.equal(parseReferral(concat([inbound, referralSuffix("0x0000000000000000000000000000000000000000")])), null);
assert.equal(parseReferral(concat([inbound, "0x00", referralSuffix(REF)])), null);

// Self-referral and excluded addresses never count.
const excluded = new Set(["0x3333333333333333333333333333333333333333"]);
assert.equal(countsAsReferral(REF, USER, USER, excluded), true);
assert.equal(countsAsReferral(REF, REF.toUpperCase().replace("0X", "0x"), USER, excluded), false);
assert.equal(countsAsReferral(REF, USER, REF, excluded), false);
assert.equal(countsAsReferral("0x3333333333333333333333333333333333333333", USER, USER, excluded), false);
assert.equal(countsAsReferral(null, USER, USER, excluded), false);

// Weekly dues: window, de-duplication, 10 %, minimum.
const settings = { bps: 1000n, countsFrom: new Date("2026-12-07T00:00:00Z"), minPayoutWei: MRV / 10n };
const end = new Date("2026-12-10T00:00:00Z");
const a = (hash: string, referrer: string, fee: bigint, at: string): Attribution => ({ messageHash: hash, referrer, fee, firstObservedAt: new Date(at) });
const OTHER = "0x4444444444444444444444444444444444444444";
const list = [
  a("0x01", REF, 3n * MRV, "2026-12-06T12:00:00Z"), // before the program
  a("0x02", REF, 3n * MRV, "2026-12-07T12:00:00Z"),
  a("0x03", REF.toUpperCase().replace("0X", "0x"), 2n * MRV, "2026-12-08T12:00:00Z"),
  a("0x04", REF, 9n * MRV, "2026-12-10T00:00:00Z"), // next week
  a("0x05", OTHER, MRV / 2n, "2026-12-08T12:00:00Z"), // 0.05 MRV: below the 0.1 minimum
  a("0x06", OTHER, 4n * MRV, "2026-12-08T13:00:00Z"),
];
const { due, below } = referralDues(list, new Set(["0x06"]), settings, end);
assert.deepEqual(due.map((d) => [d.referrer, d.amount, d.messages.map((m) => m.messageHash)]), [[REF, MRV / 2n, ["0x02", "0x03"]]]);
assert.deepEqual(below.map((d) => [d.referrer, d.amount]), [[OTHER, MRV / 20n]]);

console.log("lp-fee-share referral: ok");
