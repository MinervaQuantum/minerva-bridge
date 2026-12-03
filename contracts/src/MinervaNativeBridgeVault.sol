// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./BridgeAccessControl.sol";
import "./BridgeAttestations.sol";
import "./BridgeMessageCodec.sol";
import "./IMinervaBridgeGuardianVerifier.sol";
import "./MinervaBridgeMessageRegistry.sol";

/// @title MinervaNativeBridgeVault
/// @notice Minerva-side bridge vault. Native MRV locked here is released as ERC-20 MRV on a
/// registered remote chain (Sepolia, Robinhood Chain, Ethereum), and deposits on a remote
/// chain are released as native MRV here. Outbound locks can only be refunded after a
/// guardian-attested cancellation, which guardians issue only once the destination chain has
/// recorded the message as Expired. Inbound messages expire on-chain after their deadline plus
/// a margin and can never execute afterwards. There is no timer-only refund path.
/// @dev Storage order up to `releasedInboundMessages` is fixed: the genesis installer writes
/// slots 2..8 directly (registry, verifier, limits, fee, margin), slot 24 (protocol inventory)
/// and slots 25..27 (remote chains).
contract MinervaNativeBridgeVault is BridgeAccessControl {
    using BridgeMessageCodec for BridgeMessageCodec.BridgeMessage;

    bytes32 public constant RELAYER_ROLE = keccak256("RELAYER_ROLE");
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");
    bytes32 public constant CAP_MANAGER_ROLE = keccak256("CAP_MANAGER_ROLE");
    uint16 public constant BPS_DENOMINATOR = 10_000;

    uint256 public immutable minervaChainId;

    MinervaBridgeMessageRegistry public registry; // slot 2
    IMinervaBridgeGuardianVerifier public guardianVerifier; // slot 3

    uint256 public minBridgeAmount; // slot 4
    uint256 public maxSingleTransfer; // slot 5
    uint256 public dailyTransferCap; // slot 6
    uint256 public bridgeFeeBps; // slot 7
    /// @notice Seconds after a message deadline before it can be marked expired on this
    /// chain. Covers clock drift between chains; releases stop at the deadline itself.
    uint256 public expiryMargin; // slot 8

    bool public globalPaused;
    bool public locksPaused;
    bool public releasesPaused;
    bool public refundsPaused;
    bool public refundOnlyMode;

    uint256 public outstandingRefundLiability;
    uint256 public totalNativeLocked;
    uint256 public totalNativeReleased;
    uint256 public totalNativeRefunded;
    uint256 public totalFeesLocked;
    uint256 public totalFeesRefunded;
    uint256 public dailyLocked;
    uint256 public dailyReleased;
    uint256 public dailyTransferDay;

    enum LockStatus {
        Unknown,
        Locked,
        Executed,
        Refunded,
        Failed, // deprecated: relayer-declared failures no longer make a lock refundable
        Cancelled // guardian-evidenced cancellation; the sender may refund
    }

    struct NativeLock {
        address sender;
        address remoteRecipient;
        uint256 amount;
        uint256 fee;
        uint256 grossAmount;
        uint256 nonce;
        uint256 createdAt;
        uint256 deadline;
        LockStatus status;
        uint256 destinationChainId;
    }

    mapping(bytes32 => NativeLock) public nativeLocks;
    mapping(bytes32 => bool) public releasedInboundMessages;
    // Appended after the original layout.
    mapping(bytes32 => bool) public expiredInboundMessages; // slot 21
    uint256 public totalNativeCancelled; // slot 22
    /// @notice Native coin economically owned by remote-side liquidity providers:
    /// settled locks whose remote release drew on LP inventory. Slot 23.
    uint256 public lpNativeInventory;
    /// @notice Native coin owned by the protocol (genesis seed, fees, settled locks
    /// whose release drew on protocol inventory). Slot 24; the genesis installer sets it.
    uint256 public protocolNativeInventory;
    /// @notice ERC-20 MRV address on each registered remote chain (zero = not registered). Slot 25.
    mapping(uint256 => address) public remoteAssets;
    uint256[] private _remoteChainIds; // slot 26
    /// @notice Remote chain used by `lockNativeMRV(address,uint256)`. Slot 27.
    uint256 public defaultRemoteChainId;

    event NativeLiquidityFunded(address indexed sender, uint256 amount);
    event NativeMRVLocked(
        bytes32 indexed messageHash,
        uint256 indexed nonce,
        address indexed sender,
        address remoteRecipient,
        uint256 amount,
        uint256 fee,
        uint256 sourceChainId,
        uint256 destinationChainId,
        uint256 deadline
    );
    event NativeMRVReleased(
        bytes32 indexed messageHash,
        address indexed recipient,
        uint256 amount,
        uint256 sourceChainId,
        bytes32 sourceTxHash,
        uint256 fromLp,
        uint256 fromProtocol
    );
    event NativeMRVRefunded(bytes32 indexed messageHash, address indexed sender, uint256 amount, bytes reason);
    event OutboundMessageExecuted(bytes32 indexed messageHash, uint256 amount, uint256 lpPortion, uint256 protocolPortion);
    event OutboundMessageCancelled(bytes32 indexed messageHash, address indexed executor);
    event InboundMessageExpired(bytes32 indexed messageHash, uint256 deadline);
    event PauseStateUpdated(bytes32 indexed pauseType, bool paused);
    event BridgeLimitsUpdated(uint256 minBridgeAmount, uint256 maxSingleTransfer, uint256 dailyTransferCap);
    event BridgeFeeUpdated(uint256 bridgeFeeBps);
    event ExpiryMarginUpdated(uint256 expiryMargin);
    event RemoteChainUpdated(uint256 indexed chainId, address asset);
    event DefaultRemoteChainUpdated(uint256 indexed chainId);
    event GuardianVerifierUpdated(address indexed verifier);

    error BridgePaused();
    error LocksPaused();
    error ReleasesPaused();
    error RefundsPaused();
    error RefundOnlyMode();
    error InvalidAmount();
    error AmountTooSmall();
    error MaxSingleTransferExceeded();
    error DailyTransferCapExceeded();
    error InvalidRecipient();
    error InvalidDeadline();
    error InvalidMessage();
    error InvalidSourceChain();
    error InvalidDestinationChain();
    error InvalidSourceAsset();
    error InvalidDestinationAsset();
    error InvalidGuardianAttestation();
    error InvalidLpPortion();
    error InsufficientNativeLiquidity();
    error MessageAlreadyProcessed();
    error MessageExpired();
    error MessageNotExpired();
    error MessageNotLocked();
    error MessageNotCancelled();
    error NotMessageSender();
    error NativeTransferFailed();
    error UnknownRemoteChain();
    error RemoteChainInUse();
    error RemoteChainConfigMismatch();

    /// @param initialRemoteChainIds Remote chains to register at construction; the first one is
    /// the default for `lockNativeMRV(address,uint256)`.
    /// @param initialRemoteAssets The ERC-20 MRV address on each of those chains, same order.
    constructor(
        address initialOwner,
        MinervaBridgeMessageRegistry initialRegistry,
        IMinervaBridgeGuardianVerifier initialGuardianVerifier,
        uint256 initialMinervaChainId,
        uint256[] memory initialRemoteChainIds,
        address[] memory initialRemoteAssets,
        uint256 initialMinBridgeAmount,
        uint256 initialMaxSingleTransfer,
        uint256 initialDailyTransferCap,
        uint256 initialBridgeFeeBps,
        uint256 initialExpiryMargin
    ) BridgeAccessControl(initialOwner) {
        if (address(initialRegistry) == address(0)) revert ZeroAddress();
        if (address(initialGuardianVerifier) == address(0)) revert ZeroAddress();
        if (initialBridgeFeeBps > BPS_DENOMINATOR) revert InvalidAmount();
        if (initialRemoteChainIds.length == 0 || initialRemoteChainIds.length != initialRemoteAssets.length) {
            revert RemoteChainConfigMismatch();
        }

        registry = initialRegistry;
        guardianVerifier = initialGuardianVerifier;
        minervaChainId = initialMinervaChainId;
        minBridgeAmount = initialMinBridgeAmount;
        maxSingleTransfer = initialMaxSingleTransfer;
        dailyTransferCap = initialDailyTransferCap;
        bridgeFeeBps = initialBridgeFeeBps;
        expiryMargin = initialExpiryMargin;

        for (uint256 i = 0; i < initialRemoteChainIds.length; i++) {
            _setRemoteChain(initialRemoteChainIds[i], initialRemoteAssets[i]);
        }
        defaultRemoteChainId = initialRemoteChainIds[0];
        emit DefaultRemoteChainUpdated(initialRemoteChainIds[0]);
    }

    receive() external payable {
        protocolNativeInventory += msg.value;
        emit NativeLiquidityFunded(msg.sender, msg.value);
    }

    /// @notice Adds protocol-owned native liquidity.
    function fundNativeLiquidity() external payable {
        if (msg.value == 0) revert InvalidAmount();
        protocolNativeInventory += msg.value;
        emit NativeLiquidityFunded(msg.sender, msg.value);
    }

    // ---------------------------------------------------------------- outbound

    /// @notice Locks native MRV for release on the default remote chain.
    function lockNativeMRV(address remoteRecipient, uint256 deadline) external payable returns (bytes32 messageHash) {
        return _lock(defaultRemoteChainId, remoteRecipient, deadline);
    }

    /// @notice Locks native MRV for release on `destinationChainId`, which must be registered.
    function lockNativeMRVTo(uint256 destinationChainId, address remoteRecipient, uint256 deadline)
        external
        payable
        returns (bytes32 messageHash)
    {
        return _lock(destinationChainId, remoteRecipient, deadline);
    }

    function _lock(uint256 destinationChainId, address remoteRecipient, uint256 deadline) internal returns (bytes32 messageHash) {
        _requireLockOpen();
        if (remoteAssets[destinationChainId] == address(0)) revert UnknownRemoteChain();
        if (remoteRecipient == address(0)) revert InvalidRecipient();
        if (deadline <= block.timestamp) revert InvalidDeadline();
        if (msg.value == 0) revert InvalidAmount();

        uint256 fee = (msg.value * bridgeFeeBps) / BPS_DENOMINATOR;
        uint256 amount = msg.value - fee;
        if (amount < minBridgeAmount) revert AmountTooSmall();
        _checkTransferCaps(amount, true);

        uint256 nonce = registry.allocateOutboundNonce();
        messageHash = _outboundMessage(destinationChainId, remoteRecipient, amount, fee, nonce, deadline).hash();
        _storeLock(messageHash, destinationChainId, remoteRecipient, amount, fee, nonce, deadline);

        outstandingRefundLiability += msg.value;
        totalNativeLocked += amount;
        totalFeesLocked += fee;
        registry.createOutboundMessage(messageHash, msg.sender, amount);
    }

    function _outboundMessage(
        uint256 destinationChainId,
        address remoteRecipient,
        uint256 amount,
        uint256 fee,
        uint256 nonce,
        uint256 deadline
    ) internal view returns (BridgeMessageCodec.BridgeMessage memory) {
        return BridgeMessageCodec.BridgeMessage({
            sourceChainId: minervaChainId,
            destinationChainId: destinationChainId,
            sourceAsset: BridgeMessageCodec.NATIVE_MRV_ASSET,
            destinationAsset: remoteAssets[destinationChainId],
            sender: msg.sender,
            recipient: remoteRecipient,
            amount: amount,
            fee: fee,
            nonce: nonce,
            deadline: deadline,
            sourceTxHash: bytes32(0)
        });
    }

    function _storeLock(
        bytes32 messageHash,
        uint256 destinationChainId,
        address remoteRecipient,
        uint256 amount,
        uint256 fee,
        uint256 nonce,
        uint256 deadline
    ) internal {
        NativeLock storage nativeLock = nativeLocks[messageHash];
        nativeLock.sender = msg.sender;
        nativeLock.remoteRecipient = remoteRecipient;
        nativeLock.amount = amount;
        nativeLock.fee = fee;
        nativeLock.grossAmount = msg.value;
        nativeLock.nonce = nonce;
        nativeLock.createdAt = block.timestamp;
        nativeLock.deadline = deadline;
        nativeLock.status = LockStatus.Locked;
        nativeLock.destinationChainId = destinationChainId;

        emit NativeMRVLocked(
            messageHash, nonce, msg.sender, remoteRecipient, amount, fee, minervaChainId, destinationChainId, deadline
        );
    }

    /// @notice Settles an executed outbound lock with guardian evidence of the remote
    /// release. `lpPortion` is the part of the released amount that the remote chain drew
    /// from LP-owned inventory; the same portion of the escrow becomes LP-owned native
    /// inventory here, the rest (including the fee) becomes protocol inventory. Anyone
    /// may submit the attestation.
    function confirmOutboundExecuted(bytes32 messageHash, uint256 lpPortion, bytes[] calldata guardianAttestations) external {
        NativeLock storage nativeLock = nativeLocks[messageHash];
        if (nativeLock.status != LockStatus.Locked) revert MessageNotLocked();
        if (lpPortion > nativeLock.amount) revert InvalidLpPortion();
        bytes32 attested = BridgeAttestations.executedHash(messageHash, nativeLock.destinationChainId, lpPortion);
        if (!guardianVerifier.verifyAttestation(attested, guardianAttestations, msg.sender)) {
            revert InvalidGuardianAttestation();
        }
        nativeLock.status = LockStatus.Executed;
        outstandingRefundLiability -= nativeLock.grossAmount;
        uint256 protocolPortion = nativeLock.grossAmount - lpPortion;
        lpNativeInventory += lpPortion;
        protocolNativeInventory += protocolPortion;
        registry.markExecuted(messageHash);
        emit OutboundMessageExecuted(messageHash, nativeLock.amount, lpPortion, protocolPortion);
    }

    /// @notice Cancels an outbound lock with guardian evidence that the destination
    /// recorded the message as Expired. Anyone may submit the attestation. A timer
    /// alone never cancels a lock.
    function cancelOutbound(bytes32 messageHash, bytes[] calldata guardianAttestations) external {
        NativeLock storage nativeLock = nativeLocks[messageHash];
        if (nativeLock.status != LockStatus.Locked) revert MessageNotLocked();
        bytes32 attested = BridgeAttestations.cancelHash(messageHash, nativeLock.destinationChainId);
        if (!guardianVerifier.verifyAttestation(attested, guardianAttestations, msg.sender)) {
            revert InvalidGuardianAttestation();
        }
        nativeLock.status = LockStatus.Cancelled;
        totalNativeCancelled += nativeLock.amount;
        registry.markCancelled(messageHash);
        emit OutboundMessageCancelled(messageHash, msg.sender);
    }

    function refundLockedMRV(bytes32 messageHash) external {
        if (globalPaused && !refundOnlyMode) revert BridgePaused();
        if (refundsPaused) revert RefundsPaused();

        NativeLock storage nativeLock = nativeLocks[messageHash];
        if (nativeLock.status != LockStatus.Cancelled) revert MessageNotCancelled();
        if (nativeLock.sender != msg.sender) revert NotMessageSender();

        uint256 refundAmount = nativeLock.grossAmount;
        nativeLock.status = LockStatus.Refunded;
        outstandingRefundLiability -= refundAmount;
        totalNativeRefunded += nativeLock.amount;
        totalFeesRefunded += nativeLock.fee;
        registry.markRefunded(messageHash);
        _sendNative(payable(msg.sender), refundAmount);

        emit NativeMRVRefunded(messageHash, msg.sender, refundAmount, bytes("cancelled"));
    }

    // ----------------------------------------------------------------- inbound

    function releaseNativeMRV(BridgeMessageCodec.BridgeMessage calldata message, bytes[] calldata guardianAttestations)
        external
        returns (bytes32 messageHash)
    {
        _requireReleaseOpen();
        _validateInboundMessage(message);
        if (message.deadline <= block.timestamp) revert InvalidDeadline();
        messageHash = BridgeMessageCodec.hash(message);
        if (releasedInboundMessages[messageHash]) revert MessageAlreadyProcessed();
        if (expiredInboundMessages[messageHash]) revert MessageExpired();
        if (registry.processedMessages(messageHash)) revert MessageAlreadyProcessed();
        if (!guardianVerifier.verifyAttestation(messageHash, guardianAttestations, msg.sender)) {
            revert InvalidGuardianAttestation();
        }
        // Protocol inventory absorbs utilisation before LP inventory.
        uint256 fromProtocol = message.amount <= protocolNativeInventory ? message.amount : protocolNativeInventory;
        uint256 fromLp = message.amount - fromProtocol;
        if (fromLp > lpNativeInventory) revert InsufficientNativeLiquidity();
        _checkTransferCaps(message.amount, false);

        protocolNativeInventory -= fromProtocol;
        lpNativeInventory -= fromLp;
        releasedInboundMessages[messageHash] = true;
        registry.markInboundNonce(message.sourceChainId, message.nonce, messageHash);
        registry.markExecuted(messageHash);
        totalNativeReleased += message.amount;
        _sendNative(payable(message.recipient), message.amount);

        emit NativeMRVReleased(
            messageHash, message.recipient, message.amount, message.sourceChainId, message.sourceTxHash, fromLp, fromProtocol
        );
    }

    /// @notice Records that an inbound message can never execute here. Anyone may call
    /// it once `deadline + expiryMargin` has passed. Guardians use this record as the
    /// evidence for cancelling the source-side lock.
    function markInboundExpired(BridgeMessageCodec.BridgeMessage calldata message) external returns (bytes32 messageHash) {
        _validateInboundMessage(message);
        if (block.timestamp < message.deadline + expiryMargin) revert MessageNotExpired();
        messageHash = BridgeMessageCodec.hash(message);
        if (releasedInboundMessages[messageHash] || expiredInboundMessages[messageHash]) revert MessageAlreadyProcessed();
        if (registry.processedMessages(messageHash)) revert MessageAlreadyProcessed();
        expiredInboundMessages[messageHash] = true;
        registry.markExpired(messageHash);
        emit InboundMessageExpired(messageHash, message.deadline);
    }

    /// @notice Release capacity: LP plus protocol inventory. Escrow (locked, unsettled
    /// native coin) is never capacity.
    function availableNativeLiquidity() public view returns (uint256) {
        return lpNativeInventory + protocolNativeInventory;
    }

    /// @notice The ledger identity the invariant tests check:
    /// balance == lpNativeInventory + protocolNativeInventory + outstandingRefundLiability.
    function ledger()
        external
        view
        returns (uint256 lpInventory, uint256 protocolInventory, uint256 escrow, uint256 balance)
    {
        return (lpNativeInventory, protocolNativeInventory, outstandingRefundLiability, address(this).balance);
    }

    /// @notice Registered remote chain ids, in registration order.
    function remoteChainIds() external view returns (uint256[] memory) {
        return _remoteChainIds;
    }

    function isRemoteChain(uint256 chainId) public view returns (bool) {
        return remoteAssets[chainId] != address(0);
    }

    function executedHashFor(bytes32 messageHash, uint256 lpPortion) external view returns (bytes32) {
        NativeLock storage nativeLock = nativeLocks[messageHash];
        if (nativeLock.status == LockStatus.Unknown) revert MessageNotLocked();
        return BridgeAttestations.executedHash(messageHash, nativeLock.destinationChainId, lpPortion);
    }

    function bridgeMessageForLock(bytes32 messageHash)
        external
        view
        returns (BridgeMessageCodec.BridgeMessage memory message)
    {
        NativeLock storage nativeLock = nativeLocks[messageHash];
        if (nativeLock.status == LockStatus.Unknown) revert MessageNotLocked();
        message = BridgeMessageCodec.BridgeMessage({
            sourceChainId: minervaChainId,
            destinationChainId: nativeLock.destinationChainId,
            sourceAsset: BridgeMessageCodec.NATIVE_MRV_ASSET,
            destinationAsset: remoteAssets[nativeLock.destinationChainId],
            sender: nativeLock.sender,
            recipient: nativeLock.remoteRecipient,
            amount: nativeLock.amount,
            fee: nativeLock.fee,
            nonce: nativeLock.nonce,
            deadline: nativeLock.deadline,
            sourceTxHash: bytes32(0)
        });
    }

    function cancelHashFor(bytes32 messageHash) external view returns (bytes32) {
        NativeLock storage nativeLock = nativeLocks[messageHash];
        if (nativeLock.status == LockStatus.Unknown) revert MessageNotLocked();
        return BridgeAttestations.cancelHash(messageHash, nativeLock.destinationChainId);
    }

    // ------------------------------------------------------------------- admin

    /// @notice Registers or updates the ERC-20 MRV address for a remote chain. Passing the
    /// zero address removes the chain; the default remote chain cannot be removed. Locks
    /// already in flight keep the chain id and asset recorded in their message hash.
    function setRemoteChain(uint256 chainId, address asset) external onlyOwner {
        if (asset == address(0)) {
            if (chainId == defaultRemoteChainId) revert RemoteChainInUse();
            if (remoteAssets[chainId] == address(0)) revert UnknownRemoteChain();
            delete remoteAssets[chainId];
            uint256 length = _remoteChainIds.length;
            for (uint256 i = 0; i < length; i++) {
                if (_remoteChainIds[i] == chainId) {
                    _remoteChainIds[i] = _remoteChainIds[length - 1];
                    _remoteChainIds.pop();
                    break;
                }
            }
            emit RemoteChainUpdated(chainId, address(0));
            return;
        }
        _setRemoteChain(chainId, asset);
    }

    /// @notice Points the vault at a new guardian set, e.g. to move from secp256k1 to ML-DSA-65
    /// attestations. Pending locks are settled or cancelled against the new set from then on.
    function setGuardianVerifier(IMinervaBridgeGuardianVerifier newVerifier) external onlyOwner {
        if (address(newVerifier) == address(0)) revert ZeroAddress();
        guardianVerifier = newVerifier;
        emit GuardianVerifierUpdated(address(newVerifier));
    }

    function setDefaultRemoteChain(uint256 chainId) external onlyOwner {
        if (remoteAssets[chainId] == address(0)) revert UnknownRemoteChain();
        defaultRemoteChainId = chainId;
        emit DefaultRemoteChainUpdated(chainId);
    }

    function setPauseState(
        bool newGlobalPaused,
        bool newLocksPaused,
        bool newReleasesPaused,
        bool newRefundsPaused,
        bool newRefundOnlyMode
    ) external onlyRole(PAUSER_ROLE) {
        globalPaused = newGlobalPaused;
        locksPaused = newLocksPaused;
        releasesPaused = newReleasesPaused;
        refundsPaused = newRefundsPaused;
        refundOnlyMode = newRefundOnlyMode;
        emit PauseStateUpdated("GLOBAL", newGlobalPaused);
        emit PauseStateUpdated("LOCKS", newLocksPaused);
        emit PauseStateUpdated("RELEASES", newReleasesPaused);
        emit PauseStateUpdated("REFUNDS", newRefundsPaused);
        emit PauseStateUpdated("REFUND_ONLY", newRefundOnlyMode);
    }

    function setBridgeLimits(uint256 newMinBridgeAmount, uint256 newMaxSingleTransfer, uint256 newDailyTransferCap)
        external
        onlyRole(CAP_MANAGER_ROLE)
    {
        minBridgeAmount = newMinBridgeAmount;
        maxSingleTransfer = newMaxSingleTransfer;
        dailyTransferCap = newDailyTransferCap;
        emit BridgeLimitsUpdated(newMinBridgeAmount, newMaxSingleTransfer, newDailyTransferCap);
    }

    function setBridgeFeeBps(uint256 newBridgeFeeBps) external onlyOwner {
        if (newBridgeFeeBps > BPS_DENOMINATOR) revert InvalidAmount();
        bridgeFeeBps = newBridgeFeeBps;
        emit BridgeFeeUpdated(newBridgeFeeBps);
    }

    function setExpiryMargin(uint256 newExpiryMargin) external onlyOwner {
        expiryMargin = newExpiryMargin;
        emit ExpiryMarginUpdated(newExpiryMargin);
    }

    // ---------------------------------------------------------------- internal

    function _setRemoteChain(uint256 chainId, address asset) internal {
        if (chainId == 0 || chainId == minervaChainId) revert InvalidDestinationChain();
        if (asset == address(0)) revert ZeroAddress();
        if (remoteAssets[chainId] == address(0)) _remoteChainIds.push(chainId);
        remoteAssets[chainId] = asset;
        emit RemoteChainUpdated(chainId, asset);
    }

    function _requireLockOpen() internal view {
        if (globalPaused) revert BridgePaused();
        if (refundOnlyMode) revert RefundOnlyMode();
        if (locksPaused) revert LocksPaused();
    }

    function _requireReleaseOpen() internal view {
        if (globalPaused) revert BridgePaused();
        if (refundOnlyMode) revert RefundOnlyMode();
        if (releasesPaused) revert ReleasesPaused();
    }

    function _validateInboundMessage(BridgeMessageCodec.BridgeMessage calldata message) internal view {
        address sourceAsset = remoteAssets[message.sourceChainId];
        if (sourceAsset == address(0)) revert InvalidSourceChain();
        if (message.destinationChainId != minervaChainId) revert InvalidDestinationChain();
        if (message.sourceAsset != sourceAsset) revert InvalidSourceAsset();
        if (message.destinationAsset != BridgeMessageCodec.NATIVE_MRV_ASSET) revert InvalidDestinationAsset();
        if (message.recipient == address(0)) revert InvalidRecipient();
        if (message.amount == 0) revert InvalidAmount();
    }

    function _checkTransferCaps(uint256 amount, bool isLock) internal {
        if (maxSingleTransfer != 0 && amount > maxSingleTransfer) revert MaxSingleTransferExceeded();
        uint256 currentDay = block.timestamp / 1 days;
        if (currentDay != dailyTransferDay) {
            dailyTransferDay = currentDay;
            dailyLocked = 0;
            dailyReleased = 0;
        }
        uint256 usedToday = isLock ? dailyLocked : dailyReleased;
        if (dailyTransferCap != 0 && usedToday + amount > dailyTransferCap) revert DailyTransferCapExceeded();
        if (isLock) dailyLocked += amount;
        else dailyReleased += amount;
    }

    function _sendNative(address payable recipient, uint256 amount) internal {
        (bool ok,) = recipient.call{value: amount}("");
        if (!ok) revert NativeTransferFailed();
    }
}
