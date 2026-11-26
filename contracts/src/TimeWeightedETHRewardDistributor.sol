// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./BridgeAccessControl.sol";

/// @title TimeWeightedETHRewardDistributor
/// @notice Distributes funded ETH per epoch in proportion to each liquidity
/// provider's share-seconds over that epoch:
///
///   reward_u(e) = funded(e) * shareSeconds_u(e) / totalShareSeconds(e)
///
/// Shares earn from the moment they become active (deposit, cancelled withdrawal)
/// until they stop (withdrawal request). Funding arriving mid-epoch belongs to the
/// epoch it arrives in and is weighted over the whole epoch, so a deposit just
/// before a top-up earns only the seconds after it. An epoch with no share-seconds
/// rolls its funding into the next epoch. No function loops over depositors; every
/// operation is bounded by the number of epochs elapsed since the caller's last touch.
contract TimeWeightedETHRewardDistributor is BridgeAccessControl {
    uint256 public immutable epochLength;
    uint256 public immutable epochZeroStart;

    struct Epoch {
        uint256 funded; // ETH deposited directly for this epoch
        uint256 rolledIn; // ETH rolled over from earlier epochs with no eligible liquidity
        uint256 totalShareSeconds; // frozen once finalized
        uint256 allocated; // sum of payouts credited to accounts so far
        bool finalized;
        bool rolledOver; // funding moved to the next epoch; nothing is distributable here
    }

    struct Account {
        uint256 shares;
        uint256 epoch; // the epoch `shareSeconds` and `lastUpdate` refer to
        uint256 lastUpdate;
        uint256 shareSeconds;
        uint256 claimable;
    }

    address public vault;
    uint256 public minimumRewardDeposit;
    uint256 public totalActiveShares;
    uint256 public globalEpoch; // first epoch that is not yet finalized
    uint256 public globalLastUpdate;
    uint256 public totalETHRewardsDeposited;
    uint256 public totalETHRewardsClaimed;

    mapping(uint256 => Epoch) public epochs;
    mapping(address => Account) public accounts;

    event ETHRewardsDeposited(address indexed depositor, uint256 amount, uint256 epochId);
    event RewardsClaimed(address indexed user, address indexed recipient, uint256 amount);
    event EpochFinalized(uint256 indexed epochId, uint256 distributable, uint256 totalShareSeconds, bool rolledOver);
    event VaultShareUpdated(address indexed user, uint256 oldShares, uint256 newShares);
    event VaultUpdated(address indexed vault);

    error NotVault();
    error InvalidEpoch();
    error NoRewards();
    error ShareMismatch();
    error RewardDepositTooSmall();
    error TransferFailed();

    constructor(address initialOwner, uint256 initialEpochLength, uint256 initialMinimumRewardDeposit)
        BridgeAccessControl(initialOwner)
    {
        epochLength = initialEpochLength == 0 ? 7 days : initialEpochLength;
        minimumRewardDeposit = initialMinimumRewardDeposit;
        epochZeroStart = block.timestamp;
        globalLastUpdate = block.timestamp;
    }

    receive() external payable {
        depositETHRewards();
    }

    modifier onlyVault() {
        if (msg.sender != vault) revert NotVault();
        _;
    }

    // ------------------------------------------------------------------ epochs

    function currentEpoch() public view returns (uint256) {
        return (block.timestamp - epochZeroStart) / epochLength;
    }

    function epochStart(uint256 epochId) public view returns (uint256) {
        return epochZeroStart + epochId * epochLength;
    }

    function epochEnd(uint256 epochId) public view returns (uint256) {
        return epochStart(epochId + 1);
    }

    /// @notice Amount an epoch distributes once finalized (funded plus roll-ins), or 0 if it rolled over.
    function distributableOf(uint256 epochId) public view returns (uint256) {
        Epoch storage epoch = epochs[epochId];
        if (epoch.rolledOver) return 0;
        return epoch.funded + epoch.rolledIn;
    }

    /// @notice Finalizes every elapsed epoch and accrues global share-seconds to now. Anyone may call it.
    function settle() external {
        _settleGlobal();
    }

    // ----------------------------------------------------------------- funding

    function depositETHRewards() public payable {
        _settleGlobal();
        _notify(globalEpoch, msg.value);
    }

    function notifyRewardAmount(uint256 epochId) external payable {
        _settleGlobal();
        if (epochId != globalEpoch) revert InvalidEpoch();
        _notify(epochId, msg.value);
    }

    // ------------------------------------------------------------------ shares

    function onVaultShareChange(address user, uint256 oldShares, uint256 newShares) external onlyVault {
        Account storage account = accounts[user];
        if (account.shares != oldShares) revert ShareMismatch();
        _settleAccount(user);
        totalActiveShares = totalActiveShares - oldShares + newShares;
        account.shares = newShares;
        emit VaultShareUpdated(user, oldShares, newShares);
    }

    function rewardSharesOf(address user) external view returns (uint256) {
        return accounts[user].shares;
    }

    // ------------------------------------------------------------------ claims

    function pendingRewards(address user) external view returns (uint256) {
        return _previewClaimable(user);
    }

    function claim() external {
        _claimTo(msg.sender, msg.sender);
    }

    function claimTo(address recipient) external {
        if (recipient == address(0)) revert ZeroAddress();
        _claimTo(msg.sender, recipient);
    }

    function setVault(address newVault) external onlyOwner {
        if (newVault == address(0)) revert ZeroAddress();
        vault = newVault;
        emit VaultUpdated(newVault);
    }

    // ---------------------------------------------------------------- internal

    function _notify(uint256 epochId, uint256 amount) internal {
        if (amount < minimumRewardDeposit) revert RewardDepositTooSmall();
        epochs[epochId].funded += amount;
        totalETHRewardsDeposited += amount;
        emit ETHRewardsDeposited(msg.sender, amount, epochId);
    }

    function _settleGlobal() internal {
        uint256 current = currentEpoch();
        while (globalEpoch < current) {
            uint256 end = epochEnd(globalEpoch);
            Epoch storage epoch = epochs[globalEpoch];
            epoch.totalShareSeconds += totalActiveShares * (end - globalLastUpdate);
            epoch.finalized = true;
            uint256 distributable = epoch.funded + epoch.rolledIn;
            if (epoch.totalShareSeconds == 0 && distributable > 0) {
                epoch.rolledOver = true;
                epochs[globalEpoch + 1].rolledIn += distributable;
            }
            emit EpochFinalized(globalEpoch, epoch.rolledOver ? 0 : distributable, epoch.totalShareSeconds, epoch.rolledOver);
            globalLastUpdate = end;
            globalEpoch++;
        }
        epochs[current].totalShareSeconds += totalActiveShares * (block.timestamp - globalLastUpdate);
        globalLastUpdate = block.timestamp;
    }

    function _settleAccount(address user) internal {
        _settleGlobal();
        Account storage account = accounts[user];
        if (account.lastUpdate == 0) {
            account.epoch = globalEpoch;
            account.lastUpdate = block.timestamp;
            return;
        }
        while (account.epoch < globalEpoch) {
            uint256 end = epochEnd(account.epoch);
            account.shareSeconds += account.shares * (end - account.lastUpdate);
            Epoch storage epoch = epochs[account.epoch];
            uint256 distributable = epoch.rolledOver ? 0 : epoch.funded + epoch.rolledIn;
            if (distributable > 0 && account.shareSeconds > 0) {
                uint256 payout = (distributable * account.shareSeconds) / epoch.totalShareSeconds;
                account.claimable += payout;
                epoch.allocated += payout;
            }
            account.shareSeconds = 0;
            account.lastUpdate = end;
            account.epoch++;
        }
        account.shareSeconds += account.shares * (block.timestamp - account.lastUpdate);
        account.lastUpdate = block.timestamp;
    }

    /// @dev Read-only mirror of _settleGlobal + _settleAccount. Only ended epochs pay.
    function _previewClaimable(address user) internal view returns (uint256 claimable) {
        Account storage account = accounts[user];
        claimable = account.claimable;
        if (account.lastUpdate == 0) return claimable;
        uint256 current = currentEpoch();
        uint256 shareSeconds = account.shareSeconds;
        uint256 lastUpdate = account.lastUpdate;
        uint256 pendingRollIn = 0; // funding rolling forward through not-yet-finalized empty epochs
        for (uint256 e = account.epoch; e < current; e++) {
            uint256 end = epochEnd(e);
            shareSeconds += account.shares * (end - lastUpdate);
            Epoch storage epoch = epochs[e];
            uint256 totalShareSeconds;
            uint256 distributable;
            if (epoch.finalized) {
                totalShareSeconds = epoch.totalShareSeconds;
                distributable = epoch.rolledOver ? 0 : epoch.funded + epoch.rolledIn;
            } else {
                uint256 from = e == globalEpoch ? globalLastUpdate : epochStart(e);
                totalShareSeconds = epoch.totalShareSeconds + totalActiveShares * (end - from);
                distributable = epoch.funded + epoch.rolledIn + pendingRollIn;
                if (totalShareSeconds == 0) {
                    pendingRollIn = distributable;
                    distributable = 0;
                } else {
                    pendingRollIn = 0;
                }
            }
            if (distributable > 0 && shareSeconds > 0) {
                claimable += (distributable * shareSeconds) / totalShareSeconds;
            }
            shareSeconds = 0;
            lastUpdate = end;
        }
    }

    function _claimTo(address user, address recipient) internal {
        _settleAccount(user);
        Account storage account = accounts[user];
        uint256 amount = account.claimable;
        if (amount == 0) revert NoRewards();
        account.claimable = 0;
        totalETHRewardsClaimed += amount;
        (bool ok,) = recipient.call{value: amount}("");
        if (!ok) revert TransferFailed();
        emit RewardsClaimed(user, recipient, amount);
    }
}
