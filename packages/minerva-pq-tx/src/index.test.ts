import assert from "node:assert/strict";
import {
  MINERVA_PQ_TX_TYPE_HEX,
  MINERVA_ZERO_HASH,
  deriveMinervaPQAccountAddress,
  generateMLDSA65KeyPair,
  signMinervaPQTxV1,
} from "./index.js";

const keypair = generateMLDSA65KeyPair(
  "0x5151515151515151515151515151515151515151515151515151515151515151",
);
const address = deriveMinervaPQAccountAddress(keypair.publicKey, MINERVA_ZERO_HASH);
const signed = signMinervaPQTxV1({
  chainId: 77137,
  nonce: 0,
  gasTipCap: 1_000_000_000n,
  gasFeeCap: 2_000_000_000n,
  gas: 100_000n,
  to: "0x0000000000000000000000000000000000000303",
  value: 0n,
  data: "0x",
  pqPublicKey: keypair.publicKey,
  pqPrivateKey: keypair.privateKey,
});

// Same devnet seed and zero salt as the network package: the address must match its golden vector.
assert.equal(address, "0x1A5B7E5aD719877ff97764c38aFAc1121E9ee3d7");
assert.equal(signed.rawTransaction.startsWith(MINERVA_PQ_TX_TYPE_HEX), true);
assert.equal(signed.transaction.account, address);
assert.equal(signed.transaction.policyVersion, 0);

console.log("@minerva-bridge/minerva-pq-tx tests passed");
