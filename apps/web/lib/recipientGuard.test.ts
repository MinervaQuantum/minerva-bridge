import assert from "node:assert/strict";
import { classifyRecipient, type RecipientContext } from "./recipientGuard";

const TOKEN = "0xBCc08d83dEFafd003ec20dBAB1De2bf9E9E5E880";
const RABBY = "0x1111111111111111111111111111111111111111";
const MINERVA = "0x2222222222222222222222222222222222222222";
const OTHER = "0x3333333333333333333333333333333333333333";
const base = (direction: RecipientContext["direction"], recipient: string): RecipientContext => ({
  direction, recipient, remoteName: "Robinhood Chain", minervaAddress: MINERVA, remoteAddress: RABBY,
  knownContracts: [TOKEN, "0xB0E7dF10A93F4cbb49AF21CD433cFF661A19cD9e", "0xA69b9c5c46431C746a0761c8D1F48452c39D999a", "0x0000000000000000000000000000000000000303"],
});
const s = (d: RecipientContext["direction"], r: string, f = {}) => classifyRecipient(base(d, r), f).status;

// To Minerva
assert.equal(s("toMinerva", MINERVA), "ok", "connected Minerva Wallet");
assert.equal(s("toMinerva", TOKEN, { remoteHasCode: true }), "block", "the 5 December incident: token contract");
assert.equal(s("toMinerva", TOKEN), "block", "token contract even if RPC facts are missing");
assert.equal(s("toMinerva", "0x0000000000000000000000000000000000000303"), "block", "Minerva vault");
assert.equal(s("toMinerva", "0x0000000000000000000000000000000000004D00"), "block", "precompile range");
assert.equal(s("toMinerva", RABBY), "block", "connected Rabby wallet");
assert.equal(s("toMinerva", OTHER, { remoteHasCode: true }), "block", "contract on Robinhood");
assert.equal(s("toMinerva", OTHER, { remoteNonce: 4n }), "block", "ECDSA wallet active on Robinhood");
assert.equal(s("toMinerva", OTHER, { remoteNonce: 0n, minervaNonce: 3n }), "ok", "Minerva account that has sent transactions");
assert.equal(s("toMinerva", OTHER, { minervaControlRecord: true }), "ok", "deployed Minerva account");
assert.equal(s("toMinerva", OTHER, { remoteNonce: 0n, minervaNonce: 0n, minervaHasCode: true }), "confirm", "contract on Minerva");
assert.equal(s("toMinerva", OTHER, { remoteNonce: 0n, minervaNonce: 0n }), "confirm", "fresh address: must confirm");
assert.equal(s("toMinerva", OTHER, {}), "confirm", "RPC failure: must confirm, never silently ok");

// To Robinhood Chain
assert.equal(s("toRemote", RABBY), "ok", "connected Robinhood wallet");
assert.equal(s("toRemote", MINERVA), "block", "own Minerva address");
assert.equal(s("toRemote", TOKEN), "block", "token contract");
assert.equal(s("toRemote", OTHER, { minervaNonce: 2n }), "block", "a Minerva account has no key on Robinhood");
assert.equal(s("toRemote", OTHER, { minervaControlRecord: true }), "block", "deployed Minerva account");
assert.equal(s("toRemote", OTHER, { remoteNonce: 9n }), "ok", "active Robinhood wallet");
assert.equal(s("toRemote", OTHER, { remoteNonce: 0n, remoteHasCode: true }), "confirm", "contract such as a Safe");
assert.equal(s("toRemote", OTHER, { remoteNonce: 0n }), "confirm", "fresh Robinhood address");
console.log("recipient guard: 21 cases passed");
