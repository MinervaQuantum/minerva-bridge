import assert from "node:assert/strict";
import {
  BRIDGE_MESSAGE_DOMAIN,
  DEFAULT_EPOCH_LENGTH_SECONDS,
  NATIVE_MRV_ASSET_ID,
  ZERO_ADDRESS,
  ZERO_BYTES32,
  defaultBridgeConfig,
  describeFinality,
  directionBetween,
  feeBpsForUtilization,
  finalizedBlockFor,
  getBridgeConfigFromEnv,
  hashBridgeMessage,
  inboundDirection,
  isMinervaOutbound,
  outboundDirection,
  quoteBridgeTransfer,
  remoteChainById,
  remoteChainEnvName,
  remoteChainFromEnv,
  remoteChainProfiles,
  remoteKeyOfDirection,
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
assert.equal(defaultBridgeConfig.remoteChains.length, 1);
assert.equal(defaultBridgeConfig.defaultRemoteChainKey, "sepolia");
assert.equal(NATIVE_MRV_ASSET_ID, "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE");
assert.equal(ZERO_BYTES32, "0x0000000000000000000000000000000000000000000000000000000000000000");
assert.equal(BRIDGE_MESSAGE_DOMAIN, "0x252fd9d3ebc1d3fe9893fbf84f15ebee1e328d5ae367318ecacba55d32f66b08");
assert.equal(DEFAULT_EPOCH_LENGTH_SECONDS, 604800);
assert.equal(feeBpsForUtilization(0), 20);
assert.equal(feeBpsForUtilization(8500), 125);
assert.equal(getBridgeConfigFromEnv().bridgeFeeBps, defaultBridgeConfig.bridgeFeeBps);

// Remote chain profiles: Robinhood Chain is an Arbitrum Orbit rollup with finalized-tag finality.
{
  const testnet = remoteChainProfiles["robinhood-testnet"];
  assert.equal(testnet.chainId, 46630);
  assert.equal(testnet.rollup?.stack, "arbitrum-orbit");
  assert.equal(testnet.rollup?.parentChainId, 11155111);
  assert.equal(testnet.finality.kind, "finalized-tag");
  assert.equal(testnet.deployed, false);
  const mainnet = remoteChainProfiles.robinhood;
  assert.equal(mainnet.chainId, 4663);
  assert.equal(mainnet.rollup?.parentChainId, 1);
  assert.equal(mainnet.testnet, false);
  assert.equal(remoteChainProfiles.sepolia.finality.kind, "confirmations");
  assert.equal(describeFinality(testnet.finality).includes("finalized tag"), true);
}

// Direction helpers round-trip through the chain key.
assert.equal(outboundDirection(remoteChainProfiles["robinhood-testnet"]), "minerva_to_robinhood_testnet");
assert.equal(inboundDirection(remoteChainProfiles.robinhood), "robinhood_to_minerva");
assert.equal(remoteKeyOfDirection("minerva_to_robinhood_testnet"), "robinhood-testnet");
assert.equal(remoteKeyOfDirection("sepolia_to_minerva"), "sepolia");
assert.equal(remoteKeyOfDirection("minerva_to_unknown"), undefined);
assert.equal(isMinervaOutbound("minerva_to_sepolia"), true);
assert.equal(isMinervaOutbound("robinhood_to_minerva"), false);

// Finality arithmetic.
assert.equal(finalizedBlockFor({ kind: "confirmations", confirmations: 32 }, 1000), 968);
assert.equal(finalizedBlockFor({ kind: "finalized-tag", minConfirmations: 64 }, 1000, 900), 900);
assert.equal(finalizedBlockFor({ kind: "finalized-tag", minConfirmations: 64 }, 1000, 990), 936);
assert.equal(finalizedBlockFor({ kind: "finalized-tag", minConfirmations: 64 }, 1000), -1);

// Environment: enabling Robinhood Chain testnet beside Sepolia, with addresses from BRIDGE_<KEY>_* variables.
{
  process.env.BRIDGE_REMOTE_CHAINS = "sepolia,robinhood-testnet";
  process.env.BRIDGE_DEFAULT_REMOTE_CHAIN = "robinhood-testnet";
  process.env[remoteChainEnvName("robinhood-testnet", "MRV_TOKEN")] = "0x00000000000000000000000000000000000000Ad";
  process.env[remoteChainEnvName("robinhood-testnet", "LIQUIDITY_VAULT")] = "0x00000000000000000000000000000000000000Af";
  process.env[remoteChainEnvName("robinhood-testnet", "DEPOSIT_ADAPTER")] = "0x00000000000000000000000000000000000000Ae";
  process.env[remoteChainEnvName("robinhood-testnet", "MIN_CONFIRMATIONS")] = "128";
  process.env.SEPOLIA_RPC_URL = "https://sepolia.example";
  const config = getBridgeConfigFromEnv();
  assert.equal(config.remoteChains.length, 2);
  assert.equal(config.defaultRemoteChainKey, "robinhood-testnet");
  // The single-chain fields mirror the default remote chain.
  assert.equal(config.sepoliaChainId, 46630);
  assert.equal(config.sepoliaMrvToken, "0x00000000000000000000000000000000000000Ad");
  assert.equal(config.confirmationsSepolia, 128);
  const robinhood = remoteChainById(config, 46630);
  assert.ok(robinhood);
  assert.equal(robinhood.deployed, true);
  assert.equal(robinhood.finality.kind, "finalized-tag");
  assert.equal(robinhood.finality.kind === "finalized-tag" && robinhood.finality.minConfirmations, 128);
  assert.equal(remoteChainById(config, 11155111)?.rpcUrl, "https://sepolia.example");
  assert.equal(directionBetween(config, 77137, 46630), "minerva_to_robinhood_testnet");
  assert.equal(directionBetween(config, 46630, 77137), "robinhood_testnet_to_minerva");
  assert.equal(directionBetween(config, 46630, 11155111), undefined);

  const quote = quoteBridgeTransfer({
    direction: "robinhood_testnet_to_minerva",
    amountWei: "100000000000000000000",
    availableLiquidityWei: "1000000000000000000000",
    config,
  });
  assert.equal(quote.remoteChainId, 46630);
  assert.equal(quote.estimatedSourceConfirmations, 128);
  assert.equal(quote.estimatedTimeSeconds, remoteChainProfiles["robinhood-testnet"].expectedFinalitySeconds);

  process.env.BRIDGE_REMOTE_CHAINS = "sepolia,mars";
  assert.throws(() => getBridgeConfigFromEnv(), /unknown chains: mars/);
  delete process.env.BRIDGE_REMOTE_CHAINS;
  delete process.env.BRIDGE_DEFAULT_REMOTE_CHAIN;
  delete process.env.SEPOLIA_RPC_URL;
  // Robinhood Chain mainnet ships its deployed addresses but stays dormant until an operator opens it.
  assert.equal(remoteChainFromEnv("robinhood").deployed, false);
  assert.equal(remoteChainFromEnv("robinhood").mrvToken, "0xBCc08d83dEFafd003ec20dBAB1De2bf9E9E5E880");
  assert.equal(remoteChainFromEnv("robinhood").depositAdapter, "0xB0E7dF10A93F4cbb49AF21CD433cFF661A19cD9e");
  process.env.BRIDGE_ROBINHOOD_DEPLOYED = "1";
  assert.equal(remoteChainFromEnv("robinhood").deployed, true);
  process.env.BRIDGE_ROBINHOOD_DEPLOYED = "0";
  assert.equal(remoteChainFromEnv("robinhood").deployed, false);
  delete process.env.BRIDGE_ROBINHOOD_DEPLOYED;
  assert.equal(remoteChainFromEnv("ethereum").deployed, false);
  assert.equal(remoteChainFromEnv("ethereum").depositAdapter, ZERO_ADDRESS);
}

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

// Fast lane: off by default; enabled by an amount cap; the quote reports the lane and a short estimate.
{
  const { fastLaneEnabled, fastLaneEligible, fastLaneOpen, fastLaneConfirmations, fastLaneEstimateSeconds, describeFastLane } = await import("./index.js");
  assert.equal(fastLaneEnabled(defaultBridgeConfig), false);
  assert.equal(fastLaneEligible(defaultBridgeConfig, "1"), false);
  assert.equal(describeFastLane(defaultBridgeConfig).enabled, false);

  process.env.BRIDGE_FAST_LANE_MAX_MRV_WEI = "1000000000000000000000";
  process.env.BRIDGE_FAST_LANE_MAX_EXPOSURE_MRV_WEI = "5000000000000000000000";
  process.env.BRIDGE_FAST_LANE_REMOTE_CONFIRMATIONS = "2";
  process.env.RELAYER_POLL_INTERVAL_MS = "2000";
  const fastConfig = getBridgeConfigFromEnv();
  assert.equal(fastLaneEnabled(fastConfig), true);
  assert.equal(fastConfig.fastLane.maxExposureWei, "5000000000000000000000");
  assert.equal(fastLaneEligible(fastConfig, "1000000000000000000000"), true);
  assert.equal(fastLaneEligible(fastConfig, "1000000000000000000001"), false);
  assert.equal(fastLaneEligible(fastConfig, "0"), false);
  assert.equal(fastLaneConfirmations(fastConfig, "minerva_to_sepolia"), 1);
  assert.equal(fastLaneConfirmations(fastConfig, "sepolia_to_minerva"), 2);
  // Sepolia -> Minerva on the fast lane: one extra 12 s block, a 2 s poll, an 11 s Minerva block, slack.
  assert.equal(fastLaneEstimateSeconds(fastConfig, "sepolia_to_minerva", remoteChainProfiles.sepolia), 27);

  const fastQuote = quoteBridgeTransfer({ direction: "sepolia_to_minerva", amountWei: "100000000000000000000", availableLiquidityWei: "1000000000000000000000", config: fastConfig });
  assert.equal(fastQuote.lane, "fast");
  assert.equal(fastQuote.estimatedSourceConfirmations, 2);
  assert.equal(fastQuote.estimatedTimeSeconds, 27);
  const slowQuote = quoteBridgeTransfer({ direction: "sepolia_to_minerva", amountWei: "2000000000000000000000", availableLiquidityWei: "10000000000000000000000", config: fastConfig });
  assert.equal(slowQuote.lane, "final");
  assert.equal(slowQuote.estimatedSourceConfirmations, 32);
  assert.equal(slowQuote.estimatedTimeSeconds, remoteChainProfiles.sepolia.expectedFinalitySeconds);

  // Outbound lane closed on its own: fast confirmations not below the full Minerva count.
  assert.equal(describeFastLane(fastConfig).minervaOutbound, true);
  process.env.MINERVA_CONFIRMATIONS = "360";
  process.env.BRIDGE_FAST_LANE_MINERVA_CONFIRMATIONS = "360";
  const inboundOnly = getBridgeConfigFromEnv();
  assert.equal(fastLaneOpen(inboundOnly, "sepolia_to_minerva"), true);
  assert.equal(fastLaneOpen(inboundOnly, "minerva_to_sepolia"), false);
  assert.equal(fastLaneEligible(inboundOnly, "1000000000000000000", "sepolia_to_minerva"), true);
  assert.equal(fastLaneEligible(inboundOnly, "1000000000000000000", "minerva_to_sepolia"), false);
  assert.equal(describeFastLane(inboundOnly).enabled, true);
  assert.equal(describeFastLane(inboundOnly).minervaOutbound, false);
  const outQuote = quoteBridgeTransfer({ direction: "minerva_to_sepolia", amountWei: "100000000000000000000", availableLiquidityWei: "1000000000000000000000", config: inboundOnly });
  assert.equal(outQuote.lane, "final");
  assert.equal(outQuote.estimatedSourceConfirmations, 360);
  const inQuote = quoteBridgeTransfer({ direction: "sepolia_to_minerva", amountWei: "100000000000000000000", availableLiquidityWei: "1000000000000000000000", config: inboundOnly });
  assert.equal(inQuote.lane, "fast");
  delete process.env.MINERVA_CONFIRMATIONS;
  delete process.env.BRIDGE_FAST_LANE_MINERVA_CONFIRMATIONS;

  process.env.BRIDGE_FAST_LANE_MAX_MRV_WEI = "1.5";
  assert.throws(() => getBridgeConfigFromEnv(), /non-negative integer wei/);
  delete process.env.BRIDGE_FAST_LANE_MAX_MRV_WEI;
  delete process.env.BRIDGE_FAST_LANE_MAX_EXPOSURE_MRV_WEI;
  delete process.env.BRIDGE_FAST_LANE_REMOTE_CONFIRMATIONS;
  delete process.env.RELAYER_POLL_INTERVAL_MS;
}

console.log("@minerva-bridge/bridge-config tests passed");
