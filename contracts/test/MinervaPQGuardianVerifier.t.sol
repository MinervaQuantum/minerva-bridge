// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./Test.sol";
import "../src/BridgeMessageCodec.sol";
import "../src/BridgeAttestations.sol";
import "../src/MinervaBridgeGuardianVerifier.sol";
import "../src/MinervaPQGuardianVerifier.sol";
import "../src/MinervaBridgeMessageRegistry.sol";
import "../src/MinervaNativeBridgeVault.sol";

/// Stand-in for MRV_ML_DSA_65_VERIFY at 0x...4D00. A signature is "valid" when it has the real
/// ML-DSA-65 length and starts with keccak256(abi.encode(publicKey, message, context)), so the
/// test checks exactly the bytes the verifier hands to the precompile.
contract MockMLDSA65Precompile {
    fallback(bytes calldata input) external returns (bytes memory) {
        (bytes memory publicKey, bytes memory message, bytes memory context, bytes memory signature) =
            abi.decode(input, (bytes, bytes, bytes, bytes));
        if (signature.length != 3309) return abi.encode(false);
        bytes32 expected = keccak256(abi.encode(publicKey, message, context));
        bytes32 head;
        assembly {
            head := mload(add(signature, 32))
        }
        return abi.encode(head == expected);
    }
}

