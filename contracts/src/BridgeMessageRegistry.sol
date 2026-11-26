// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./BridgeAccessControl.sol";

contract BridgeMessageRegistry is BridgeAccessControl {
    bytes32 public constant RELAYER_ROLE = keccak256("RELAYER_ROLE");
    bytes32 public constant VAULT_ROLE = keccak256("VAULT_ROLE");
    bytes32 public constant BRIDGE_DOMAIN = keccak256("MINERVA_BRIDGE_MESSAGE_V1");

    enum MessageStatus {
        Unknown,
        Observed,
        Attested,
        Executed,
        Failed,
        Refunded,
        Cancelled,
        Expired // inbound message passed its deadline; can never execute
    }

    struct BridgeMessage {
        uint256 sourceChainId;
        uint256 destinationChainId;
        address sourceAsset;
        address destinationAsset;
        address sender;
        address recipient;
        uint256 amount;
        uint256 fee;
        uint256 nonce;
        uint256 deadline;
        bytes32 sourceTxHash;
    }

    mapping(bytes32 => MessageStatus) public statusOf;
    mapping(bytes32 => bytes) public failureReason;

    event MessageAttested(bytes32 indexed messageHash);
    event MessageExecuted(bytes32 indexed messageHash);
    event MessageFailed(bytes32 indexed messageHash, bytes reason);
    event MessageExpiredRecorded(bytes32 indexed messageHash);

    error MessageAlreadyProcessed();
    error MessageExpired();

    constructor(address initialOwner) BridgeAccessControl(initialOwner) {}

    modifier onlyBridgeActor() {
        if (msg.sender != owner && !hasRole[VAULT_ROLE][msg.sender] && !hasRole[RELAYER_ROLE][msg.sender]) {
            revert NotAuthorized(VAULT_ROLE, msg.sender);
        }
        _;
    }

    /// @notice Records that an inbound message passed its deadline without executing.
    function markExpired(bytes32 messageHash) external onlyBridgeActor {
        if (isProcessed(messageHash)) revert MessageAlreadyProcessed();
        statusOf[messageHash] = MessageStatus.Expired;
        emit MessageExpiredRecorded(messageHash);
    }

    function markAttested(bytes32 messageHash) external onlyRole(RELAYER_ROLE) {
        if (isProcessed(messageHash)) revert MessageAlreadyProcessed();
        statusOf[messageHash] = MessageStatus.Attested;
        emit MessageAttested(messageHash);
    }

    function markExecuted(bytes32 messageHash) external onlyBridgeActor {
        if (isProcessed(messageHash)) revert MessageAlreadyProcessed();
        statusOf[messageHash] = MessageStatus.Executed;
        emit MessageExecuted(messageHash);
    }

    function markFailed(bytes32 messageHash, bytes calldata reason) external onlyRole(RELAYER_ROLE) {
        if (statusOf[messageHash] == MessageStatus.Executed) revert MessageAlreadyProcessed();
        statusOf[messageHash] = MessageStatus.Failed;
        failureReason[messageHash] = reason;
        emit MessageFailed(messageHash, reason);
    }

    function isProcessed(bytes32 messageHash) public view returns (bool) {
        MessageStatus status = statusOf[messageHash];
        return status == MessageStatus.Executed || status == MessageStatus.Refunded
            || status == MessageStatus.Cancelled || status == MessageStatus.Expired;
    }

    function verifyMessageHash(BridgeMessage calldata message) external view returns (bytes32) {
        if (message.deadline < block.timestamp) revert MessageExpired();
        return keccak256(
            abi.encode(
                BRIDGE_DOMAIN,
                message.sourceChainId,
                message.destinationChainId,
                message.sourceAsset,
                message.destinationAsset,
                message.sender,
                message.recipient,
                message.amount,
                message.fee,
                message.nonce,
                message.deadline,
                message.sourceTxHash
            )
        );
    }
}
