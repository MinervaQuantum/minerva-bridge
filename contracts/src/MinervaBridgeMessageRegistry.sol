// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./BridgeAccessControl.sol";
import "./BridgeMessageCodec.sol";

contract MinervaBridgeMessageRegistry is BridgeAccessControl {
    using BridgeMessageCodec for BridgeMessageCodec.BridgeMessage;

    bytes32 public constant RELAYER_ROLE = keccak256("RELAYER_ROLE");
    bytes32 public constant VAULT_ROLE = keccak256("VAULT_ROLE");

    enum MessageStatus {
        Unknown,
        Locked,
        Executed,
        Refundable, // deprecated: timer-based refunds no longer exist
        Refunded,
        Failed,
        Cancelled, // outbound lock cancelled with guardian evidence; refundable by the sender
        Expired // inbound message passed its deadline; can never execute
    }

    uint256 public outboundNonce;

    mapping(bytes32 => bool) public processedMessages;
    mapping(bytes32 => MessageStatus) public messageStatus;
    mapping(uint256 => mapping(uint256 => bool)) public inboundNonceSeen;
    mapping(bytes32 => address) public messageSender;
    mapping(bytes32 => uint256) public messageAmount;
    mapping(bytes32 => uint256) public messageCreatedAt;
    mapping(bytes32 => bytes) public failureReason;

    event OutboundNonceAllocated(uint256 indexed nonce, address indexed caller);
    event OutboundMessageCreated(bytes32 indexed messageHash, address indexed sender, uint256 amount);
    event MessageExecuted(bytes32 indexed messageHash);
    event MessageCancelled(bytes32 indexed messageHash);
    event MessageExpired(bytes32 indexed messageHash);
    event MessageRefunded(bytes32 indexed messageHash);
    event MessageFailed(bytes32 indexed messageHash, bytes reason);
    event InboundNonceMarked(uint256 indexed sourceChainId, uint256 indexed nonce, bytes32 indexed messageHash);

    error MessageAlreadyExists();
    error MessageAlreadyProcessed();
    error MessageNotLocked();
    error MessageNotCancelled();
    error InboundNonceAlreadySeen();

    constructor(address initialOwner) BridgeAccessControl(initialOwner) {}

    modifier onlyBridgeActor() {
        if (msg.sender != owner && !hasRole[VAULT_ROLE][msg.sender] && !hasRole[RELAYER_ROLE][msg.sender]) {
            revert NotAuthorized(VAULT_ROLE, msg.sender);
        }
        _;
    }

    function allocateOutboundNonce() external onlyRole(VAULT_ROLE) returns (uint256 nonce) {
        outboundNonce++;
        nonce = outboundNonce;
        emit OutboundNonceAllocated(nonce, msg.sender);
    }

    function createOutboundMessage(bytes32 messageHash, address sender, uint256 amount) external onlyRole(VAULT_ROLE) {
        if (messageStatus[messageHash] != MessageStatus.Unknown) revert MessageAlreadyExists();
        messageStatus[messageHash] = MessageStatus.Locked;
        messageSender[messageHash] = sender;
        messageAmount[messageHash] = amount;
        messageCreatedAt[messageHash] = block.timestamp;
        emit OutboundMessageCreated(messageHash, sender, amount);
    }

    function markInboundNonce(uint256 sourceChainId, uint256 nonce, bytes32 messageHash) external onlyRole(VAULT_ROLE) {
        if (inboundNonceSeen[sourceChainId][nonce]) revert InboundNonceAlreadySeen();
        inboundNonceSeen[sourceChainId][nonce] = true;
        emit InboundNonceMarked(sourceChainId, nonce, messageHash);
    }

    function markExecuted(bytes32 messageHash) external onlyBridgeActor {
        if (processedMessages[messageHash]) revert MessageAlreadyProcessed();
        processedMessages[messageHash] = true;
        messageStatus[messageHash] = MessageStatus.Executed;
        emit MessageExecuted(messageHash);
    }

    /// @notice Records guardian-evidenced cancellation of an outbound lock. Only the vault
    /// calls this, after verifying the cancellation attestation.
    function markCancelled(bytes32 messageHash) external onlyRole(VAULT_ROLE) {
        if (processedMessages[messageHash]) revert MessageAlreadyProcessed();
        if (messageStatus[messageHash] != MessageStatus.Locked) revert MessageNotLocked();
        messageStatus[messageHash] = MessageStatus.Cancelled;
        emit MessageCancelled(messageHash);
    }

    /// @notice Records that an inbound message passed its deadline without executing.
    /// Expired messages are processed: they can never be executed afterwards.
    function markExpired(bytes32 messageHash) external onlyRole(VAULT_ROLE) {
        if (processedMessages[messageHash]) revert MessageAlreadyProcessed();
        processedMessages[messageHash] = true;
        messageStatus[messageHash] = MessageStatus.Expired;
        emit MessageExpired(messageHash);
    }

    function markRefunded(bytes32 messageHash) external onlyRole(VAULT_ROLE) {
        if (processedMessages[messageHash]) revert MessageAlreadyProcessed();
        if (messageStatus[messageHash] != MessageStatus.Cancelled) revert MessageNotCancelled();
        processedMessages[messageHash] = true;
        messageStatus[messageHash] = MessageStatus.Refunded;
        emit MessageRefunded(messageHash);
    }

    function markFailed(bytes32 messageHash, bytes calldata reason) external onlyBridgeActor {
        if (processedMessages[messageHash]) revert MessageAlreadyProcessed();
        messageStatus[messageHash] = MessageStatus.Failed;
        failureReason[messageHash] = reason;
        emit MessageFailed(messageHash, reason);
    }

    function isProcessed(bytes32 messageHash) external view returns (bool) {
        return processedMessages[messageHash];
    }

    function statusOf(bytes32 messageHash) external view returns (uint8) {
        return uint8(messageStatus[messageHash]);
    }

    function nonceUsed(uint256 sourceChainId, uint256 nonce) external view returns (bool) {
        return inboundNonceSeen[sourceChainId][nonce];
    }

    function hashBridgeMessage(BridgeMessageCodec.BridgeMessage calldata message) external pure returns (bytes32) {
        return BridgeMessageCodec.hash(message);
    }
}
