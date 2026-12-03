import {
  MINERVA_GUARDIAN_PQ_CONTEXT,
  cancelAttestationHash,
  encodePQGuardianAttestation,
  executedAttestationHash,
  pqGuardianKeyHash,
  type HexAddress,
} from "@minerva-bridge/bridge-config";
import { generateMLDSA65KeyPair, signMLDSA65 } from "@minerva-bridge/minerva-pq-tx";
import { getAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

export { cancelAttestationHash, executedAttestationHash };

/// A secp256k1 guardian: EIP-191 signature over the hash, identified by address.
export interface GuardianSigner {
  address: HexAddress;
  signHash(hash: Hex): Promise<Hex>;
}

/// An ML-DSA-65 guardian for MinervaPQGuardianVerifier: identified by keccak256(publicKey);
/// signHash returns the full attestation blob abi.encode(keyHash, signature).
export interface PQGuardianSigner {
  keyHash: Hex;
  publicKey: Hex;
  signHash(hash: Hex): Promise<Hex>;
}

export type GuardianAttester = GuardianSigner | PQGuardianSigner;

function attesterKey(signer: GuardianAttester): string {
  return ("keyHash" in signer ? signer.keyHash : signer.address).toLowerCase();
}

/// ML-DSA-65 guardian keys held by this process, derived from comma-separated 32-byte seeds
/// (the same derivation as Minerva PQ accounts). Production guardians sign elsewhere; the
/// attestation format is what this helper standardises.
export function localPQGuardianSigners(envName: string): PQGuardianSigner[] {
  const raw = process.env[envName];
  if (!raw) return [];
  return raw
    .split(",")
    .map((seed) => seed.trim())
    .filter(Boolean)
    .map((seed) => pqSignerFromSeed(seed as Hex));
}

export function pqSignerFromSeed(seed: Hex): PQGuardianSigner {
  const keypair = generateMLDSA65KeyPair(seed);
  return pqSignerFromKeyPair(keypair.publicKey, keypair.privateKey);
}

export function pqSignerFromKeyPair(publicKey: Hex, privateKey: Hex): PQGuardianSigner {
  const keyHash = pqGuardianKeyHash(publicKey);
  return {
    keyHash,
    publicKey,
    signHash: async (hash: Hex) =>
      encodePQGuardianAttestation(keyHash, signMLDSA65(hash, privateKey, { context: MINERVA_GUARDIAN_PQ_CONTEXT })),
  };
}

/// Guardian keys held by this process (development and single-operator testnets).
/// Production guardians run their own signers; this helper only standardises the
/// signature format (EIP-191 over the 32-byte hash) and the ordering the managers require.
export function localGuardianSigners(envName: string): GuardianSigner[] {
  const raw = process.env[envName];
  if (!raw) return [];
  return raw
    .split(",")
    .map((key) => key.trim())
    .filter(Boolean)
    .map((key) => {
      const account = privateKeyToAccount(key as Hex);
      return {
        address: getAddress(account.address) as HexAddress,
        signHash: (hash: Hex) => account.signMessage({ message: { raw: hash } }),
      };
    });
}

export function signerFromPrivateKey(privateKey: Hex): GuardianSigner {
  const account = privateKeyToAccount(privateKey);
  return {
    address: getAddress(account.address) as HexAddress,
    signHash: (hash: Hex) => account.signMessage({ message: { raw: hash } }),
  };
}

/// Signs `hash` with every signer, returning attestations in strictly ascending order of
/// the guardian identity (address for secp256k1 sets, key hash for ML-DSA-65 sets); every
/// verifier skips entries that are not ascending, so duplicates are dropped here.
export async function collectGuardianAttestations(hash: Hex, signers: readonly GuardianAttester[]): Promise<Hex[]> {
  const unique = new Map<string, GuardianAttester>();
  for (const signer of signers) unique.set(attesterKey(signer), signer);
  const sorted = [...unique.values()].sort((a, b) => {
    const ka = attesterKey(a);
    const kb = attesterKey(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  return Promise.all(sorted.map((signer) => signer.signHash(hash)));
}
