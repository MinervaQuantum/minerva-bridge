import assert from "node:assert/strict";
import {
  ZERO_BYTES32,
  defaultBridgeConfig,
  hashBridgeMessage,
} from "@minerva-bridge/bridge-config";
import { observedMinervaLockEvent, minervaLockMessage, type BridgeEventArgs } from "./events.js";
import {
  destinationBridgeMessage,
  encodeMinervaReleaseData,
  encodeSepoliaReleaseData,
  executionReadiness,
  loadMinervaPQRelayerKey,
} from "./execution.js";
import {
  classifyLiquidity,
  createRelayerStore,
  markExecuted,
  markReorged,
  observeBridgeMessage,
  refreshFinality,
  relayerStatus,
  scannerCursorKey,
  updateScannerCursor,
  updateChainHead,
} from "./index.js";
import { hydrateRelayerStore, serializeRelayerStore } from "./persistence.js";

assert.equal(relayerStatus().ok, true);
assert.equal(relayerStatus().noWMRV, true);
assert.equal(relayerStatus().directions.length, 2);
assert.equal(relayerStatus().finality.minervaConfirmations, 50);

const store = createRelayerStore();
const observed = observeBridgeMessage(store, {
  messageHash: "0xmessage",
  direction: "minerva_to_sepolia",
  sourceChainId: 77138,
  destinationChainId: 11155111,
  sourceTxHash: "0xtx",
  encodedSourceTxHash: ZERO_BYTES32,
  sourceBlockNumber: 100,
  sender: "0xsender",
  recipient: "0xrecipient",
  amount: "100000000000000000000",
  fee: "300000000000000000",
  nonce: "1",
  deadline: 2000000000,
});

assert.equal(observed.status, "Observed");
assert.equal(observeBridgeMessage(store, { ...observed, sourceBlockNumber: 101 }).sourceBlockNumber, 100);
assert.equal(refreshFinality(observed, 120).status, "WaitingFinality");
assert.equal(refreshFinality(observed, 200).status, "Attested");
assert.equal(observed.sourceFinalized, true);
assert.equal(classifyLiquidity(observed, "1").status, "PendingLiquidity");
assert.equal(classifyLiquidity(observed, "1000000000000000000000").status, "ReadyToSubmit");
assert.equal(markExecuted(observed).status, "Executed");
assert.equal(markReorged(observed).status, "Reorged");

updateChainHead(store, 77138, 200, 50);
assert.equal(store.chainHeads.get(77138)?.finalizedBlock, 150);
updateScannerCursor(store, 77138, defaultBridgeConfig.minervaNativeBridgeVault, "NativeMRVLocked", 250);
assert.equal(
  store.scannerCursors.get(scannerCursorKey(77138, defaultBridgeConfig.minervaNativeBridgeVault, "NativeMRVLocked"))
    ?.lastScannedBlock,
  250,
);

const eventArgs: Omit<BridgeEventArgs, "messageHash"> = {
  nonce: 1n,
  sender: "0x00000000000000000000000000000000000000a1",
  recipient: "0x00000000000000000000000000000000000000b2",
  amount: 99_700_000_000_000_000_000n,
  fee: 300_000_000_000_000_000n,
  sourceChainId: 77138n,
  destinationChainId: 11155111n,
  deadline: 2_000_000_000n,
};
const eventMessage = minervaLockMessage({ ...eventArgs, messageHash: ZERO_BYTES32 }, defaultBridgeConfig);
const eventHash = hashBridgeMessage(eventMessage);
const observedEvent = observedMinervaLockEvent({
  args: { ...eventArgs, messageHash: eventHash },
  config: defaultBridgeConfig,
  transactionHash: "0x1111111111111111111111111111111111111111111111111111111111111111",
  blockHash: "0x2222222222222222222222222222222222222222222222222222222222222222",
  blockNumber: 123n,
  logIndex: 4,
});
assert.equal(observedEvent.messageHash, eventHash);
assert.equal(observedEvent.message.sourceTxHash, ZERO_BYTES32);
assert.equal(observedEvent.sourceTxHash, "0x1111111111111111111111111111111111111111111111111111111111111111");
const observedRecord = observeBridgeMessage(store, {
  messageHash: observedEvent.messageHash,
  direction: observedEvent.direction,
  sourceChainId: Number(observedEvent.message.sourceChainId),
  destinationChainId: Number(observedEvent.message.destinationChainId),
  sourceTxHash: observedEvent.sourceTxHash,
  encodedSourceTxHash: ZERO_BYTES32,
  sourceBlockNumber: observedEvent.sourceBlockNumber,
  sender: observedEvent.message.sender,
  recipient: observedEvent.message.recipient,
  amount: observedEvent.message.amount.toString(),
  fee: observedEvent.message.fee.toString(),
  nonce: observedEvent.message.nonce.toString(),
  deadline: Number(observedEvent.message.deadline),
});
assert.equal(destinationBridgeMessage(observedRecord).recipient, "0x00000000000000000000000000000000000000b2");
assert.equal(encodeSepoliaReleaseData(observedRecord, []).startsWith("0x"), true);

