import assert from "node:assert/strict";
import fs from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BridgeWorkspace, type Section } from "../components/BridgeWorkspace";
import { referralSuffix, withReferral } from "../lib/referral";

assert.equal(typeof BridgeWorkspace, "function");

const sections: Section[] = ["bridge", "history", "status", "admin"];
const html = Object.fromEntries(
  sections.map((section) => [section, renderToStaticMarkup(React.createElement(BridgeWorkspace, { active: section }))]),
);

// Refunds are attested, never timed (Phase 2 bridge safety).
for (const section of sections) {
  assert.ok(!/after timeout/i.test(html[section]), `${section} still promises a timer refund`);
  assert.ok(!/refund mode/i.test(html[section]), `${section} still offers refund mode`);
}
assert.match(html.history, /Expired/);
assert.match(html.history, /Cancelled/);
assert.match(html.history, /guardian-attested cancellation/);
assert.match(html.status, /Expired after \+15 min/);
assert.match(html.admin, /Attest cancellation/);

// /liquidity (components/LiquidityExperience.tsx) needs wallet providers to render; guard its copy instead.
const liquidity = fs.readFileSync(new URL("../components/LiquidityExperience.tsx", import.meta.url), "utf8");
assert.match(liquidity, /There is no promised rate/);
assert.ok(!/\bAPY\b|\bAPR\b|\bstak(e|ing)\b/i.test(liquidity.replace(/\/\/.*$/gm, "")), "the liquidity page must not promise a rate or call deposits staking");

// The stats and referral pages make the same promise: no rate, no staking.
for (const file of ["StatsExperience.tsx", "ReferExperience.tsx"]) {
  const source = fs.readFileSync(new URL(`../components/${file}`, import.meta.url), "utf8").replace(/\/\/.*$/gm, "");
  assert.ok(!/\bAPY\b|\bAPR\b|\byield\b|\bstak(e|ing)\b/i.test(source), `${file} must not promise a rate or talk about staking`);
}
const refer = fs.readFileSync(new URL("../components/ReferExperience.tsx", import.meta.url), "utf8");
assert.match(refer, /Their fee stays the same/);
assert.match(refer, /There is no fixed rate/);

// The referral code the page appends is the one the payout service parses (services/lp-fee-share/src/referral.ts).
const REF = "0x1111111111111111111111111111111111111111";
assert.equal(referralSuffix(REF.toUpperCase().replace("0X", "0x")), "0x11111111111111111111111111111111111111116d727672");
assert.equal(withReferral("0xabcdef01", null, []), "0xabcdef01");
assert.equal(withReferral("0xabcdef01", REF, [REF]), "0xabcdef01", "self-referrals are not sent");

console.log("@minerva-bridge/web smoke tests passed");
