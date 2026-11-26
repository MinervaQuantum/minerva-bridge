import { cancelAttestationHash, executedAttestationHash, type HexAddress } from "@minerva-bridge/bridge-config";
import { getAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

export { cancelAttestationHash, executedAttestationHash };

export interface GuardianSigner {
  address: HexAddress;
  signHash(hash: Hex): Promise<Hex>;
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

/// Signs `hash` with every signer, returning signatures in strictly ascending
/// signer-address order (BridgeGuardianManager and MinervaBridgeGuardianVerifier
/// skip signatures that are not ascending).
export async function collectGuardianAttestations(hash: Hex, signers: GuardianSigner[]): Promise<Hex[]> {
  const unique = new Map<string, GuardianSigner>();
  for (const signer of signers) unique.set(signer.address.toLowerCase(), signer);
  const sorted = [...unique.values()].sort((a, b) =>
    a.address.toLowerCase() < b.address.toLowerCase() ? -1 : a.address.toLowerCase() > b.address.toLowerCase() ? 1 : 0,
  );
  return Promise.all(sorted.map((signer) => signer.signHash(hash)));
}
