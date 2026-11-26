import assert from "node:assert/strict";
import {
  BRIDGE_MESSAGE_DOMAIN,
  DEFAULT_EPOCH_LENGTH_SECONDS,
  NATIVE_MRV_ASSET_ID,
  ZERO_BYTES32,
  defaultBridgeConfig,
  feeBpsForUtilization,
  getBridgeConfigFromEnv,
  hashBridgeMessage,
  quoteBridgeTransfer,
  minervaNativeBridgeDeploymentAddresses,
  sepoliaDeploymentAddresses,
} from "./index.js";

assert.equal(defaultBridgeConfig.minervaChainId, 77137);
assert.equal(defaultBridgeConfig.expiryMarginSeconds, 15 * 60);
assert.equal(defaultBridgeConfig.confirmationsMinerva, 50);
assert.equal(defaultBridgeConfig.confirmationsSepolia, 32);
assert.equal(defaultBridgeConfig.ethereumMrvAddress, sepoliaDeploymentAddresses.mrvToken);
assert.equal(defaultBridgeConfig.sepoliaDepositAdapter, sepoliaDeploymentAddresses.depositAdapter);
assert.equal(defaultBridgeConfig.minervaNativeBridgeVault, minervaNativeBridgeDeploymentAddresses.nativeBridgeVault);
assert.equal(defaultBridgeConfig.minervaMessageRegistry, minervaNativeBridgeDeploymentAddresses.messageRegistry);
assert.equal(NATIVE_MRV_ASSET_ID, "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE");
assert.equal(ZERO_BYTES32, "0x0000000000000000000000000000000000000000000000000000000000000000");
assert.equal(BRIDGE_MESSAGE_DOMAIN, "0x252fd9d3ebc1d3fe9893fbf84f15ebee1e328d5ae367318ecacba55d32f66b08");
assert.equal(DEFAULT_EPOCH_LENGTH_SECONDS, 604800);
assert.equal(feeBpsForUtilization(0), 20);
assert.equal(feeBpsForUtilization(8500), 125);
assert.equal(getBridgeConfigFromEnv().bridgeFeeBps, defaultBridgeConfig.bridgeFeeBps);

// Golden vector shared with contracts/test/MinervaNativeBridgeVault.t.sol (testGoldenBridgeMessageVectorMatchesTypescript).
const GOLDEN_VECTOR_SEPOLIA_MRV = "0x5987384F96b17B00571696141192Bdc91CcDAA84";
const messageHash = hashBridgeMessage({
  sourceChainId: 77138,
  destinationChainId: 11155111,
  sourceAsset: NATIVE_MRV_ASSET_ID,
  destinationAsset: GOLDEN_VECTOR_SEPOLIA_MRV,
  sender: "0x00000000000000000000000000000000000000a1",
  recipient: "0x00000000000000000000000000000000000000b2",
  amount: "99700000000000000000",
  fee: "300000000000000000",
  nonce: 1,
  deadline: 2000000000,
  sourceTxHash: ZERO_BYTES32,
});

assert.equal(messageHash, "0x7d05832b6f383e668c197ab3a015b8a6b369097116ffccee6b3a8cc1bbdf0805");
assert.notEqual(
  hashBridgeMessage({
    sourceChainId: 77138,
    destinationChainId: 11155111,
    sourceAsset: NATIVE_MRV_ASSET_ID,
    destinationAsset: GOLDEN_VECTOR_SEPOLIA_MRV,
    sender: "0x00000000000000000000000000000000000000a1",
    recipient: "0x00000000000000000000000000000000000000b3",
    amount: "99700000000000000000",
    fee: "300000000000000000",
    nonce: 1,
    deadline: 2000000000,
    sourceTxHash: ZERO_BYTES32,
  }),
  messageHash,
);

assert.deepEqual(
  quoteBridgeTransfer({
    direction: "minerva_to_sepolia",
    amountWei: "100000000000000000000",
    availableLiquidityWei: "1000000000000000000000",
    config: defaultBridgeConfig,
  }).canBridge,
  true,
);

console.log("@minerva-bridge/bridge-config tests passed");
