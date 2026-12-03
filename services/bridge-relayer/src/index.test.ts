import assert from "node:assert/strict";
import {
  ZERO_BYTES32,
  defaultBridgeConfig,
  finalizedBlockFor,
  hashBridgeMessage,
  remoteChainProfiles,
  type BridgeConfig,
} from "@minerva-bridge/bridge-config";
import {
  observedMinervaLockEvent,
  observedRemoteDepositEvent,
  minervaLockMessage,
  remoteDepositMessage,
  depositEventFor,
  type BridgeEventArgs,
} from "./events.js";
import {
  destinationBridgeMessage,
  encodeMinervaReleaseData,
  encodeRemoteReleaseData,
  executionReadiness,
  loadMinervaPQRelayerKey,
  remoteForRecord,
} from "./execution.js";
import {
  classifyLiquidity,
  createRelayerStore,
  markExecuted,
  markReorged,
  observeBridgeMessage,
  refreshFinality,
  relayerStatus,
  requiredConfirmations,
  scannerCursorKey,
  updateScannerCursor,
  updateChainHead,
  usesFinalizedTag,
} from "./index.js";
import { hydrateRelayerStore, serializeRelayerStore } from "./persistence.js";

assert.equal(relayerStatus().ok, true);
assert.equal(relayerStatus().noWMRV, true);
assert.equal(relayerStatus().directions.length, 2);
assert.equal(relayerStatus().finality.minervaConfirmations, 50);
assert.equal(relayerStatus().remoteChains[0].key, "sepolia");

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
assert.equal(observedEvent.direction, "minerva_to_sepolia");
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
assert.equal(encodeRemoteReleaseData(observedRecord, []).startsWith("0x"), true);
assert.equal(remoteForRecord(observedRecord).key, "sepolia");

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

// Robinhood Chain (Arbitrum Orbit) as a second remote chain: deposits there are released on
// Minerva only once the node's finalized tag covers the deposit block; a block count alone
// never finalises them. Locks bound for Robinhood carry its chain id and asset.
{
  const robinhood = { ...remoteChainProfiles["robinhood-testnet"], mrvToken: "0x00000000000000000000000000000000000000Ad" as const, depositAdapter: "0x00000000000000000000000000000000000000Ae" as const, liquidityVault: "0x00000000000000000000000000000000000000Af" as const, deployed: true };
  const multi: BridgeConfig = { ...defaultBridgeConfig, remoteChains: [remoteChainProfiles.sepolia, robinhood] };
  assert.equal(depositEventFor(robinhood).name, "MRVBridgeDeposit");
  assert.equal(depositEventFor(remoteChainProfiles.sepolia).name, "SepoliaMRVBridgeDeposit");

  const depositArgs: BridgeEventArgs = {
    messageHash: ZERO_BYTES32,
    nonce: 7n,
    sender: "0x00000000000000000000000000000000000000a1",
    recipient: "0x00000000000000000000000000000000000000b2",
    amount: 99_700_000_000_000_000_000n,
    fee: 300_000_000_000_000_000n,
    sourceChainId: 46630n,
    destinationChainId: 77137n,
    deadline: 2_000_000_000n,
  };
  const depositMessage = remoteDepositMessage(depositArgs, multi);
  assert.equal(depositMessage.sourceAsset, robinhood.mrvToken);
  const depositHash = hashBridgeMessage(depositMessage);
  const depositEvent = observedRemoteDepositEvent({
    args: { ...depositArgs, messageHash: depositHash },
    config: multi,
    transactionHash: "0x4444444444444444444444444444444444444444444444444444444444444444",
    blockHash: "0x5555555555555555555555555555555555555555555555555555555555555555",
    blockNumber: 158_000_000n,
    logIndex: 0,
  });
  assert.equal(depositEvent.direction, "robinhood_testnet_to_minerva");
  const robinhoodRecord = observeBridgeMessage(store, {
    messageHash: depositHash,
    direction: depositEvent.direction,
    sourceChainId: 46630,
    destinationChainId: 77137,
    sourceTxHash: depositEvent.sourceTxHash,
    encodedSourceTxHash: ZERO_BYTES32,
    sourceBlockNumber: 158_000_000,
    sender: depositMessage.sender,
    recipient: depositMessage.recipient,
    amount: depositMessage.amount.toString(),
    fee: depositMessage.fee.toString(),
    nonce: "7",
    deadline: 2_000_000_000,
  });
  assert.equal(requiredConfirmations(robinhoodRecord.direction, multi), 64);
  assert.equal(usesFinalizedTag(robinhoodRecord.direction, multi), true);
  assert.equal(usesFinalizedTag("minerva_to_robinhood_testnet", multi), false);
  // Plenty of blocks on top, but no finalized tag yet: still waiting.
  assert.equal(refreshFinality(robinhoodRecord, 158_001_000, multi).status, "WaitingFinality");
  assert.equal(refreshFinality(robinhoodRecord, 158_001_000, multi, 157_999_999).status, "WaitingFinality");
  // Finalized tag covers the block: attested.
  assert.equal(refreshFinality(robinhoodRecord, 158_001_000, multi, 158_000_000).status, "Attested");
  assert.equal(remoteForRecord(robinhoodRecord, multi).key, "robinhood-testnet");
  assert.equal(destinationBridgeMessage(robinhoodRecord, multi).sourceAsset, robinhood.mrvToken);
  assert.equal(encodeMinervaReleaseData(robinhoodRecord, multi).startsWith("0x"), true);

  // The chain-head helper: finalized tag bounded by the confirmation floor; absent tag = nothing final.
  assert.equal(finalizedBlockFor(robinhood.finality, 158_001_000, 158_000_500), 158_000_500);
  assert.equal(finalizedBlockFor(robinhood.finality, 158_000_010, 158_000_500), 158_000_010 - 64);
  assert.equal(finalizedBlockFor(robinhood.finality, 158_001_000), -1);
  assert.equal(finalizedBlockFor(remoteChainProfiles.sepolia.finality, 1_000), 968);

  // A lock to Robinhood uses Robinhood's asset as the destination asset.
  const lockArgs = { ...eventArgs, destinationChainId: 46630n, nonce: 9n };
  const lockMessage = minervaLockMessage({ ...lockArgs, messageHash: ZERO_BYTES32 }, multi);
  assert.equal(lockMessage.destinationAsset, robinhood.mrvToken);
  const lockEvent = observedMinervaLockEvent({
    args: { ...lockArgs, messageHash: hashBridgeMessage(lockMessage) },
    config: multi,
    transactionHash: "0x6666666666666666666666666666666666666666666666666666666666666666",
    blockHash: "0x7777777777777777777777777777777777777777777777777777777777777777",
    blockNumber: 500n,
    logIndex: 1,
  });
  assert.equal(lockEvent.direction, "minerva_to_robinhood_testnet");
  // A lock to a chain that is not configured is rejected rather than mis-attributed.
  assert.throws(() => minervaLockMessage({ ...lockArgs, destinationChainId: 4663n, messageHash: ZERO_BYTES32 }, multi), /not a configured remote chain/);
}

