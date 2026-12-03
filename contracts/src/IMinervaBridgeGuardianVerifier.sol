// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title IMinervaBridgeGuardianVerifier
/// @notice What the Minerva vault needs from a guardian set: a threshold decision over an
/// attestation list. Implementations differ in the signature scheme (secp256k1 recovery in
/// `MinervaBridgeGuardianVerifier`, ML-DSA-65 through the node precompile in
/// `MinervaPQGuardianVerifier`); the vault only sees the verdict.
interface IMinervaBridgeGuardianVerifier {
    /// @param messageHash The attested hash (release message hash, cancel hash or executed hash).
    /// @param attestations Scheme-specific blobs, one per guardian, in the ascending order the
    /// implementation requires; out-of-order or duplicate entries are skipped, never counted twice.
    /// @param executor The account submitting the transaction (used by devnet single-guardian mode).
    function verifyAttestation(bytes32 messageHash, bytes[] calldata attestations, address executor)
        external
        view
        returns (bool);

    function threshold() external view returns (uint256);

    function guardianCount() external view returns (uint256);

    /// @notice Human-readable scheme name: "ECDSA-secp256k1" or "ML-DSA-65".
    function attestationScheme() external pure returns (string memory);
}
