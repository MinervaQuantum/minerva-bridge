import assert from "node:assert/strict";
import { monitorStatus } from "./index.js";

assert.equal(monitorStatus().ok, true);
assert.equal(monitorStatus().watchedSurfaces.includes("guardian-quorum"), true);

console.log("@minerva-bridge/bridge-monitor tests passed");
