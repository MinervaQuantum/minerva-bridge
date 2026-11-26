// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./Test.sol";
import "../src/BridgeMessageCodec.sol";
import "../src/MockMRV.sol";
import "../src/MinervaBridgeGuardianVerifier.sol";
import "../src/MinervaBridgeMessageRegistry.sol";
import "../src/MinervaNativeBridgeVault.sol";
import "../src/SepoliaMRVBridgeDepositAdapter.sol";

contract MinervaNativeBridgeVaultTest is Test {
    MinervaBridgeMessageRegistry registry;
    MinervaBridgeGuardianVerifier verifier;
    MinervaNativeBridgeVault vault;
    MockMRV mrv;
    SepoliaMRVBridgeDepositAdapter adapter;

    uint256 constant MINERVA_CHAIN_ID = 77138;
    uint256 constant SEPOLIA_CHAIN_ID = 11155111;
    address constant SEPOLIA_MRV = 0x5987384F96b17B00571696141192Bdc91CcDAA84;

    address alice = address(0xA11CE);
    address relayer = address(0xBEEF);
    address ethereumRecipient = address(0xCAFE);
    address minervaRecipient = address(0xABCD);

    function setUp() public {
        registry = new MinervaBridgeMessageRegistry(address(this));
        address[] memory guardians = new address[](1);
        guardians[0] = relayer;
        verifier = new MinervaBridgeGuardianVerifier(
            address(this),
            guardians,
            1,
            MinervaBridgeGuardianVerifier.GuardianMode.DevnetSingle
        );
        vault = new MinervaNativeBridgeVault(
            address(this),
            registry,
            verifier,
            MINERVA_CHAIN_ID,
            SEPOLIA_CHAIN_ID,
            SEPOLIA_MRV,
            1 ether,
            1_000 ether,
            5_000 ether,
            30,
            15 minutes
        );
        registry.grantRole(registry.VAULT_ROLE(), address(vault));
        registry.grantRole(registry.RELAYER_ROLE(), relayer);
        vault.grantRole(vault.RELAYER_ROLE(), relayer);
        vault.grantRole(vault.PAUSER_ROLE(), address(this));
        vault.grantRole(vault.CAP_MANAGER_ROLE(), address(this));

        mrv = new MockMRV();
        adapter = new SepoliaMRVBridgeDepositAdapter(
            address(this),
            mrv,
            SEPOLIA_CHAIN_ID,
            MINERVA_CHAIN_ID,
            address(0),
            1 ether,
            1_000 ether,
            5_000 ether,
            30
        );
        adapter.grantRole(adapter.PAUSER_ROLE(), address(this));
        adapter.grantRole(adapter.CAP_MANAGER_ROLE(), address(this));

        vm.deal(address(this), 10_000 ether);
        vm.deal(alice, 10_000 ether);
        vault.fundNativeLiquidity{value: 500 ether}();

        mrv.mint(alice, 10_000 ether);
        vm.prank(alice);
        mrv.approve(address(adapter), type(uint256).max);
    }

    function testLockNativeMRVStoresCanonicalMessage() public {
        uint256 deadline = block.timestamp + 1 days;

        vm.prank(alice);
        bytes32 messageHash = vault.lockNativeMRV{value: 100 ether}(ethereumRecipient, deadline);

        (
            address sender,
            address recipient,
            uint256 amount,
            uint256 fee,
            uint256 grossAmount,
            uint256 nonce,
            ,
            uint256 storedDeadline,
            MinervaNativeBridgeVault.LockStatus status
        ) = vault.nativeLocks(messageHash);

        assertEq(sender, alice);
        assertEq(recipient, ethereumRecipient);
        assertEq(amount, 99.7 ether);
        assertEq(fee, 0.3 ether);
        assertEq(grossAmount, 100 ether);
        assertEq(nonce, 1);
        assertEq(storedDeadline, deadline);
        assertEq(uint256(status), uint256(MinervaNativeBridgeVault.LockStatus.Locked));
        assertEq(registry.outboundNonce(), 1);
        assertEq(registry.statusOf(messageHash), uint8(MinervaBridgeMessageRegistry.MessageStatus.Locked));
        assertEq(vault.outstandingRefundLiability(), 100 ether);

        BridgeMessageCodec.BridgeMessage memory message = vault.bridgeMessageForLock(messageHash);
        assertEq(registry.hashBridgeMessage(message), messageHash);

        message.recipient = address(0xDEAD);
        assertNotEq(registry.hashBridgeMessage(message), messageHash);
    }

    function testLockRejectsInvalidInputsAndPausedLocks() public {
        vm.prank(alice);
        vm.expectRevert();
        vault.lockNativeMRV{value: 0}(ethereumRecipient, block.timestamp + 1 days);

        vm.prank(alice);
        vm.expectRevert();
        vault.lockNativeMRV{value: 100 ether}(address(0), block.timestamp + 1 days);

        vm.prank(alice);
        vm.expectRevert();
        vault.lockNativeMRV{value: 100 ether}(ethereumRecipient, block.timestamp);

        vault.setPauseState(false, true, false, false, false);
        vm.prank(alice);
        vm.expectRevert();
        vault.lockNativeMRV{value: 100 ether}(ethereumRecipient, block.timestamp + 1 days);
    }

    function testReleaseNativeMRVRequiresValidGuardianAndMessage() public {
        BridgeMessageCodec.BridgeMessage memory message = inboundMessage(25 ether, 1, block.timestamp + 1 days);
        bytes[] memory attestations = new bytes[](0);
        uint256 beforeBalance = minervaRecipient.balance;

        vm.prank(relayer);
        bytes32 messageHash = vault.releaseNativeMRV(message, attestations);

        assertEq(minervaRecipient.balance, beforeBalance + 25 ether);
        assertEq(vault.releasedInboundMessages(messageHash), true);
        assertEq(registry.statusOf(messageHash), uint8(MinervaBridgeMessageRegistry.MessageStatus.Executed));

        vm.prank(relayer);
        vm.expectRevert();
        vault.releaseNativeMRV(message, attestations);
    }

    function testReleaseRejectsWrongChainAssetAndUnauthorizedExecutor() public {
        bytes[] memory attestations = new bytes[](0);

        BridgeMessageCodec.BridgeMessage memory message = inboundMessage(25 ether, 1, block.timestamp + 1 days);
        vm.prank(alice);
        vm.expectRevert();
        vault.releaseNativeMRV(message, attestations);

        message = inboundMessage(25 ether, 2, block.timestamp + 1 days);
        message.destinationChainId = 1;
        vm.prank(relayer);
        vm.expectRevert();
        vault.releaseNativeMRV(message, attestations);

        message = inboundMessage(25 ether, 3, block.timestamp + 1 days);
        message.sourceAsset = address(0xBAD);
        vm.prank(relayer);
        vm.expectRevert();
        vault.releaseNativeMRV(message, attestations);

        message = inboundMessage(25 ether, 4, block.timestamp + 1 days);
        message.destinationAsset = address(0);
        vm.prank(relayer);
        vm.expectRevert();
        vault.releaseNativeMRV(message, attestations);
    }

    /// A timer never refunds. Only a guardian-attested cancellation does, and an
    /// executed lock can never be cancelled (the F5 double-payout regression).
    function testRefundRequiresGuardianCancellationAndNeverFollowsExecution() public {
        vm.prank(alice);
        bytes32 lockHash = vault.lockNativeMRV{value: 10 ether}(ethereumRecipient, block.timestamp + 1 hours);
        bytes[] memory attestations = new bytes[](0);

        // Deadline and any delay passed: still not refundable.
        vm.warp(block.timestamp + 30 days);
        vm.prank(alice);
        vm.expectRevert(MinervaNativeBridgeVault.MessageNotCancelled.selector);
        vault.refundLockedMRV(lockHash);

        // A non-guardian cannot cancel.
        vm.prank(alice);
        vm.expectRevert(MinervaNativeBridgeVault.InvalidGuardianAttestation.selector);
        vault.cancelOutbound(lockHash, attestations);

        // The guardian cancels (devnet single-guardian mode: executor must be a guardian).
        vm.prank(relayer);
        vault.cancelOutbound(lockHash, attestations);
        assertEq(registry.statusOf(lockHash), uint8(MinervaBridgeMessageRegistry.MessageStatus.Cancelled));

        // Cancelled locks can no longer be confirmed as executed.
        vm.prank(relayer);
        vm.expectRevert(MinervaNativeBridgeVault.MessageNotLocked.selector);
        vault.confirmOutboundExecuted(lockHash, 0, attestations);

        uint256 beforeBalance = alice.balance;
        vm.prank(alice);
        vault.refundLockedMRV(lockHash);
        assertEq(alice.balance, beforeBalance + 10 ether);
        assertEq(registry.statusOf(lockHash), uint8(MinervaBridgeMessageRegistry.MessageStatus.Refunded));
        assertEq(vault.outstandingRefundLiability(), 0);

        // Executed first: cancellation and refund are impossible forever.
        vm.prank(alice);
        bytes32 executedHash = vault.lockNativeMRV{value: 10 ether}(ethereumRecipient, block.timestamp + 1 hours);
        vm.prank(relayer);
        vault.confirmOutboundExecuted(executedHash, 0, attestations);
        vm.warp(block.timestamp + 30 days);
        vm.prank(relayer);
        vm.expectRevert(MinervaNativeBridgeVault.MessageNotLocked.selector);
        vault.cancelOutbound(executedHash, attestations);
        vm.prank(alice);
        vm.expectRevert(MinervaNativeBridgeVault.MessageNotCancelled.selector);
        vault.refundLockedMRV(executedHash);
    }

    /// Inbound expiry and release are mutually exclusive on this chain.
    function testInboundExpiryExcludesRelease() public {
        uint256 deadline = block.timestamp + 1 hours;
        BridgeMessageCodec.BridgeMessage memory message = inboundMessage(25 ether, 7, deadline);
        bytes[] memory attestations = new bytes[](0);

        // Before deadline + margin nobody can expire it.
        vm.warp(deadline + 10 minutes);
        vm.expectRevert(MinervaNativeBridgeVault.MessageNotExpired.selector);
        vault.markInboundExpired(message);

        // After the deadline the relayer can no longer release it either.
        vm.prank(relayer);
        vm.expectRevert(MinervaNativeBridgeVault.InvalidDeadline.selector);
        vault.releaseNativeMRV(message, attestations);

        vm.warp(deadline + 15 minutes);
        bytes32 messageHash = vault.markInboundExpired(message);
        assertTrue(vault.expiredInboundMessages(messageHash));
        assertEq(registry.statusOf(messageHash), uint8(MinervaBridgeMessageRegistry.MessageStatus.Expired));
        assertTrue(registry.processedMessages(messageHash));

        // Released messages cannot be expired.
        BridgeMessageCodec.BridgeMessage memory live = inboundMessage(5 ether, 8, block.timestamp + 1 hours);
        vm.prank(relayer);
        bytes32 liveHash = vault.releaseNativeMRV(live, attestations);
        vm.warp(block.timestamp + 2 hours);
        vm.expectRevert(MinervaNativeBridgeVault.MessageAlreadyProcessed.selector);
        vault.markInboundExpired(live);
        assertTrue(vault.releasedInboundMessages(liveHash));
    }

    function testOutboundExecutionMovesLockIntoNativeLiquidity() public {
        vm.prank(alice);
        bytes32 messageHash = vault.lockNativeMRV{value: 20 ether}(ethereumRecipient, block.timestamp + 30 days);
        bytes[] memory attestations = new bytes[](0);

        assertEq(vault.outstandingRefundLiability(), 20 ether);
        assertEq(vault.availableNativeLiquidity(), 500 ether);
        assertEq(vault.protocolNativeInventory(), 500 ether);

        // LP portion may not exceed the net amount, and only a guardian may settle.
        vm.prank(relayer);
        vm.expectRevert(MinervaNativeBridgeVault.InvalidLpPortion.selector);
        vault.confirmOutboundExecuted(messageHash, 20 ether, attestations);
        vm.prank(alice);
        vm.expectRevert(MinervaNativeBridgeVault.InvalidGuardianAttestation.selector);
        vault.confirmOutboundExecuted(messageHash, 10 ether, attestations);

        // Ethereum drew 10 MRV from LP inventory: the same portion becomes LP-owned here,
        // the remainder (9.94 net + 0.06 fee) is protocol inventory.
        vm.prank(relayer);
        vault.confirmOutboundExecuted(messageHash, 10 ether, attestations);

        assertEq(vault.outstandingRefundLiability(), 0);
        assertEq(vault.lpNativeInventory(), 10 ether);
        assertEq(vault.protocolNativeInventory(), 510 ether);
        assertEq(vault.availableNativeLiquidity(), 520 ether);
        assertEq(registry.statusOf(messageHash), uint8(MinervaBridgeMessageRegistry.MessageStatus.Executed));
        (uint256 lp, uint256 protocol, uint256 escrow, uint256 balance) = vault.ledger();
        assertEq(balance, lp + protocol + escrow);
    }

    /// Releases draw protocol inventory first, then LP inventory, and report the split.
    function testReleaseDrawsProtocolInventoryFirst() public {
        // Build 10 MRV of LP-owned native inventory through a settled lock.
        vm.prank(alice);
        bytes32 lockHash = vault.lockNativeMRV{value: 10 ether}(ethereumRecipient, block.timestamp + 1 hours);
        bytes[] memory attestations = new bytes[](0);
        vm.prank(relayer);
        vault.confirmOutboundExecuted(lockHash, 9.97 ether, attestations);
        assertEq(vault.lpNativeInventory(), 9.97 ether);
        assertEq(vault.protocolNativeInventory(), 500.03 ether);

        // 505 released: 500.03 from protocol, 4.97 from LP.
        BridgeMessageCodec.BridgeMessage memory message = inboundMessage(505 ether, 11, block.timestamp + 1 hours);
        vm.prank(relayer);
        vault.releaseNativeMRV(message, attestations);
        assertEq(vault.protocolNativeInventory(), 0);
        assertEq(vault.lpNativeInventory(), 5 ether);

        // More than the inventories: insufficient.
        BridgeMessageCodec.BridgeMessage memory tooMuch = inboundMessage(5.01 ether, 12, block.timestamp + 1 hours);
        vm.prank(relayer);
        vm.expectRevert(MinervaNativeBridgeVault.InsufficientNativeLiquidity.selector);
        vault.releaseNativeMRV(tooMuch, attestations);
        (uint256 lp, uint256 protocol, uint256 escrow, uint256 balance) = vault.ledger();
        assertEq(balance, lp + protocol + escrow);
    }

    /// The genesis installer writes these slots directly (scripts/minerva/install-native-bridge-genesis.mjs).
    function testLedgerStorageSlotsMatchGenesisInstaller() public view {
        assertEq(vm.load(address(vault), bytes32(uint256(8))), bytes32(uint256(15 minutes))); // expiryMargin
        assertEq(vm.load(address(vault), bytes32(uint256(23))), bytes32(vault.lpNativeInventory()));
        assertEq(vm.load(address(vault), bytes32(uint256(24))), bytes32(vault.protocolNativeInventory()));
        assertEq(uint256(vm.load(address(vault), bytes32(uint256(24)))), 500 ether);
    }

    function testSepoliaAdapterCreatesReverseBridgeDeposit() public {
        uint256 deadline = block.timestamp + 1 days;

        vm.prank(alice);
        bytes32 messageHash = adapter.bridgeToMinerva(minervaRecipient, 100 ether, deadline);

        assertEq(adapter.bridgeDeposits(messageHash), true);
        assertEq(adapter.depositSender(messageHash), alice);
        assertEq(adapter.depositAmount(messageHash), 99.7 ether);
        assertEq(mrv.balanceOf(address(adapter)), 100 ether);
        assertEq(adapter.outboundNonce(), 1);
    }

    function testSepoliaAdapterRejectsPausedAndInvalidDeposits() public {
        vm.prank(alice);
        vm.expectRevert();
        adapter.bridgeToMinerva(address(0), 100 ether, block.timestamp + 1 days);

        adapter.pauseDeposits(true);
        vm.prank(alice);
        vm.expectRevert();
        adapter.bridgeToMinerva(minervaRecipient, 100 ether, block.timestamp + 1 days);
    }

    function testGoldenBridgeMessageVectorMatchesTypescript() public view {
        BridgeMessageCodec.BridgeMessage memory message = BridgeMessageCodec.BridgeMessage({
            sourceChainId: 77138,
            destinationChainId: 11155111,
            sourceAsset: BridgeMessageCodec.NATIVE_MRV_ASSET,
            destinationAsset: SEPOLIA_MRV,
            sender: 0x00000000000000000000000000000000000000A1,
            recipient: 0x00000000000000000000000000000000000000b2,
            amount: 99.7 ether,
            fee: 0.3 ether,
            nonce: 1,
            deadline: 2000000000,
            sourceTxHash: bytes32(0)
        });

        assertEq(
            registry.hashBridgeMessage(message),
            0x7d05832b6f383e668c197ab3a015b8a6b369097116ffccee6b3a8cc1bbdf0805
        );

        message.nonce = 2;
        assertNotEq(
            registry.hashBridgeMessage(message),
            0x7d05832b6f383e668c197ab3a015b8a6b369097116ffccee6b3a8cc1bbdf0805
        );
    }

    function inboundMessage(uint256 amount, uint256 nonce, uint256 deadline)
        internal
        view
        returns (BridgeMessageCodec.BridgeMessage memory)
    {
        return BridgeMessageCodec.BridgeMessage({
            sourceChainId: SEPOLIA_CHAIN_ID,
            destinationChainId: MINERVA_CHAIN_ID,
            sourceAsset: SEPOLIA_MRV,
            destinationAsset: BridgeMessageCodec.NATIVE_MRV_ASSET,
            sender: ethereumRecipient,
            recipient: minervaRecipient,
            amount: amount,
            fee: 0,
            nonce: nonce,
            deadline: deadline,
            sourceTxHash: keccak256(abi.encodePacked("sepolia", nonce))
        });
    }
}
