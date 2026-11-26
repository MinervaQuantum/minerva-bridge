// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./Test.sol";
import "../src/BridgeAttestations.sol";
import "../src/BridgeGuardianManager.sol";
import "../src/BridgeMessageCodec.sol";
import "../src/BridgeMessageRegistry.sol";
import "../src/MockMRV.sol";
import "../src/MRVBridgeLiquidityVault.sol";
import "../src/SepoliaMRVBridgeDepositAdapter.sol";

/// Ethereum-side safety: releases verified on-chain (message, guardians, deadline),
/// inbound expiry, and guardian-evidenced deposit cancellation with escrow accounting.
contract EthereumBridgeSafetyTest is Test {
    uint256 constant MINERVA_CHAIN_ID = 77137;
    uint256 constant SEPOLIA_CHAIN_ID = 11155111;
    uint256 constant GUARDIAN_A = 0xA1;
    uint256 constant GUARDIAN_B = 0xB2;
    uint256 constant GUARDIAN_C = 0xC3;

    MockMRV mrv;
    MRVBridgeLiquidityVault vault;
    BridgeMessageRegistry registry;
    BridgeGuardianManager guardians;
    SepoliaMRVBridgeDepositAdapter adapter;

    address alice = address(0xA11CE);
    address relayer = address(0xBEEF);
    address recipient = address(0xCAFE);
    address minervaRecipient = address(0xABCD);

    function setUp() public {
        mrv = new MockMRV();
        vault = new MRVBridgeLiquidityVault(address(this), mrv, 1 ether, 7 days, 1_000 ether, 5_000 ether);
        registry = new BridgeMessageRegistry(address(this));
        address[] memory set = new address[](3);
        set[0] = vm.addr(GUARDIAN_A);
        set[1] = vm.addr(GUARDIAN_B);
        set[2] = vm.addr(GUARDIAN_C);
        guardians = new BridgeGuardianManager(address(this), set, 2);
        vault.configureBridge(MINERVA_CHAIN_ID, SEPOLIA_CHAIN_ID, address(registry), address(guardians), 15 minutes);
        vault.grantRole(vault.RELAYER_ROLE(), relayer);
        registry.grantRole(registry.VAULT_ROLE(), address(vault));

        adapter = new SepoliaMRVBridgeDepositAdapter(
            address(this), mrv, SEPOLIA_CHAIN_ID, MINERVA_CHAIN_ID, address(vault), 1 ether, 1_000 ether, 5_000 ether, 30
        );
        adapter.setGuardianManager(address(guardians));

        mrv.mint(alice, 10_000 ether);
        vm.prank(alice);
        mrv.approve(address(vault), type(uint256).max);
        vm.prank(alice);
        mrv.approve(address(adapter), type(uint256).max);
        vm.prank(alice);
        vault.deposit(1_000 ether);
    }

    function inbound(uint256 amount, uint256 nonce, uint256 deadline) internal view returns (BridgeMessageCodec.BridgeMessage memory) {
        return BridgeMessageCodec.BridgeMessage({
            sourceChainId: MINERVA_CHAIN_ID,
            destinationChainId: SEPOLIA_CHAIN_ID,
            sourceAsset: BridgeMessageCodec.NATIVE_MRV_ASSET,
            destinationAsset: address(mrv),
            sender: alice,
            recipient: recipient,
            amount: amount,
            fee: 0,
            nonce: nonce,
            deadline: deadline,
            sourceTxHash: bytes32(0)
        });
    }

    function twoOfThree(bytes32 messageHash) internal pure returns (bytes[] memory sigs) {
        // The manager requires strictly ascending signer addresses; sort A and B by address.
        address a = vm.addr(GUARDIAN_A);
        address b = vm.addr(GUARDIAN_B);
        sigs = new bytes[](2);
        if (a < b) {
            sigs[0] = guardianSign(GUARDIAN_A, messageHash);
            sigs[1] = guardianSign(GUARDIAN_B, messageHash);
        } else {
            sigs[0] = guardianSign(GUARDIAN_B, messageHash);
            sigs[1] = guardianSign(GUARDIAN_A, messageHash);
        }
    }

    function testReleaseRequiresGuardianThresholdMessageAndDeadline() public {
        BridgeMessageCodec.BridgeMessage memory message = inbound(25 ether, 1, block.timestamp + 1 hours);
        bytes32 messageHash = BridgeMessageCodec.hash(message);

        // One guardian is not enough.
        bytes[] memory one = new bytes[](1);
        one[0] = guardianSign(GUARDIAN_A, messageHash);
        vm.prank(relayer);
        vm.expectRevert(MRVBridgeLiquidityVault.InvalidGuardianAttestation.selector);
        vault.releaseToBridgeRecipient(message, one);

        // Signatures over a different message do not count.
        BridgeMessageCodec.BridgeMessage memory other = inbound(26 ether, 1, block.timestamp + 1 hours);
        vm.prank(relayer);
        vm.expectRevert(MRVBridgeLiquidityVault.InvalidGuardianAttestation.selector);
        vault.releaseToBridgeRecipient(other, twoOfThree(messageHash));

        // A non-relayer cannot submit even with valid attestations.
        vm.prank(alice);
        vm.expectRevert();
        vault.releaseToBridgeRecipient(message, twoOfThree(messageHash));

        // Wrong chain is rejected before anything else.
        BridgeMessageCodec.BridgeMessage memory wrongChain = inbound(25 ether, 2, block.timestamp + 1 hours);
        wrongChain.sourceChainId = 1;
        vm.prank(relayer);
        vm.expectRevert(MRVBridgeLiquidityVault.InvalidSourceChain.selector);
        vault.releaseToBridgeRecipient(wrongChain, twoOfThree(BridgeMessageCodec.hash(wrongChain)));

        // Valid release.
        vm.prank(relayer);
        bytes32 released = vault.releaseToBridgeRecipient(message, twoOfThree(messageHash));
        assertEq(released, messageHash);
        assertEq(mrv.balanceOf(recipient), 25 ether);
        assertTrue(vault.releasedByMessage(messageHash));
        assertEq(uint256(registry.statusOf(messageHash)), uint256(BridgeMessageRegistry.MessageStatus.Executed));

        // Replay is rejected.
        vm.prank(relayer);
        vm.expectRevert(MRVBridgeLiquidityVault.MessageAlreadyReleased.selector);
        vault.releaseToBridgeRecipient(message, twoOfThree(messageHash));

        // Past the deadline nothing is released, whatever the attestations say.
        BridgeMessageCodec.BridgeMessage memory late = inbound(25 ether, 3, block.timestamp + 1 hours);
        vm.warp(block.timestamp + 1 hours);
        vm.prank(relayer);
        vm.expectRevert(MRVBridgeLiquidityVault.InvalidDeadline.selector);
        vault.releaseToBridgeRecipient(late, twoOfThree(BridgeMessageCodec.hash(late)));
    }

    function testInboundExpiryFreesReservationAndBlocksRelease() public {
        BridgeMessageCodec.BridgeMessage memory message = inbound(100 ether, 4, block.timestamp + 1 hours);
        bytes32 messageHash = BridgeMessageCodec.hash(message);
        vm.prank(relayer);
        vault.reserveLiquidity(messageHash, 100 ether);
        assertEq(vault.availableLiquidity(), 900 ether);

        vm.warp(block.timestamp + 1 hours + 14 minutes);
        vm.expectRevert(MRVBridgeLiquidityVault.MessageNotExpired.selector);
        vault.markInboundExpired(message);

        vm.warp(block.timestamp + 1 minutes);
        vault.markInboundExpired(message);
        assertTrue(vault.expiredByMessage(messageHash));
        assertEq(vault.availableLiquidity(), 1_000 ether);
        assertEq(uint256(registry.statusOf(messageHash)), uint256(BridgeMessageRegistry.MessageStatus.Expired));

        vm.prank(relayer);
        vm.expectRevert(MRVBridgeLiquidityVault.InvalidDeadline.selector);
        vault.releaseToBridgeRecipient(message, twoOfThree(messageHash));
    }

    /// Vector shared with the TypeScript relayer (cancelAttestationHash in bridge-config).
    function testCancelHashVectorMatchesTypescript() public pure {
        bytes32 messageHash = 0x1111111111111111111111111111111111111111111111111111111111111111;
        assertEq(
            BridgeAttestations.cancelHash(messageHash, 77137),
            0x6f9fdcf33d6f62c6552e30dbd710231649a9676746bc582c8413de9bff3e7e75
        );
        assertNotEq(BridgeAttestations.cancelHash(messageHash, 77138), BridgeAttestations.cancelHash(messageHash, 77137));
    }

    function testUnconfiguredVaultCannotRelease() public {
        MRVBridgeLiquidityVault bare = new MRVBridgeLiquidityVault(address(this), mrv, 1 ether, 7 days, 0, 0);
        bare.grantRole(bare.RELAYER_ROLE(), relayer);
        BridgeMessageCodec.BridgeMessage memory message = inbound(1 ether, 1, block.timestamp + 1 hours);
        vm.prank(relayer);
        vm.expectRevert(MRVBridgeLiquidityVault.BridgeNotConfigured.selector);
        bare.releaseToBridgeRecipient(message, twoOfThree(BridgeMessageCodec.hash(message)));
    }

    function testDepositEscrowCancellationAndSettledSweep() public {
        vm.prank(alice);
        bytes32 depositHash = adapter.bridgeToMinerva(minervaRecipient, 100 ether, block.timestamp + 1 hours);
        assertEq(adapter.escrowedMRV(), 100 ether);
        assertEq(adapter.settledLpMRV() + adapter.settledProtocolMRV(), 0);
        assertEq(uint256(adapter.depositStatus(depositHash)), uint256(SepoliaMRVBridgeDepositAdapter.DepositStatus.Escrowed));

        // Escrow can never be swept into LP inventory.
        vm.expectRevert(SepoliaMRVBridgeDepositAdapter.NothingToSweep.selector);
        adapter.sweepSettledToVault();

        // No refund without cancellation, whatever the time.
        vm.warp(block.timestamp + 30 days);
        vm.prank(alice);
        vm.expectRevert(SepoliaMRVBridgeDepositAdapter.DepositNotCancelled.selector);
        adapter.refundDeposit(depositHash);

        // Cancellation needs a guardian threshold over the cancel hash bound to the destination chain.
        bytes32 cancelHash = adapter.cancelHashFor(depositHash);
        assertEq(cancelHash, BridgeAttestations.cancelHash(depositHash, MINERVA_CHAIN_ID));
        bytes[] memory one = new bytes[](1);
        one[0] = guardianSign(GUARDIAN_A, cancelHash);
        vm.expectRevert(SepoliaMRVBridgeDepositAdapter.InvalidGuardianAttestation.selector);
        adapter.cancelDeposit(depositHash, one);
        // A release attestation (over the message hash) is not a cancellation attestation.
        vm.expectRevert(SepoliaMRVBridgeDepositAdapter.InvalidGuardianAttestation.selector);
        adapter.cancelDeposit(depositHash, twoOfThree(depositHash));

        adapter.cancelDeposit(depositHash, twoOfThree(cancelHash));
        uint256 beforeBalance = mrv.balanceOf(alice);
        vm.prank(alice);
        adapter.refundDeposit(depositHash);
        assertEq(mrv.balanceOf(alice), beforeBalance + 100 ether);
        assertEq(adapter.escrowedMRV(), 0);

        // Cancelled deposits cannot be confirmed executed afterwards.
        bytes[] memory cancelledExecuted = twoOfThree(adapter.executedHashFor(depositHash, 0));
        vm.expectRevert(SepoliaMRVBridgeDepositAdapter.DepositNotEscrowed.selector);
        adapter.confirmDepositExecuted(depositHash, 0, cancelledExecuted);

        // An executed deposit becomes settled inventory, attributed by the LP portion the
        // Minerva release drew, and only then can be swept into the vault without minting shares.
        vm.prank(alice);
        bytes32 executedHash = adapter.bridgeToMinerva(minervaRecipient, 50 ether, block.timestamp + 1 hours);
        // net 49.85, fee 0.15; Minerva drew 30 from LP inventory.
        bytes[] memory wrongPortion = twoOfThree(adapter.executedHashFor(executedHash, 50 ether));
        vm.expectRevert(SepoliaMRVBridgeDepositAdapter.InvalidLpPortion.selector);
        adapter.confirmDepositExecuted(executedHash, 50 ether, wrongPortion);
        bytes[] memory mismatched = twoOfThree(adapter.executedHashFor(executedHash, 29 ether));
        vm.expectRevert(SepoliaMRVBridgeDepositAdapter.InvalidGuardianAttestation.selector);
        adapter.confirmDepositExecuted(executedHash, 30 ether, mismatched);
        adapter.confirmDepositExecuted(executedHash, 30 ether, twoOfThree(adapter.executedHashFor(executedHash, 30 ether)));
        assertEq(adapter.settledLpMRV(), 30 ether);
        assertEq(adapter.settledProtocolMRV(), 20 ether);
        assertEq(adapter.escrowedMRV(), 0);
        bytes[] memory executedCancel = twoOfThree(adapter.cancelHashFor(executedHash));
        vm.expectRevert(SepoliaMRVBridgeDepositAdapter.DepositNotEscrowed.selector);
        adapter.cancelDeposit(executedHash, executedCancel);

        uint256 sharesBefore = vault.totalShares();
        adapter.sweepSettledToVault();
        assertEq(adapter.settledLpMRV(), 0);
        assertEq(adapter.settledProtocolMRV(), 0);
        assertEq(vault.lpInventory(), 1_030 ether);
        assertEq(vault.protocolInventory(), 20 ether);
        assertEq(vault.totalShares(), sharesBefore);
        assertEq(mrv.balanceOf(address(vault)), 1_050 ether);
        (uint256 lp, uint256 protocol, uint256 queued,, uint256 balance) = vault.ledger();
        assertEq(balance, lp + protocol + queued);
    }

    function testReleaseDrawsProtocolBeforeLpAndQueuedWithdrawalsAreUntouchable() public {
        mrv.mint(address(this), 100 ether);
        mrv.approve(address(vault), 100 ether);
        vault.replenish(0, 100 ether);
        assertEq(vault.protocolInventory(), 100 ether);
        assertEq(vault.availableLiquidity(), 1_100 ether);

        // Alice queues a withdrawal of 400: burned now, reserved outside the inventories.
        vm.prank(alice);
        vault.requestWithdraw(400 ether);
        assertEq(vault.lpInventory(), 600 ether);
        assertEq(vault.pendingWithdrawalMRV(), 400 ether);
        assertEq(vault.availableLiquidity(), 700 ether);

        // 150 released: 100 from protocol, 50 from LP.
        BridgeMessageCodec.BridgeMessage memory message = inbound(150 ether, 9, block.timestamp + 1 hours);
        vm.prank(relayer);
        vault.releaseToBridgeRecipient(message, twoOfThree(BridgeMessageCodec.hash(message)));
        assertEq(vault.protocolInventory(), 0);
        assertEq(vault.lpInventory(), 550 ether);
        assertEq(vault.pendingWithdrawalMRV(), 400 ether);

        // The queued withdrawal is paid in full after the cooldown whatever happened meanwhile.
        BridgeMessageCodec.BridgeMessage memory drain = inbound(550 ether, 10, block.timestamp + 1 hours);
        vm.prank(relayer);
        vault.releaseToBridgeRecipient(drain, twoOfThree(BridgeMessageCodec.hash(drain)));
        assertEq(vault.availableLiquidity(), 0);
        vm.warp(block.timestamp + 7 days);
        uint256 before = mrv.balanceOf(alice);
        vm.prank(alice);
        vault.completeWithdraw(1);
        assertEq(mrv.balanceOf(alice), before + 400 ether);
        (uint256 lp, uint256 protocol, uint256 queued,, uint256 balance) = vault.ledger();
        assertEq(balance, lp + protocol + queued);
        assertEq(balance, 0);
    }

    function testPercentageCapsBoundReleases() public {
        vault.grantRole(vault.CAP_MANAGER_ROLE(), address(this));
        vault.setCaps(0, 0, 1_000, 3_000); // 10% per release, 30% per day, of available liquidity
        BridgeMessageCodec.BridgeMessage memory big = inbound(101 ether, 20, block.timestamp + 1 hours);
        vm.prank(relayer);
        vm.expectRevert(MRVBridgeLiquidityVault.MaxSingleReleaseExceeded.selector);
        vault.releaseToBridgeRecipient(big, twoOfThree(BridgeMessageCodec.hash(big)));
        // Each release is bounded by 10% of what is available at that moment: 1000, 950, 900, 850.
        for (uint256 i = 0; i < 4; i++) {
            BridgeMessageCodec.BridgeMessage memory ok = inbound(50 ether, 21 + i, block.timestamp + 1 hours);
            vm.prank(relayer);
            vault.releaseToBridgeRecipient(ok, twoOfThree(BridgeMessageCodec.hash(ok)));
        }
        // 200 released today; available is 800, 30% of which is 240 < 250.
        BridgeMessageCodec.BridgeMessage memory fifth = inbound(50 ether, 25, block.timestamp + 1 hours);
        vm.prank(relayer);
        vm.expectRevert(MRVBridgeLiquidityVault.DailyReleaseCapExceeded.selector);
        vault.releaseToBridgeRecipient(fifth, twoOfThree(BridgeMessageCodec.hash(fifth)));
    }
}
