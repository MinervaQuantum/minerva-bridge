import assert from "node:assert/strict";
import { currentEpoch, finalizerStatus } from "./index.js";

assert.equal(finalizerStatus().ok, true);
assert.equal(currentEpoch().finalizerMode, "keeper-shell");

console.log("@minerva-bridge/epoch-finalizer tests passed");
