// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./BridgeAccessControl.sol";
import "./BridgeGuardianManager.sol";
import "./BridgeMessageCodec.sol";
import "./BridgeMessageRegistry.sol";
import "./IERC20.sol";

interface IRewardShareSink {
    function onVaultShareChange(address user, uint256 oldShares, uint256 newShares) external;
}

/// @title MRVBridgeLiquidityVault
/// @notice Remote-chain (Sepolia, Robinhood Chain, Ethereum) liquidity vault with explicit inventory ledgers.
///
///   balance == lpInventory + protocolInventory + pendingWithdrawalMRV
///
/// - `lpInventory` backs LP shares. Releases draw from protocol inventory first,
///   then LP inventory, and report the split so the other chain can attribute the
///   settled escrow the same way.
/// - `pendingWithdrawalMRV` is reserved for queued withdrawals: a request burns the
///   shares and locks the payout at the request-time price, so later releases
///   cannot touch it and later drift affects nobody else.
/// - `reservedMRV` earmarks part of the inventories for in-flight inbound messages.
/// - Releases require the full bridge message, a guardian threshold attestation
///   and an unexpired deadline, verified on-chain; a relayer may submit but cannot
///   authorize.
contract MRVBridgeLiquidityVault is BridgeAccessControl {
    using BridgeMessageCodec for BridgeMessageCodec.BridgeMessage;

    bytes32 public constant RELAYER_ROLE = keccak256("RELAYER_ROLE");
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");
    bytes32 public constant CAP_MANAGER_ROLE = keccak256("CAP_MANAGER_ROLE");
    uint16 public constant BPS_DENOMINATOR = 10_000;

    IERC20 public immutable mrv;
    address public bridgeMessageRegistry;
    address public rewardDistributor;
    address public guardianManager;
    address public feeCollector;

    // Ledgers.
    uint256 public lpInventory;
    uint256 public protocolInventory;
    uint256 public pendingWithdrawalMRV;
    uint256 public reservedMRV;

    uint256 public totalMRVDeposited;
    uint256 public totalShares;
    uint256 public minDepositAmount;
    uint256 public withdrawalCooldown;
    uint256 public maxSingleRelease;
    uint256 public dailyReleaseCap;
    /// @notice Per-release cap as a fraction of available liquidity (0 = disabled).
    uint256 public maxReleaseBpsOfAvailable;
    /// @notice Daily cap as a fraction of available liquidity at the time of each release (0 = disabled).
    uint256 public dailyReleaseBpsOfAvailable;
    bool public depositsPaused;
    bool public withdrawalsPaused;
    bool public releasesPaused;

    uint256 public nextWithdrawalRequestId = 1;
    uint256 public dailyReleased;
    uint256 public dailyReleaseDay;

    uint256 public minervaChainId;
    /// @notice The chain this vault is deployed on; the destination of every Minerva lock it releases.
    uint256 public localChainId;
    uint256 public expiryMargin;

    mapping(address => uint256) public sharesOf;
    mapping(address => uint256) public pendingWithdrawalSharesOf;
    mapping(bytes32 => uint256) public reservedByMessage;
    mapping(bytes32 => bool) public releasedByMessage;
    mapping(bytes32 => bool) public expiredByMessage;

    struct WithdrawalRequest {
        address owner;
        uint256 shares;
        uint256 mrvAmount; // locked at request time
        uint256 requestTime;
        uint256 unlockTime;
        bool completed;
        bool cancelled;
    }

    mapping(uint256 => WithdrawalRequest) public withdrawalRequests;

    event MRVDeposited(address indexed user, uint256 amount, uint256 shares);
    event WithdrawalRequested(address indexed user, uint256 indexed requestId, uint256 shares, uint256 mrvAmount, uint256 unlockTime);
    event WithdrawalCompleted(address indexed user, uint256 indexed requestId, uint256 mrvAmount);
    event WithdrawalCancelled(address indexed user, uint256 indexed requestId, uint256 sharesRestored);
    event LiquidityReserved(bytes32 indexed messageHash, uint256 amount);
    event LiquidityReleased(bytes32 indexed messageHash, address indexed recipient, uint256 amount, uint256 fromLp, uint256 fromProtocol);
    event LiquidityUnreserved(bytes32 indexed messageHash, uint256 amount);
    event InventoryReplenished(address indexed from, uint256 lpAmount, uint256 protocolAmount);
    event VaultPaused(bytes32 indexed pauseType, bool paused);
    event CapsUpdated(uint256 maxSingleRelease, uint256 dailyReleaseCap, uint256 maxReleaseBpsOfAvailable, uint256 dailyReleaseBpsOfAvailable);
    event RewardDistributorUpdated(address indexed rewardDistributor);
    event BridgeConfigured(uint256 minervaChainId, uint256 localChainId, address registry, address guardianManager, uint256 expiryMargin);
    event InboundMessageExpired(bytes32 indexed messageHash, uint256 deadline);

    error DepositsPaused();
    error WithdrawalsPaused();
    error ReleasesPaused();
    error AmountTooSmall();
    error InvalidAmount();
    error InvalidRecipient();
    error InsufficientShares();
    error InsufficientLiquidity();
    error WithdrawalLocked();
    error NotWithdrawalOwner();
    error WithdrawalAlreadyClosed();
    error MessageAlreadyReleased();
    error MessageNotReserved();
    error MaxSingleReleaseExceeded();
    error DailyReleaseCapExceeded();
    error TransferFailed();
    error BridgeNotConfigured();
    error InvalidSourceChain();
    error InvalidDestinationChain();
    error InvalidSourceAsset();
    error InvalidDestinationAsset();
    error InvalidDeadline();
    error InvalidGuardianAttestation();
    error MessageExpired();
    error MessageNotExpired();
    error InvalidBps();

    constructor(
        address initialOwner,
        IERC20 mrvToken,
        uint256 initialMinDepositAmount,
        uint256 initialWithdrawalCooldown,
        uint256 initialMaxSingleRelease,
        uint256 initialDailyReleaseCap
    ) BridgeAccessControl(initialOwner) {
        if (address(mrvToken) == address(0)) revert ZeroAddress();
        mrv = mrvToken;
        minDepositAmount = initialMinDepositAmount;
        withdrawalCooldown = initialWithdrawalCooldown;
        maxSingleRelease = initialMaxSingleRelease;
        dailyReleaseCap = initialDailyReleaseCap;
    }

    // -------------------------------------------------------------- liquidity

    function deposit(uint256 amount) external {
        if (depositsPaused) revert DepositsPaused();
        if (amount < minDepositAmount) revert AmountTooSmall();

        uint256 oldShares = sharesOf[msg.sender];
        uint256 shares = totalShares == 0 ? amount : (amount * totalShares) / lpInventory;
        if (shares == 0) revert InvalidAmount();

        totalMRVDeposited += amount;
        totalShares += shares;
        sharesOf[msg.sender] += shares;
        lpInventory += amount;

        _safeTransferFrom(msg.sender, address(this), amount);
        _syncRewardShares(msg.sender, oldShares);
        emit MRVDeposited(msg.sender, amount, shares);
    }

    /// @notice Burns shares now and reserves the payout at today's price; it can be
    /// collected after the cooldown. Reserved MRV is never release capacity.
    function requestWithdraw(uint256 shares) external returns (uint256 requestId) {
        if (withdrawalsPaused) revert WithdrawalsPaused();
        if (shares == 0) revert InvalidAmount();
        uint256 oldShares = sharesOf[msg.sender];
        if (oldShares < shares) revert InsufficientShares();

        uint256 mrvAmount = (shares * lpInventory) / totalShares;
        if (mrvAmount == 0) revert InvalidAmount();
        if (mrvAmount > lpInventory - _lpReserved()) revert InsufficientLiquidity();

        sharesOf[msg.sender] = oldShares - shares;
        totalShares -= shares;
        lpInventory -= mrvAmount;
        pendingWithdrawalMRV += mrvAmount;
        pendingWithdrawalSharesOf[msg.sender] += shares;

        requestId = nextWithdrawalRequestId++;
        uint256 unlockTime = block.timestamp + withdrawalCooldown;
        withdrawalRequests[requestId] = WithdrawalRequest({
            owner: msg.sender,
            shares: shares,
            mrvAmount: mrvAmount,
            requestTime: block.timestamp,
            unlockTime: unlockTime,
            completed: false,
            cancelled: false
        });

        _syncRewardShares(msg.sender, oldShares);
        emit WithdrawalRequested(msg.sender, requestId, shares, mrvAmount, unlockTime);
    }

    function completeWithdraw(uint256 requestId) external {
        if (withdrawalsPaused) revert WithdrawalsPaused();
        WithdrawalRequest storage request = withdrawalRequests[requestId];
        if (request.owner != msg.sender) revert NotWithdrawalOwner();
        if (request.completed || request.cancelled) revert WithdrawalAlreadyClosed();
        if (block.timestamp < request.unlockTime) revert WithdrawalLocked();

        request.completed = true;
        pendingWithdrawalMRV -= request.mrvAmount;
        pendingWithdrawalSharesOf[msg.sender] -= request.shares;

        _safeTransfer(msg.sender, request.mrvAmount);
        emit WithdrawalCompleted(msg.sender, requestId, request.mrvAmount);
    }

    /// @notice Returns the reserved MRV to LP inventory and mints the shares it buys at
    /// today's price (no retroactive credit).
    function cancelWithdraw(uint256 requestId) external {
        WithdrawalRequest storage request = withdrawalRequests[requestId];
        if (request.owner != msg.sender) revert NotWithdrawalOwner();
        if (request.completed || request.cancelled) revert WithdrawalAlreadyClosed();

        uint256 oldShares = sharesOf[msg.sender];
        request.cancelled = true;
        pendingWithdrawalMRV -= request.mrvAmount;
        pendingWithdrawalSharesOf[msg.sender] -= request.shares;

        uint256 restored = totalShares == 0 ? request.mrvAmount : (request.mrvAmount * totalShares) / lpInventory;
        lpInventory += request.mrvAmount;
        totalShares += restored;
        sharesOf[msg.sender] = oldShares + restored;

        _syncRewardShares(msg.sender, oldShares);
        emit WithdrawalCancelled(msg.sender, requestId, restored);
    }

    /// @notice Adds inventory without minting shares: settled bridge deposits flow back
    /// to the LPs and the protocol in the proportion the matching release drew on them.
    function replenish(uint256 lpAmount, uint256 protocolAmount) external {
        uint256 total = lpAmount + protocolAmount;
        if (total == 0) revert InvalidAmount();
        lpInventory += lpAmount;
        protocolInventory += protocolAmount;
        _safeTransferFrom(msg.sender, address(this), total);
        emit InventoryReplenished(msg.sender, lpAmount, protocolAmount);
    }

    // ----------------------------------------------------------------- views

    /// @notice Release capacity: LP plus protocol inventory minus in-flight reservations.
    /// Queued withdrawals are already outside the inventories.
    function availableLiquidity() public view returns (uint256) {
        uint256 inventory = lpInventory + protocolInventory;
        return inventory > reservedMRV ? inventory - reservedMRV : 0;
    }

    /// @notice The identity the invariant tests check.
    function ledger()
        external
        view
        returns (uint256 lp, uint256 protocol, uint256 queuedWithdrawals, uint256 reserved, uint256 balance)
    {
        return (lpInventory, protocolInventory, pendingWithdrawalMRV, reservedMRV, mrv.balanceOf(address(this)));
    }

    /// @notice LP-backing inventory (share price = totalVaultMRV / totalShares).
    function totalVaultMRV() public view returns (uint256) {
        return lpInventory;
    }

    function totalActiveLiquidity() external view returns (uint256) {
        return totalShares;
    }

    function activeSharesOf(address user) public view returns (uint256) {
        return sharesOf[user];
    }

    function activeLiquidityOf(address user) external view returns (uint256) {
        return sharesOf[user];
    }

    /// @notice Whether a queued withdrawal is fully backed by reserved MRV (always true
    /// by construction; exposed so interfaces can show it rather than assume it).
    function withdrawalCovered(uint256 requestId) external view returns (bool) {
        WithdrawalRequest storage request = withdrawalRequests[requestId];
        return !request.completed && !request.cancelled && request.mrvAmount <= pendingWithdrawalMRV;
    }

    // ------------------------------------------------------------- releases

    function reserveLiquidity(bytes32 messageHash, uint256 amount) external onlyRole(RELAYER_ROLE) {
        if (releasesPaused) revert ReleasesPaused();
        if (amount == 0) revert InvalidAmount();
        if (reservedByMessage[messageHash] != 0) revert MessageAlreadyReleased();
        _checkReleaseCaps(amount);
        if (availableLiquidity() < amount) revert InsufficientLiquidity();
        reservedByMessage[messageHash] = amount;
        reservedMRV += amount;
        emit LiquidityReserved(messageHash, amount);
    }

    function unreserveLiquidity(bytes32 messageHash) external onlyRole(RELAYER_ROLE) {
        uint256 amount = reservedByMessage[messageHash];
        if (amount == 0) revert MessageNotReserved();
        reservedByMessage[messageHash] = 0;
        reservedMRV -= amount;
        emit LiquidityUnreserved(messageHash, amount);
    }

    /// @notice Releases vault liquidity to the recipient of a Minerva -> remote-chain message.
    /// Draws protocol inventory first, then LP inventory, and reports the split.
    function releaseToBridgeRecipient(
        BridgeMessageCodec.BridgeMessage calldata message,
        bytes[] calldata guardianAttestations
    ) external onlyRole(RELAYER_ROLE) returns (bytes32 messageHash) {
        if (releasesPaused) revert ReleasesPaused();
        _validateInboundMessage(message);
        if (message.deadline <= block.timestamp) revert InvalidDeadline();
        messageHash = BridgeMessageCodec.hash(message);
        if (releasedByMessage[messageHash]) revert MessageAlreadyReleased();
        if (expiredByMessage[messageHash]) revert MessageExpired();
        if (BridgeMessageRegistry(bridgeMessageRegistry).isProcessed(messageHash)) revert MessageAlreadyReleased();
        if (!BridgeGuardianManager(guardianManager).verifyAttestation(messageHash, guardianAttestations)) {
            revert InvalidGuardianAttestation();
        }
        uint256 amount = message.amount;
        _checkReleaseCaps(amount);

        uint256 reserved = reservedByMessage[messageHash];
        if (reserved > 0) {
            if (reserved < amount) revert InsufficientLiquidity();
            reservedByMessage[messageHash] = 0;
            reservedMRV -= reserved;
        } else if (availableLiquidity() < amount) {
            revert InsufficientLiquidity();
        }

        uint256 fromProtocol = amount <= protocolInventory ? amount : protocolInventory;
        uint256 fromLp = amount - fromProtocol;
        if (fromLp > lpInventory) revert InsufficientLiquidity();
        protocolInventory -= fromProtocol;
        lpInventory -= fromLp;

        releasedByMessage[messageHash] = true;
        _recordDailyRelease(amount);
        BridgeMessageRegistry(bridgeMessageRegistry).markExecuted(messageHash);
        _safeTransfer(message.recipient, amount);
        emit LiquidityReleased(messageHash, message.recipient, amount, fromLp, fromProtocol);
    }

    /// @notice Records that an inbound message can never be released here. Anyone may
    /// call it once `deadline + expiryMargin` has passed. Any reservation is freed.
    function markInboundExpired(BridgeMessageCodec.BridgeMessage calldata message) external returns (bytes32 messageHash) {
        _validateInboundMessage(message);
        if (block.timestamp < message.deadline + expiryMargin) revert MessageNotExpired();
        messageHash = BridgeMessageCodec.hash(message);
        if (releasedByMessage[messageHash] || expiredByMessage[messageHash]) revert MessageAlreadyReleased();
        if (BridgeMessageRegistry(bridgeMessageRegistry).isProcessed(messageHash)) revert MessageAlreadyReleased();
        expiredByMessage[messageHash] = true;
        uint256 reserved = reservedByMessage[messageHash];
        if (reserved > 0) {
            reservedByMessage[messageHash] = 0;
            reservedMRV -= reserved;
            emit LiquidityUnreserved(messageHash, reserved);
        }
        BridgeMessageRegistry(bridgeMessageRegistry).markExpired(messageHash);
        emit InboundMessageExpired(messageHash, message.deadline);
    }

    // ---------------------------------------------------------------- admin

    function configureBridge(
        uint256 newMinervaChainId,
        uint256 newLocalChainId,
        address registry,
        address newGuardianManager,
        uint256 newExpiryMargin
    ) external onlyOwner {
        if (registry == address(0) || newGuardianManager == address(0)) revert ZeroAddress();
        if (newMinervaChainId == 0 || newLocalChainId == 0) revert InvalidAmount();
        minervaChainId = newMinervaChainId;
        localChainId = newLocalChainId;
        bridgeMessageRegistry = registry;
        guardianManager = newGuardianManager;
        expiryMargin = newExpiryMargin;
        emit BridgeConfigured(newMinervaChainId, newLocalChainId, registry, newGuardianManager, newExpiryMargin);
    }

    function setRewardDistributor(address distributor) external onlyOwner {
        rewardDistributor = distributor;
        emit RewardDistributorUpdated(distributor);
    }

    function setWithdrawalCooldown(uint256 newCooldown) external onlyOwner {
        withdrawalCooldown = newCooldown;
    }

    function setCaps(
        uint256 newMaxSingleRelease,
        uint256 newDailyReleaseCap,
        uint256 newMaxReleaseBpsOfAvailable,
        uint256 newDailyReleaseBpsOfAvailable
    ) external onlyRole(CAP_MANAGER_ROLE) {
        if (newMaxReleaseBpsOfAvailable > BPS_DENOMINATOR || newDailyReleaseBpsOfAvailable > BPS_DENOMINATOR) revert InvalidBps();
        maxSingleRelease = newMaxSingleRelease;
        dailyReleaseCap = newDailyReleaseCap;
        maxReleaseBpsOfAvailable = newMaxReleaseBpsOfAvailable;
        dailyReleaseBpsOfAvailable = newDailyReleaseBpsOfAvailable;
        emit CapsUpdated(newMaxSingleRelease, newDailyReleaseCap, newMaxReleaseBpsOfAvailable, newDailyReleaseBpsOfAvailable);
    }

    function pauseDeposits(bool paused) external onlyRole(PAUSER_ROLE) {
        depositsPaused = paused;
        emit VaultPaused("DEPOSITS", paused);
    }

    function pauseWithdrawals(bool paused) external onlyRole(PAUSER_ROLE) {
        withdrawalsPaused = paused;
        emit VaultPaused("WITHDRAWALS", paused);
    }

    function pauseReleases(bool paused) external onlyRole(PAUSER_ROLE) {
        releasesPaused = paused;
        emit VaultPaused("RELEASES", paused);
    }

    // ------------------------------------------------------------- internal

    function _validateInboundMessage(BridgeMessageCodec.BridgeMessage calldata message) internal view {
        if (bridgeMessageRegistry == address(0) || guardianManager == address(0) || minervaChainId == 0) {
            revert BridgeNotConfigured();
        }
        if (message.sourceChainId != minervaChainId) revert InvalidSourceChain();
        if (message.destinationChainId != localChainId) revert InvalidDestinationChain();
        if (message.sourceAsset != BridgeMessageCodec.NATIVE_MRV_ASSET) revert InvalidSourceAsset();
        if (message.destinationAsset != address(mrv)) revert InvalidDestinationAsset();
        if (message.recipient == address(0)) revert InvalidRecipient();
        if (message.amount == 0) revert InvalidAmount();
    }

    /// @dev Reservations are earmarked against protocol inventory first.
    function _lpReserved() internal view returns (uint256) {
        return reservedMRV > protocolInventory ? reservedMRV - protocolInventory : 0;
    }

    function _syncRewardShares(address user, uint256 oldShares) internal {
        uint256 newShares = sharesOf[user];
        if (rewardDistributor != address(0)) {
            IRewardShareSink(rewardDistributor).onVaultShareChange(user, oldShares, newShares);
        }
    }

    function _checkReleaseCaps(uint256 amount) internal view {
        if (maxSingleRelease != 0 && amount > maxSingleRelease) revert MaxSingleReleaseExceeded();
        uint256 available = availableLiquidity();
        if (maxReleaseBpsOfAvailable != 0 && amount > (available * maxReleaseBpsOfAvailable) / BPS_DENOMINATOR) {
            revert MaxSingleReleaseExceeded();
        }
        uint256 currentDay = block.timestamp / 1 days;
        uint256 releasedToday = currentDay == dailyReleaseDay ? dailyReleased : 0;
        if (dailyReleaseCap != 0 && releasedToday + amount > dailyReleaseCap) revert DailyReleaseCapExceeded();
        if (dailyReleaseBpsOfAvailable != 0 && releasedToday + amount > (available * dailyReleaseBpsOfAvailable) / BPS_DENOMINATOR) {
            revert DailyReleaseCapExceeded();
        }
    }

    function _recordDailyRelease(uint256 amount) internal {
        uint256 currentDay = block.timestamp / 1 days;
        if (currentDay != dailyReleaseDay) {
            dailyReleaseDay = currentDay;
            dailyReleased = 0;
        }
        dailyReleased += amount;
    }

    function _safeTransfer(address to, uint256 amount) internal {
        if (!mrv.transfer(to, amount)) revert TransferFailed();
    }

    function _safeTransferFrom(address from, address to, uint256 amount) internal {
        if (!mrv.transferFrom(from, to, amount)) revert TransferFailed();
    }
}
