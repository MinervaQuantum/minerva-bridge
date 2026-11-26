// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title BridgeAttestations
/// @notice Domain-separated hashes that guardians sign besides plain release
/// attestations.
///  - cancelHash: the destination recorded the message as Expired; the source may
///    cancel and refund.
///  - executedHash: the destination released the message, drawing `lpPortion` of
///    the amount from LP-owned inventory; the source settles its escrow accordingly.
library BridgeAttestations {
    bytes32 internal constant CANCEL_DOMAIN = keccak256("MINERVA_BRIDGE_CANCEL_V1");
    bytes32 internal constant EXECUTED_DOMAIN = keccak256("MINERVA_BRIDGE_EXECUTED_V1");

    function cancelHash(bytes32 messageHash, uint256 destinationChainId) internal pure returns (bytes32) {
        return keccak256(abi.encode(CANCEL_DOMAIN, messageHash, destinationChainId));
    }

    function executedHash(bytes32 messageHash, uint256 destinationChainId, uint256 lpPortion) internal pure returns (bytes32) {
        return keccak256(abi.encode(EXECUTED_DOMAIN, messageHash, destinationChainId, lpPortion));
    }
}