process.env.MINERVA_RELAYER_PQ_SEED = "0x5151515151515151515151515151515151515151515151515151515151515151";
const relayerKey = loadMinervaPQRelayerKey();
process.env.MINERVA_BRIDGE_GUARDIAN_ADDRESS = relayerKey.address;
process.env.ETHEREUM_DEPLOYER_PRIVATE_KEY = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const readiness = executionReadiness();
assert.equal(readiness.canExecute, true);
assert.equal(readiness.minervaPQRelayerAddress, relayerKey.address);
assert.equal(readiness.remotes[0].key, "sepolia");
assert.equal(readiness.remotes[0].configured, true);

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
// ML-DSA-65 guardian attestations: abi.encode(keyHash, signature), ascending key-hash order,
// de-duplicated, and verifiable with the guardian's public key under the bridge context.
{
  const { collectGuardianAttestations, pqSignerFromSeed } = await import("./attestations.js");
  const { decodePQGuardianAttestation, pqGuardianKeyHash, MINERVA_GUARDIAN_PQ_CONTEXT } = await import("@minerva-bridge/bridge-config");
  const { verifyMLDSA65 } = await import("@minerva-bridge/minerva-pq-tx");
  const a = pqSignerFromSeed("0x00000000000000000000000000000000000000000000000000000000000000a1");
  const b = pqSignerFromSeed("0x00000000000000000000000000000000000000000000000000000000000000b2");
  assert.equal(a.keyHash, pqGuardianKeyHash(a.publicKey));
  const hash = "0x2222222222222222222222222222222222222222222222222222222222222222";
  const blobs = await collectGuardianAttestations(hash, [b, a, a]);
  assert.equal(blobs.length, 2);
  const decoded = blobs.map(decodePQGuardianAttestation);
  assert.equal(decoded[0].keyHash < decoded[1].keyHash, true);
  const byHash = new Map([[a.keyHash, a], [b.keyHash, b]]);
  for (const { keyHash, signature } of decoded) {
    const signer = byHash.get(keyHash);
    assert.ok(signer, "attestation names a known guardian");
    assert.equal((signature.length - 2) / 2, 3309);
    assert.equal(verifyMLDSA65(hash, signer.publicKey, signature, { context: MINERVA_GUARDIAN_PQ_CONTEXT }), true);
    // The wrong context or another hash does not verify.
    assert.equal(verifyMLDSA65(hash, signer.publicKey, signature), false);
    assert.equal(verifyMLDSA65(`0x${"33".repeat(32)}`, signer.publicKey, signature, { context: MINERVA_GUARDIAN_PQ_CONTEXT }), false);
  }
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

// Fast lane: a bounded deposit on a finalized-tag chain releases on block inclusion, a larger
// one still waits for the tag, the exposure budget gates admission, and the pre-release receipt
// check drops or re-observes anything that is no longer where it was.
{
  const { applySourceReceipt, fastLaneExposureWei } = await import("./index.js");
  const robinhood = { ...remoteChainProfiles["robinhood-testnet"], mrvToken: "0x00000000000000000000000000000000000000Ad" as const, depositAdapter: "0x00000000000000000000000000000000000000Ae" as const, liquidityVault: "0x00000000000000000000000000000000000000Af" as const, deployed: true };
  const fastConfig: BridgeConfig = {
    ...defaultBridgeConfig,
    remoteChains: [robinhood],
    defaultRemoteChainKey: "robinhood-testnet",
    fastLane: { maxAmountWei: "1000000000000000000000", maxExposureWei: "1500000000000000000000", minervaConfirmations: 1, remoteConfirmations: 1 },
  };
  const fastStore = createRelayerStore();
  const base = {
    direction: "robinhood_testnet_to_minerva" as const,
    sourceChainId: 46630,
    destinationChainId: 77137,
    encodedSourceTxHash: ZERO_BYTES32,
    sourceBlockHash: "0x5555555555555555555555555555555555555555555555555555555555555555",
    sourceBlockNumber: 158_000_000,
    sender: "0x00000000000000000000000000000000000000a1",
    recipient: "0x00000000000000000000000000000000000000b2",
    fee: "300000000000000000",
    deadline: 2_000_000_000,
  };
  const small = observeBridgeMessage(fastStore, { ...base, messageHash: "0xfast1", sourceTxHash: "0xf1", amount: "900000000000000000000", nonce: "1" });
  const big = observeBridgeMessage(fastStore, { ...base, messageHash: "0xslow1", sourceTxHash: "0xf2", amount: "1000000000000000000001", nonce: "2" });
  const second = observeBridgeMessage(fastStore, { ...base, messageHash: "0xfast2", sourceTxHash: "0xf3", amount: "900000000000000000000", nonce: "3" });

  // Head one block past the deposits, no finalized tag anywhere near them.
  assert.equal(refreshFinality(small, 158_000_001, fastConfig, 157_000_000).status, "Attested");
  assert.equal(small.lane, "fast");
  assert.equal(small.sourceFinalized, true);
  assert.equal(small.sourceFullyFinal, false);
  assert.equal(refreshFinality(big, 158_000_001, fastConfig, 157_000_000).status, "WaitingFinality");
  assert.equal(big.lane, undefined);
  assert.equal(fastLaneExposureWei(fastStore), 900_000_000_000_000_000_000n);
  // Budget left after the first admission is 600 MRV: the second 900 MRV deposit must wait.
  assert.equal(refreshFinality(second, 158_000_001, fastConfig, 157_000_000, 600_000_000_000_000_000_000n).status, "WaitingFinality");
  assert.equal(refreshFinality(second, 158_000_001, fastConfig, 157_000_000, 900_000_000_000_000_000_000n).status, "Attested");
  assert.equal(second.lane, "fast");
  // Once the tag covers the block the release counts as final and leaves the exposure sum.
  refreshFinality(small, 158_001_000, fastConfig, 158_000_500);
  assert.equal(small.sourceFullyFinal, true);
  assert.equal(small.lane, "fast");
  assert.equal(fastLaneExposureWei(fastStore), 900_000_000_000_000_000_000n);
  // The big one finalises the ordinary way.
  assert.equal(refreshFinality(big, 158_001_000, fastConfig, 158_000_500).status, "Attested");
  assert.equal(big.lane, "final");
  // With the fast lane off nothing is admitted early.
  const off = observeBridgeMessage(fastStore, { ...base, messageHash: "0xoff", sourceTxHash: "0xf4", amount: "1", nonce: "4" });
  assert.equal(refreshFinality(off, 158_000_001, { ...fastConfig, fastLane: defaultBridgeConfig.fastLane }, 157_000_000).status, "WaitingFinality");

  // Pre-release receipt check.
  const canonical = { blockHash: base.sourceBlockHash, blockNumber: base.sourceBlockNumber, status: "success" as const };
  assert.equal(applySourceReceipt(second, canonical), true);
  assert.equal(second.status, "Attested");
  assert.equal(applySourceReceipt(second, { ...canonical, blockHash: "0x6666666666666666666666666666666666666666666666666666666666666666", blockNumber: 158_000_002 }), false);
  assert.equal(second.status, "Observed");
  assert.equal(second.sourceFinalized, false);
  assert.equal(second.sourceBlockNumber, 158_000_002);
  assert.equal(second.lane, undefined);
  assert.equal(applySourceReceipt(small, null), false);
  assert.equal(small.status, "Reorged");
  assert.equal(applySourceReceipt(big, { ...canonical, status: "reverted" }), false);
  assert.equal(big.status, "Reorged");
  assert.equal(big.error, "source transaction reverted");
  // Reorged and re-observed records no longer count as exposure.
  assert.equal(fastLaneExposureWei(fastStore), 0n);
  assert.equal(typeof relayerStatus().fastLane.enabled, "boolean");
}

console.log("@minerva-bridge/bridge-relayer tests passed");
