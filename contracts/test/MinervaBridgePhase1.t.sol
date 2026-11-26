// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./Test.sol";
import "../src/BridgeGuardianManager.sol";
import "../src/BridgeMessageCodec.sol";
import "../src/BridgeMessageRegistry.sol";
import "../src/TimeWeightedETHRewardDistributor.sol";
import "../src/MockMRV.sol";
import "../src/MRVBridgeLiquidityVault.sol";

contract MinervaBridgePhase1Test is Test {
    MockMRV mrv;
    MRVBridgeLiquidityVault vault;
    TimeWeightedETHRewardDistributor rewards;
    BridgeMessageRegistry registry;
    BridgeGuardianManager guardians;
    uint256 constant GUARDIAN = 0xA1;

    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    address relayer = address(0xBEEF);
    address recipient = address(0xCAFE);

    function setUp() public {
        mrv = new MockMRV();
        rewards = new TimeWeightedETHRewardDistributor(address(this), 7 days, 0);
        vault = new MRVBridgeLiquidityVault(
            address(this),
            mrv,
            1 ether,
            7 days,
            1_000 ether,
            1_000 ether
        );
        rewards.setVault(address(vault));
        vault.setRewardDistributor(address(rewards));
        vault.grantRole(vault.RELAYER_ROLE(), relayer);
        registry = new BridgeMessageRegistry(address(this));
        address[] memory set = new address[](1);
        set[0] = vm.addr(GUARDIAN);
        guardians = new BridgeGuardianManager(address(this), set, 1);
        vault.configureBridge(77137, 11155111, address(registry), address(guardians), 15 minutes);
        registry.grantRole(registry.VAULT_ROLE(), address(vault));

        mrv.mint(alice, 10_000 ether);
        mrv.mint(bob, 10_000 ether);

        vm.prank(alice);
        mrv.approve(address(vault), type(uint256).max);
        vm.prank(bob);
        mrv.approve(address(vault), type(uint256).max);
        vm.deal(address(this), 100 ether);
    }

    function testDepositMintsSharesAndActiveLiquidity() public {
        vm.prank(alice);
        vault.deposit(100 ether);

        assertEq(vault.sharesOf(alice), 100 ether);
        assertEq(vault.activeLiquidityOf(alice), 100 ether);
        assertEq(vault.totalShares(), 100 ether);
        assertEq(mrv.balanceOf(address(vault)), 100 ether);
    }

    function testWithdrawalRequestCooldownAndCompletion() public {
        vm.prank(alice);
        vault.deposit(100 ether);

        vm.prank(alice);
        uint256 requestId = vault.requestWithdraw(40 ether);

        assertEq(vault.pendingWithdrawalSharesOf(alice), 40 ether);
        assertEq(vault.activeLiquidityOf(alice), 60 ether);

        vm.prank(alice);
        vm.expectRevert();
        vault.completeWithdraw(requestId);

        vm.warp(block.timestamp + 7 days);
        uint256 beforeBalance = mrv.balanceOf(alice);
        vm.prank(alice);
        vault.completeWithdraw(requestId);

        assertEq(mrv.balanceOf(alice), beforeBalance + 40 ether);
        assertEq(vault.sharesOf(alice), 60 ether);
        assertEq(vault.totalShares(), 60 ether);
    }

    function testCancelWithdrawalRestoresRewardActiveShares() public {
        vm.prank(alice);
        vault.deposit(100 ether);

        vm.prank(alice);
        uint256 requestId = vault.requestWithdraw(100 ether);
        assertEq(rewards.rewardSharesOf(alice), 0);

        vm.prank(alice);
        vault.cancelWithdraw(requestId);
        assertEq(rewards.rewardSharesOf(alice), 100 ether);
    }

    function testCannotWithdrawReservedLiquidity() public {
        vm.prank(alice);
        vault.deposit(1_000 ether);

        vm.prank(relayer);
        vault.reserveLiquidity(keccak256("message-1"), 900 ether);

        vm.prank(alice);
        vm.expectRevert();
        vault.requestWithdraw(200 ether);
    }

    function testETHRewardDepositAndClaim() public {
        vm.prank(alice);
        vault.deposit(100 ether);

        rewards.depositETHRewards{value: 1 ether}();
        vm.warp(rewards.epochEnd(rewards.currentEpoch()));
        assertEq(rewards.pendingRewards(alice), 1 ether);

        uint256 beforeBalance = alice.balance;
        vm.prank(alice);
        rewards.claim();
        assertEq(alice.balance, beforeBalance + 1 ether);
        assertEq(rewards.totalETHRewardsClaimed(), 1 ether);
    }

    function testLateDepositDoesNotStealPriorRewards() public {
        vm.prank(alice);
        vault.deposit(100 ether);
        rewards.depositETHRewards{value: 1 ether}();
        vm.warp(rewards.epochEnd(rewards.currentEpoch())); // epoch 0 ends: alice alone was eligible

        vm.prank(bob);
        vault.deposit(100 ether);
        rewards.depositETHRewards{value: 1 ether}();
        vm.warp(rewards.epochEnd(rewards.currentEpoch())); // epoch 1: both, equal weight

        assertEq(rewards.pendingRewards(alice), 1.5 ether);
        assertEq(rewards.pendingRewards(bob), 0.5 ether);
    }

    function testPendingWithdrawalSharesDoNotEarnRewards() public {
        vm.prank(alice);
        vault.deposit(100 ether);
        vm.prank(bob);
        vault.deposit(100 ether);

        vm.prank(alice);
        vault.requestWithdraw(100 ether);
        rewards.depositETHRewards{value: 1 ether}();
        vm.warp(rewards.epochEnd(rewards.currentEpoch()));

        assertEq(rewards.pendingRewards(alice), 0);
        assertEq(rewards.pendingRewards(bob), 1 ether);
    }

    function release(uint256 amount, uint256 nonce) internal returns (bytes32 messageHash) {
        BridgeMessageCodec.BridgeMessage memory message = BridgeMessageCodec.BridgeMessage({
            sourceChainId: 77137,
            destinationChainId: 11155111,
            sourceAsset: BridgeMessageCodec.NATIVE_MRV_ASSET,
            destinationAsset: address(mrv),
            sender: alice,
            recipient: recipient,
            amount: amount,
            fee: 0,
            nonce: nonce,
            deadline: block.timestamp + 1 hours,
            sourceTxHash: bytes32(0)
        });
        bytes[] memory sigs = new bytes[](1);
        sigs[0] = guardianSign(GUARDIAN, BridgeMessageCodec.hash(message));
        vm.prank(relayer);
        return vault.releaseToBridgeRecipient(message, sigs);
    }

    function testBridgeReleaseUsesRealVaultLiquidity() public {
        vm.prank(alice);
        vault.deposit(100 ether);

        bytes32 messageHash = release(25 ether, 2);

        assertEq(mrv.balanceOf(recipient), 25 ether);
        assertEq(mrv.balanceOf(address(vault)), 75 ether);
        assertTrue(vault.releasedByMessage(messageHash));
    }

    function testBridgeReleaseFailsWithInsufficientLiquidity() public {
        vm.prank(alice);
        vault.deposit(10 ether);

        vm.expectRevert();
        release(11 ether, 3);
    }

    function testDuplicateMessageFails() public {
        vm.prank(alice);
        vault.deposit(100 ether);

        release(10 ether, 4);
        vm.expectRevert();
        release(10 ether, 4);
    }

    function testPausedReleaseCannotRelease() public {
        vm.prank(alice);
        vault.deposit(100 ether);

        vault.pauseReleases(true);
        vm.expectRevert();
        release(10 ether, 5);
    }
}
