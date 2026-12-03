// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./BridgeAccessControl.sol";
import "./IMinervaBridgeGuardianVerifier.sol";

/// @notice secp256k1 guardian set for the Minerva vault. Kept for devnets and as the pre-ML-DSA
/// verifier; `MinervaPQGuardianVerifier` is the post-quantum replacement with the same interface.
contract MinervaBridgeGuardianVerifier is BridgeAccessControl, IMinervaBridgeGuardianVerifier {
    bytes32 public constant GUARDIAN_MANAGER_ROLE = keccak256("GUARDIAN_MANAGER_ROLE");

    enum GuardianMode {
        DevnetSingle,
        Threshold
    }

    GuardianMode public guardianMode;
    uint256 public threshold;
    mapping(address => bool) public isGuardian;
    address[] public guardians;

    event GuardianModeUpdated(GuardianMode mode);
    event GuardianAdded(address indexed guardian);
    event GuardianRemoved(address indexed guardian);
    event ThresholdUpdated(uint256 threshold);

    error InvalidThreshold();
    error GuardianAlreadyExists();
    error GuardianMissing();

    constructor(
        address initialOwner,
        address[] memory initialGuardians,
        uint256 initialThreshold,
        GuardianMode initialMode
    ) BridgeAccessControl(initialOwner) {
        for (uint256 i = 0; i < initialGuardians.length; i++) {
            _addGuardian(initialGuardians[i]);
        }
        guardianMode = initialMode;
        _setThreshold(initialThreshold);
        emit GuardianModeUpdated(initialMode);
    }

    function guardianCount() external view returns (uint256) {
        return guardians.length;
    }

    function attestationScheme() external pure returns (string memory) {
        return "ECDSA-secp256k1";
    }

    function verifyAttestation(bytes32 messageHash, bytes[] calldata signatures, address executor)
        external
        view
        returns (bool)
    {
        if (guardianMode == GuardianMode.DevnetSingle) {
            return isGuardian[executor];
        }

        address previousSigner = address(0);
        uint256 valid;
        for (uint256 i = 0; i < signatures.length; i++) {
            address signer = _recover(messageHash, signatures[i]);
            if (signer <= previousSigner) continue;
            if (isGuardian[signer]) valid++;
            previousSigner = signer;
        }
        return valid >= threshold;
    }

    function setGuardianMode(GuardianMode newMode) external onlyRole(GUARDIAN_MANAGER_ROLE) {
        guardianMode = newMode;
        emit GuardianModeUpdated(newMode);
    }

    function addGuardian(address guardian) external onlyRole(GUARDIAN_MANAGER_ROLE) {
        _addGuardian(guardian);
    }

    function removeGuardian(address guardian) external onlyRole(GUARDIAN_MANAGER_ROLE) {
        if (!isGuardian[guardian]) revert GuardianMissing();
        isGuardian[guardian] = false;
        for (uint256 i = 0; i < guardians.length; i++) {
            if (guardians[i] == guardian) {
                guardians[i] = guardians[guardians.length - 1];
                guardians.pop();
                break;
            }
        }
        if (threshold > guardians.length) _setThreshold(guardians.length);
        emit GuardianRemoved(guardian);
    }

    function setThreshold(uint256 newThreshold) external onlyRole(GUARDIAN_MANAGER_ROLE) {
        _setThreshold(newThreshold);
    }

    function _addGuardian(address guardian) internal {
        if (guardian == address(0)) revert ZeroAddress();
        if (isGuardian[guardian]) revert GuardianAlreadyExists();
        isGuardian[guardian] = true;
        guardians.push(guardian);
        emit GuardianAdded(guardian);
    }

    function _setThreshold(uint256 newThreshold) internal {
        if (newThreshold == 0 || newThreshold > guardians.length) revert InvalidThreshold();
        threshold = newThreshold;
        emit ThresholdUpdated(newThreshold);
    }

    function _recover(bytes32 messageHash, bytes calldata signature) internal pure returns (address) {
        if (signature.length != 65) return address(0);
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(signature.offset)
            s := calldataload(add(signature.offset, 32))
            v := byte(0, calldataload(add(signature.offset, 64)))
        }
        if (v < 27) v += 27;
        bytes32 digest = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", messageHash));
        return ecrecover(digest, v, r, s);
    }
}
