// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./BridgeAccessControl.sol";
import "./IMinervaBridgeGuardianVerifier.sol";

/// @title MinervaPQGuardianVerifier
/// @notice Threshold guardian set whose attestations are ML-DSA-65 signatures, checked by the
/// Minerva node's MRV_ML_DSA_65_VERIFY precompile. With this verifier a release on Minerva
/// needs no secp256k1 signature anywhere: the relayer envelope is a MinervaPQTxV1 and the
/// guardian quorum is post-quantum too.
///
/// A guardian is identified by `keyHash = keccak256(publicKey)`; the 1952-byte public key is
/// stored once when the guardian is added. An attestation is
/// `abi.encode(bytes32 keyHash, bytes signature)` where `signature` is the 3309-byte ML-DSA-65
/// signature over the 32-byte attested hash with context `MINERVA_BRIDGE_GUARDIAN_V1`.
/// Attestations must be in strictly ascending `keyHash` order; anything out of order is skipped,
/// so a guardian is never counted twice.
contract MinervaPQGuardianVerifier is BridgeAccessControl, IMinervaBridgeGuardianVerifier {
    bytes32 public constant GUARDIAN_MANAGER_ROLE = keccak256("GUARDIAN_MANAGER_ROLE");
    address public constant MLDSA65_PRECOMPILE = 0x0000000000000000000000000000000000004D00;
    bytes public constant ATTESTATION_CONTEXT = "MINERVA_BRIDGE_GUARDIAN_V1";
    uint256 public constant PUBLIC_KEY_BYTES = 1952;
    uint256 public constant SIGNATURE_BYTES = 3309;

    uint256 public threshold;
    bytes32[] public guardianKeyHashes;
    mapping(bytes32 => bool) public isGuardianKey;
    mapping(bytes32 => bytes) private _guardianPublicKeys;

    event GuardianAdded(bytes32 indexed keyHash);
    event GuardianRemoved(bytes32 indexed keyHash);
    event ThresholdUpdated(uint256 threshold);

    error InvalidThreshold();
    error GuardianAlreadyExists();
    error GuardianMissing();
    error InvalidPublicKeyLength();

    constructor(address initialOwner, bytes[] memory initialPublicKeys, uint256 initialThreshold)
        BridgeAccessControl(initialOwner)
    {
        for (uint256 i = 0; i < initialPublicKeys.length; i++) {
            _addGuardian(initialPublicKeys[i]);
        }
        _setThreshold(initialThreshold);
    }

    function attestationScheme() external pure returns (string memory) {
        return "ML-DSA-65";
    }

    function guardianCount() external view returns (uint256) {
        return guardianKeyHashes.length;
    }

    function guardianPublicKey(bytes32 keyHash) external view returns (bytes memory) {
        return _guardianPublicKeys[keyHash];
    }

    /// @notice Counts valid guardian signatures over `messageHash` and compares with the threshold.
    /// The executor is irrelevant: this verifier has no single-guardian mode.
    function verifyAttestation(bytes32 messageHash, bytes[] calldata attestations, address)
        external
        view
        returns (bool)
    {
        bytes32 previous;
        uint256 valid;
        for (uint256 i = 0; i < attestations.length; i++) {
            if (attestations[i].length < 96) continue;
            (bytes32 keyHash, bytes memory signature) = abi.decode(attestations[i], (bytes32, bytes));
            if (keyHash <= previous) continue;
            previous = keyHash;
            if (!isGuardianKey[keyHash]) continue;
            if (signature.length != SIGNATURE_BYTES) continue;
            if (_verify(_guardianPublicKeys[keyHash], messageHash, signature)) {
                valid++;
                if (valid >= threshold) return true;
            }
        }
        return valid >= threshold;
    }

    function addGuardian(bytes calldata publicKey) external onlyRole(GUARDIAN_MANAGER_ROLE) {
        _addGuardian(publicKey);
    }

    function removeGuardian(bytes32 keyHash) external onlyRole(GUARDIAN_MANAGER_ROLE) {
        if (!isGuardianKey[keyHash]) revert GuardianMissing();
        isGuardianKey[keyHash] = false;
        delete _guardianPublicKeys[keyHash];
        for (uint256 i = 0; i < guardianKeyHashes.length; i++) {
            if (guardianKeyHashes[i] == keyHash) {
                guardianKeyHashes[i] = guardianKeyHashes[guardianKeyHashes.length - 1];
                guardianKeyHashes.pop();
                break;
            }
        }
        if (threshold > guardianKeyHashes.length) _setThreshold(guardianKeyHashes.length);
        emit GuardianRemoved(keyHash);
    }

    function setThreshold(uint256 newThreshold) external onlyRole(GUARDIAN_MANAGER_ROLE) {
        _setThreshold(newThreshold);
    }

    function _addGuardian(bytes memory publicKey) internal {
        if (publicKey.length != PUBLIC_KEY_BYTES) revert InvalidPublicKeyLength();
        bytes32 keyHash = keccak256(publicKey);
        if (isGuardianKey[keyHash]) revert GuardianAlreadyExists();
        isGuardianKey[keyHash] = true;
        _guardianPublicKeys[keyHash] = publicKey;
        guardianKeyHashes.push(keyHash);
        emit GuardianAdded(keyHash);
    }

    function _setThreshold(uint256 newThreshold) internal {
        if (newThreshold == 0 || newThreshold > guardianKeyHashes.length) revert InvalidThreshold();
        threshold = newThreshold;
        emit ThresholdUpdated(newThreshold);
    }

    function _verify(bytes memory publicKey, bytes32 messageHash, bytes memory signature) internal view returns (bool) {
        (bool ok, bytes memory result) = MLDSA65_PRECOMPILE.staticcall(
            abi.encode(publicKey, abi.encodePacked(messageHash), ATTESTATION_CONTEXT, signature)
        );
        return ok && result.length >= 32 && abi.decode(result, (bool));
    }
}