contract MinervaPQGuardianVerifierTest is Test {
    address constant PRECOMPILE = 0x0000000000000000000000000000000000004D00;
    uint256 constant MINERVA_CHAIN_ID = 77138;
    uint256 constant ROBINHOOD_TESTNET_CHAIN_ID = 46630;
    address constant ROBINHOOD_MRV = 0x00000000000000000000000000000000000000Ad;

    MinervaPQGuardianVerifier verifier;
    bytes[] keys;
    bytes32[] hashes;

    function setUp() public {
        vm.etch(PRECOMPILE, address(new MockMLDSA65Precompile()).code);
        for (uint256 i = 0; i < 3; i++) {
            keys.push(fakeKey(uint8(i + 1)));
            hashes.push(keccak256(keys[i]));
        }
        verifier = new MinervaPQGuardianVerifier(address(this), keys, 2);
    }

    function fakeKey(uint8 tag) internal pure returns (bytes memory key) {
        key = new bytes(1952);
        key[0] = bytes1(tag);
    }

    function pqSign(bytes memory publicKey, bytes32 messageHash) internal pure returns (bytes memory signature) {
        bytes32 head = keccak256(abi.encode(publicKey, abi.encodePacked(messageHash), bytes("MINERVA_BRIDGE_GUARDIAN_V1")));
        signature = new bytes(3309);
        assembly {
            mstore(add(signature, 32), head)
        }
    }

    function attestation(uint256 guardian, bytes32 messageHash) internal view returns (bytes memory) {
        return abi.encode(hashes[guardian], pqSign(keys[guardian], messageHash));
    }

    /// Guardian indexes sorted by key hash, the order the verifier requires.
    function sortedByHash() internal view returns (uint256[3] memory order) {
        order = [uint256(0), 1, 2];
        for (uint256 i = 0; i < 3; i++) {
            for (uint256 j = i + 1; j < 3; j++) {
                if (hashes[order[j]] < hashes[order[i]]) (order[i], order[j]) = (order[j], order[i]);
            }
        }
    }

    function testSchemeAndRegistry() public view {
        assertEq(verifier.guardianCount(), 3);
        assertEq(verifier.threshold(), 2);
        assertTrue(keccak256(bytes(verifier.attestationScheme())) == keccak256("ML-DSA-65"));
        assertTrue(verifier.isGuardianKey(hashes[0]));
        assertTrue(keccak256(verifier.guardianPublicKey(hashes[1])) == hashes[1]);
    }

    function testThresholdOfValidSignatures() public view {
        bytes32 h = keccak256("release");
        uint256[3] memory order = sortedByHash();
        bytes[] memory two = new bytes[](2);
        two[0] = attestation(order[0], h);
        two[1] = attestation(order[1], h);
        assertTrue(verifier.verifyAttestation(h, two, address(0)));

        bytes[] memory one = new bytes[](1);
        one[0] = attestation(order[0], h);
        assertTrue(!verifier.verifyAttestation(h, one, address(0)));

        // Same guardian twice is one vote.
        bytes[] memory dup = new bytes[](2);
        dup[0] = attestation(order[0], h);
        dup[1] = attestation(order[0], h);
        assertTrue(!verifier.verifyAttestation(h, dup, address(0)));

        // Descending order: the second entry is skipped.
        bytes[] memory desc = new bytes[](2);
        desc[0] = attestation(order[1], h);
        desc[1] = attestation(order[0], h);
        assertTrue(!verifier.verifyAttestation(h, desc, address(0)));
    }

    function testRejectsForeignKeyWrongHashAndMalformedBlobs() public view {
        bytes32 h = keccak256("release");
        uint256[3] memory order = sortedByHash();

        // Signature over another hash.
        bytes[] memory wrong = new bytes[](2);
        wrong[0] = attestation(order[0], h);
        wrong[1] = abi.encode(hashes[order[1]], pqSign(keys[order[1]], keccak256("other")));
        assertTrue(!verifier.verifyAttestation(h, wrong, address(0)));

        // Key that is not a guardian, even with a "valid" signature for it.
        bytes memory stranger = fakeKey(0x99);
        bytes[] memory foreign = new bytes[](2);
        foreign[0] = attestation(order[0], h);
        foreign[1] = abi.encode(keccak256(stranger), pqSign(stranger, h));
        assertTrue(!verifier.verifyAttestation(h, foreign, address(0)));

        // Short blob and wrong signature length are skipped, not reverted.
        bytes[] memory junk = new bytes[](3);
        junk[0] = hex"deadbeef";
        junk[1] = abi.encode(hashes[order[0]], new bytes(64));
        junk[2] = attestation(order[2], h);
        assertTrue(!verifier.verifyAttestation(h, junk, address(0)));
    }

    function testGuardianManagement() public {
        bytes memory fourth = fakeKey(0x44);
        verifier.addGuardian(fourth);
        assertEq(verifier.guardianCount(), 4);
        verifier.setThreshold(4);

        vm.expectRevert(MinervaPQGuardianVerifier.GuardianAlreadyExists.selector);
        verifier.addGuardian(fourth);
        vm.expectRevert(MinervaPQGuardianVerifier.InvalidPublicKeyLength.selector);
        verifier.addGuardian(new bytes(1951));
        vm.expectRevert(MinervaPQGuardianVerifier.InvalidThreshold.selector);
        verifier.setThreshold(5);

        // Removing drops the threshold to the remaining set and forgets the key.
        verifier.removeGuardian(keccak256(fourth));
        assertEq(verifier.guardianCount(), 3);
        assertEq(verifier.threshold(), 3);
        assertTrue(!verifier.isGuardianKey(keccak256(fourth)));
        assertEq(verifier.guardianPublicKey(keccak256(fourth)).length, 0);

        vm.expectRevert(MinervaPQGuardianVerifier.GuardianMissing.selector);
        verifier.removeGuardian(keccak256(fourth));

        // Only the manager role.
        vm.prank(address(0xBAD));
        vm.expectRevert();
        verifier.setThreshold(1);
    }

    function testVaultSwitchesToPQVerifierAndReleases() public {
        MinervaBridgeMessageRegistry registry = new MinervaBridgeMessageRegistry(address(this));
        address[] memory ecdsaGuardians = new address[](1);
        ecdsaGuardians[0] = address(0xBEEF);
        MinervaBridgeGuardianVerifier legacy = new MinervaBridgeGuardianVerifier(
            address(this), ecdsaGuardians, 1, MinervaBridgeGuardianVerifier.GuardianMode.DevnetSingle
        );
        uint256[] memory remoteChainIds = new uint256[](1);
        remoteChainIds[0] = ROBINHOOD_TESTNET_CHAIN_ID;
        address[] memory remoteAssets = new address[](1);
        remoteAssets[0] = ROBINHOOD_MRV;
        MinervaNativeBridgeVault vault = new MinervaNativeBridgeVault(
            address(this), registry, legacy, MINERVA_CHAIN_ID, remoteChainIds, remoteAssets,
            1 ether, 1_000 ether, 5_000 ether, 30, 15 minutes
        );
        registry.grantRole(registry.VAULT_ROLE(), address(vault));
        vm.deal(address(this), 1_000 ether);
        vault.fundNativeLiquidity{value: 500 ether}();

        // Non-owner cannot swap; zero address is refused.
        vm.prank(address(0xBAD));
        vm.expectRevert();
        vault.setGuardianVerifier(verifier);
        vm.expectRevert(BridgeAccessControl.ZeroAddress.selector);
        vault.setGuardianVerifier(IMinervaBridgeGuardianVerifier(address(0)));

        vault.setGuardianVerifier(verifier);
        assertTrue(address(vault.guardianVerifier()) == address(verifier));

        BridgeMessageCodec.BridgeMessage memory message = BridgeMessageCodec.BridgeMessage({
            sourceChainId: ROBINHOOD_TESTNET_CHAIN_ID,
            destinationChainId: MINERVA_CHAIN_ID,
            sourceAsset: ROBINHOOD_MRV,
            destinationAsset: BridgeMessageCodec.NATIVE_MRV_ASSET,
            sender: address(0xA11CE),
            recipient: address(0xABCD),
            amount: 10 ether,
            fee: 0.03 ether,
            nonce: 1,
            deadline: block.timestamp + 1 hours,
            sourceTxHash: keccak256("deposit")
        });
        bytes32 messageHash = BridgeMessageCodec.hash(message);
        uint256[3] memory order = sortedByHash();

        // The old executor-is-guardian rule no longer applies: an empty attestation list fails.
        bytes[] memory none = new bytes[](0);
        vm.prank(address(0xBEEF));
        vm.expectRevert(MinervaNativeBridgeVault.InvalidGuardianAttestation.selector);
        vault.releaseNativeMRV(message, none);

        bytes[] memory quorum = new bytes[](2);
        quorum[0] = attestation(order[0], messageHash);
        quorum[1] = attestation(order[1], messageHash);
        uint256 before = address(0xABCD).balance;
        vault.releaseNativeMRV(message, quorum);
        assertEq(address(0xABCD).balance - before, 10 ether);

        // Attestations over a cancel hash settle an outbound lock the same way.
        vm.deal(address(0xA11CE), 100 ether);
        vm.prank(address(0xA11CE));
        bytes32 lockHash = vault.lockNativeMRVTo{value: 20 ether}(ROBINHOOD_TESTNET_CHAIN_ID, address(0xCAFE), block.timestamp + 2 hours);
        bytes32 cancelHash = BridgeAttestations.cancelHash(lockHash, ROBINHOOD_TESTNET_CHAIN_ID);
        bytes[] memory cancel = new bytes[](2);
        cancel[0] = attestation(order[1], cancelHash);
        cancel[1] = attestation(order[2], cancelHash);
        vault.cancelOutbound(lockHash, cancel);
        vm.prank(address(0xA11CE));
        vault.refundLockedMRV(lockHash);
    }
}
