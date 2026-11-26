// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Placeholder boundary for a future standalone withdrawal queue.
/// V1 keeps withdrawal queue accounting inside MRVBridgeLiquidityVault so share
/// accounting and reward share changes stay atomic.
contract WithdrawalQueue {
    string public constant design = "Integrated in MRVBridgeLiquidityVault for V1";
}
