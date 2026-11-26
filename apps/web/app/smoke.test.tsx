import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BridgeWorkspace, type Section } from "../components/BridgeWorkspace";

assert.equal(typeof BridgeWorkspace, "function");

const sections: Section[] = ["bridge", "liquidity", "rewards", "history", "status", "admin"];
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
assert.match(html.rewards, /time-weighted share/);
assert.match(html.rewards, /preview = claim/);
assert.match(html.liquidity, /burns your shares when you request it/);
assert.match(html.admin, /Attest cancellation/);

console.log("@minerva-bridge/web smoke tests passed");
