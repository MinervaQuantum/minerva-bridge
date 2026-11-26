// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./BridgeAccessControl.sol";

interface IETHRewardDistributor {
    function depositETHRewards() external payable;
}

contract BridgeFeeCollector is BridgeAccessControl {
    bytes32 public constant FEE_MANAGER_ROLE = keccak256("FEE_MANAGER_ROLE");
    uint16 public constant BPS_DENOMINATOR = 10_000;

    uint16 public lpBps = 7000;
    uint16 public relayerBps = 2000;
    uint16 public treasuryBps = 1000;
    address public rewardDistributor;
    address public treasury;
    address public relayerFeeVault;

    event ETHFeeCollected(address indexed payer, uint256 amount);
    event ETHFeeDistributed(uint256 lpAmount, uint256 relayerAmount, uint256 treasuryAmount);
    event FeeSplitUpdated(uint16 lpBps, uint16 relayerBps, uint16 treasuryBps);

    error InvalidFeeSplit();
    error TransferFailed();

    constructor(address initialOwner, address initialTreasury, address initialRelayerFeeVault)
        BridgeAccessControl(initialOwner)
    {
        treasury = initialTreasury;
        relayerFeeVault = initialRelayerFeeVault;
    }

    receive() external payable {
        collectETHFee();
    }

    function collectETHFee() public payable {
        emit ETHFeeCollected(msg.sender, msg.value);
    }

    function distributeETH() external {
        uint256 amount = address(this).balance;
        uint256 lpAmount = (amount * lpBps) / BPS_DENOMINATOR;
        uint256 relayerAmount = (amount * relayerBps) / BPS_DENOMINATOR;
        uint256 treasuryAmount = amount - lpAmount - relayerAmount;

        if (lpAmount > 0 && rewardDistributor != address(0)) {
            IETHRewardDistributor(rewardDistributor).depositETHRewards{value: lpAmount}();
        }
        _send(relayerFeeVault, relayerAmount);
        _send(treasury, treasuryAmount);
        emit ETHFeeDistributed(lpAmount, relayerAmount, treasuryAmount);
    }

    function setFeeSplit(uint16 newLpBps, uint16 newRelayerBps, uint16 newTreasuryBps)
        external
        onlyRole(FEE_MANAGER_ROLE)
    {
        if (uint256(newLpBps) + newRelayerBps + newTreasuryBps != BPS_DENOMINATOR) revert InvalidFeeSplit();
        lpBps = newLpBps;
        relayerBps = newRelayerBps;
        treasuryBps = newTreasuryBps;
        emit FeeSplitUpdated(newLpBps, newRelayerBps, newTreasuryBps);
    }

    function setRewardDistributor(address distributor) external onlyRole(FEE_MANAGER_ROLE) {
        rewardDistributor = distributor;
    }

    function setTreasury(address newTreasury) external onlyRole(FEE_MANAGER_ROLE) {
        treasury = newTreasury;
    }

    function setRelayerFeeVault(address newVault) external onlyRole(FEE_MANAGER_ROLE) {
        relayerFeeVault = newVault;
    }

    function _send(address recipient, uint256 amount) internal {
        if (amount == 0) return;
        if (recipient == address(0)) revert ZeroAddress();
        (bool ok,) = recipient.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }
}
