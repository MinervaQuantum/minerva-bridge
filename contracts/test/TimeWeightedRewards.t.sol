// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./Test.sol";
import "../src/MockMRV.sol";
import "../src/MRVBridgeLiquidityVault.sol";
import "../src/TimeWeightedETHRewardDistributor.sol";

contract TimeWeightedRewardsTest is Test {
    uint256 constant L = 7 days;

    MockMRV mrv;
    MRVBridgeLiquidityVault vault;
    TimeWeightedETHRewardDistributor rewards;

    address alice = address(0xA11CE);
    address bob = address(0xB0B);

    function setUp() public {
        vm.warp(1_000_000);
        mrv = new MockMRV();
        rewards = new TimeWeightedETHRewardDistributor(address(this), L, 0);
        vault = new MRVBridgeLiquidityVault(address(this), mrv, 1 ether, 7 days, 0, 0);
        rewards.setVault(address(vault));
        vault.setRewardDistributor(address(rewards));
        mrv.mint(alice, 10_000 ether);
        mrv.mint(bob, 10_000 ether);
        vm.prank(alice);
        mrv.approve(address(vault), type(uint256).max);
        vm.prank(bob);
        mrv.approve(address(vault), type(uint256).max);
        vm.deal(address(this), 100 ether);
    }

    function t0() internal view returns (uint256) {
        return rewards.epochZeroStart();
    }

    function testHalfEpochDepositorEarnsHalfTheWeight() public {
        vm.prank(alice);
        vault.deposit(100 ether);
        vm.warp(t0() + L / 2);
        vm.prank(bob);
        vault.deposit(100 ether);
        // Funding arrives after both deposits; it is weighted over the whole epoch.
        rewards.depositETHRewards{value: 3 ether}();
        assertEq(rewards.pendingRewards(alice), 0); // nothing is claimable before the epoch ends

        vm.warp(t0() + L);
        assertEq(rewards.pendingRewards(alice), 2 ether);
        assertEq(rewards.pendingRewards(bob), 1 ether);

        uint256 before = alice.balance;
        vm.prank(alice);
        rewards.claim();
        assertEq(alice.balance, before + 2 ether);
        vm.prank(bob);
        rewards.claim();
        assertEq(rewards.totalETHRewardsClaimed(), 3 ether);
    }

    function testDepositJustBeforeFundingEarnsOnlyItsSeconds() public {
        vm.prank(alice);
        vault.deposit(100 ether);
        vm.warp(t0() + L - 1);
        vm.prank(bob);
        vault.deposit(100 ether);
        rewards.depositETHRewards{value: 1 ether}();
        vm.warp(t0() + L);
        // alice: 100 * L share-seconds; bob: 100 * 1.
        uint256 total = 100 * L + 100;
        assertEq(rewards.pendingRewards(alice), (1 ether * (100 * L)) / total);
        assertEq(rewards.pendingRewards(bob), (1 ether * 100) / total);
    }

    function testEpochWithoutLiquidityRollsFundingForward() public {
        rewards.depositETHRewards{value: 1 ether}(); // epoch 0, nobody eligible
        vm.warp(t0() + L);
        vm.prank(alice);
        vault.deposit(100 ether); // epoch 1 from its first second
        assertEq(rewards.distributableOf(0), 0);
        assertEq(rewards.distributableOf(1), 1 ether);
        vm.warp(t0() + 2 * L);
        assertEq(rewards.pendingRewards(alice), 1 ether);
        vm.prank(alice);
        rewards.claim();
        assertEq(alice.balance, 1 ether);
    }

    function testWithdrawalRequestStopsEarningAndCancelResumes() public {
        vm.prank(alice);
        vault.deposit(100 ether);
        vm.prank(bob);
        vault.deposit(100 ether);
        vm.warp(t0() + L / 2);
        vm.prank(alice);
        uint256 requestId = vault.requestWithdraw(100 ether);
        rewards.depositETHRewards{value: 3 ether}();
        vm.warp(t0() + L);
        // alice earned for half the epoch (100*L/2), bob for all of it (100*L): 1 : 2.
        assertEq(rewards.pendingRewards(alice), 1 ether);
        assertEq(rewards.pendingRewards(bob), 2 ether);

        // Cancelling resumes from the cancellation, with no retroactive credit.
        vm.prank(alice);
        vault.cancelWithdraw(requestId);
        rewards.depositETHRewards{value: 2 ether}(); // epoch 1
        vm.warp(t0() + 2 * L);
        assertEq(rewards.pendingRewards(alice), 2 ether);
        assertEq(rewards.pendingRewards(bob), 3 ether);
    }

    function testClaimAcrossManyEpochsMatchesPreviewAndNeverOverpays() public {
        vm.prank(alice);
        vault.deposit(100 ether);
        vm.prank(bob);
        vault.deposit(300 ether);
        uint256 funded;
        for (uint256 e = 0; e < 12; e++) {
            vm.warp(t0() + e * L + 1);
            rewards.depositETHRewards{value: 0.5 ether}();
            funded += 0.5 ether;
        }
        vm.warp(t0() + 12 * L);
        uint256 alicePreview = rewards.pendingRewards(alice);
        uint256 bobPreview = rewards.pendingRewards(bob);
        vm.prank(alice);
        rewards.claim();
        vm.prank(bob);
        rewards.claim();
        assertEq(alice.balance, alicePreview);
        assertEq(bob.balance, bobPreview);
        assertApproxEq(alice.balance, funded / 4, 12);
        assertApproxEq(bob.balance, (funded * 3) / 4, 12);
        assertTrue(alice.balance + bob.balance <= funded);
        assertTrue(rewards.totalETHRewardsClaimed() <= rewards.totalETHRewardsDeposited());
    }

    function testFundingAfterEpochEndBelongsToTheNewEpoch() public {
        vm.prank(alice);
        vault.deposit(100 ether);
        vm.warp(t0() + L + 10); // epoch 1 started, nobody settled yet
        rewards.depositETHRewards{value: 1 ether}();
        assertEq(rewards.distributableOf(0), 0);
        assertEq(rewards.distributableOf(1), 1 ether);
        vm.warp(t0() + 2 * L);
        assertEq(rewards.pendingRewards(alice), 1 ether);
    }
}
