import assert from "node:assert/strict";
import {
  bridgeConfigSnapshot,
  bridgeLiquiditySnapshot,
  bridgeMessageSnapshot,
  currentEpochSnapshot,
  finalitySnapshot,
  userVaultSnapshot,
} from "./index.js";

assert.equal(bridgeLiquiditySnapshot().noWMRV, true);
assert.equal(bridgeLiquiditySnapshot().nativeAssetId, "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE");
assert.equal(bridgeConfigSnapshot().chainIds.sepolia, 11155111);
assert.equal(bridgeConfigSnapshot().finality.minervaConfirmations, 50);
assert.equal(bridgeMessageSnapshot("0xabc").status, "Unknown");
assert.equal(finalitySnapshot(77137, "0xtx").requiredConfirmations, 50);
assert.equal(userVaultSnapshot("0xabc").address, "0xabc");
assert.equal(currentEpochSnapshot().finalized, false);

console.log("@minerva-bridge/bridge-indexer tests passed");