const sepoliaToMinervaHash = hashBridgeMessage({
  sourceChainId: defaultBridgeConfig.sepoliaChainId,
  destinationChainId: defaultBridgeConfig.minervaChainId,
  sourceAsset: defaultBridgeConfig.sepoliaMrvToken,
  destinationAsset: "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE",
  sender: "0x00000000000000000000000000000000000000a1",
  recipient: "0x00000000000000000000000000000000000000b2",
  amount: "99700000000000000000",
  fee: "300000000000000000",
  nonce: "2",
  deadline: 2_000_000_000,
  sourceTxHash: ZERO_BYTES32,
});
const sepoliaToMinervaRecord = observeBridgeMessage(store, {
  messageHash: sepoliaToMinervaHash,
  direction: "sepolia_to_minerva",
  sourceChainId: defaultBridgeConfig.sepoliaChainId,
  destinationChainId: defaultBridgeConfig.minervaChainId,
  sourceTxHash: "0x3333333333333333333333333333333333333333333333333333333333333333",
  encodedSourceTxHash: ZERO_BYTES32,
  sourceBlockNumber: 200,
  sender: "0x00000000000000000000000000000000000000a1",
  recipient: "0x00000000000000000000000000000000000000b2",
  amount: "99700000000000000000",
  fee: "300000000000000000",
  nonce: "2",
  deadline: 2_000_000_000,
});
assert.equal(destinationBridgeMessage(sepoliaToMinervaRecord).sourceChainId, defaultBridgeConfig.sepoliaChainId);
assert.equal(encodeMinervaReleaseData(sepoliaToMinervaRecord).startsWith("0x"), true);

process.env.MINERVA_RELAYER_PQ_SEED = "0x5151515151515151515151515151515151515151515151515151515151515151";
const relayerKey = loadMinervaPQRelayerKey();
process.env.MINERVA_BRIDGE_GUARDIAN_ADDRESS = relayerKey.address;
process.env.ETHEREUM_DEPLOYER_PRIVATE_KEY = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const readiness = executionReadiness();
assert.equal(readiness.canExecute, true);
assert.equal(readiness.minervaPQRelayerAddress, relayerKey.address);

const serialized = serializeRelayerStore(store);
const hydrated = hydrateRelayerStore(createRelayerStore(), serialized);
assert.equal(hydrated.messages.get("0xmessage")?.status, "Reorged");
assert.equal(hydrated.chainHeads.get(77138)?.latestBlock, 200);

// Guardian attestations: EIP-191 over the hash, ascending signer order, de-duplicated.
{
  const { collectGuardianAttestations, cancelAttestationHash, signerFromPrivateKey } = await import("./attestations.js");
  const { recoverMessageAddress } = await import("viem");
  const a = signerFromPrivateKey("0x00000000000000000000000000000000000000000000000000000000000000a1");
  const b = signerFromPrivateKey("0x00000000000000000000000000000000000000000000000000000000000000b2");
  const hash = "0x1111111111111111111111111111111111111111111111111111111111111111";
  const sigs = await collectGuardianAttestations(hash, [b, a, a]);
  assert.equal(sigs.length, 2);
  const signers = await Promise.all(sigs.map((signature) => recoverMessageAddress({ message: { raw: hash }, signature })));
  assert.equal(signers[0].toLowerCase() < signers[1].toLowerCase(), true);
  assert.deepEqual(new Set(signers.map((s) => s.toLowerCase())), new Set([a.address.toLowerCase(), b.address.toLowerCase()]));
  // Parity with BridgeAttestations.cancelHash (vector pinned in contracts/test/EthereumBridgeSafety.t.sol).
  assert.equal(cancelAttestationHash(hash, 77137), "0x6f9fdcf33d6f62c6552e30dbd710231649a9676746bc582c8413de9bff3e7e75");
  const { executedAttestationHash } = await import("./attestations.js");
  assert.equal(executedAttestationHash(hash, 77137, 5_000_000_000_000_000_000n), "0xbee6059b210ae1789bb6fd8312be3c251acc7d1c774e357bf6fee85c8ce1fd49");
}
{
  const { markExpired, markCancelled, markSourceConfirmed, isTerminalStatus } = await import("./index.js");
  const copy = { ...observedRecord };
  assert.equal(markExpired(copy, "0xe1").status, "Expired");
  assert.equal(copy.expiryTxHash, "0xe1");
  assert.equal(isTerminalStatus(copy.status), false);
  assert.equal(markCancelled(copy, "0xc1").status, "Cancelled");
  assert.equal(isTerminalStatus(copy.status), true);
  assert.equal(markSourceConfirmed(copy, "0x51").sourceConfirmTxHash, "0x51");
  assert.equal(relayerStatus().cancellation.includes("guardian-attested"), true);
}

console.log("@minerva-bridge/bridge-relayer tests passed");
