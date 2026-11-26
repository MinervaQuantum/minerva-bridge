// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./Test.sol";
import "../src/BridgeAttestations.sol";
import "../src/BridgeGuardianManager.sol";
import "../src/BridgeMessageCodec.sol";
import "../src/BridgeMessageRegistry.sol";
import "../src/MockMRV.sol";
import "../src/MRVBridgeLiquidityVault.sol";
import "../src/MinervaBridgeGuardianVerifier.sol";
import "../src/MinervaBridgeMessageRegistry.sol";
import "../src/MinervaNativeBridgeVault.sol";
import "../src/MRVBridgeDepositAdapter.sol";

struct FuzzSelector {
    address addr;
    bytes4[] selectors;
}

/// Random sequences of LP, bridge, and failure actions against the Ethereum vault.
contract EthereumLedgerHandler is Test {
    uint256 constant GUARDIAN = 0xA1;
    uint256 constant MINERVA_CHAIN_ID = 77137;
    uint256 constant SEPOLIA_CHAIN_ID = 11155111;

    MockMRV public mrv;
    MRVBridgeLiquidityVault public vault;
    BridgeMessageRegistry public registry;
    BridgeGuardianManager public guardians;

    address[] public actors;
    uint256[] public openRequests;
    bytes32[] public tracked;
    mapping(bytes32 => bool) public released;
    mapping(bytes32 => bool) public expired;
    uint256 public nonce;
    uint256 public totalPaidOut;
    uint256 public totalQueued;

    constructor() {
        mrv = new MockMRV();
        vault = new MRVBridgeLiquidityVault(address(this), mrv, 1 ether, 1 days, 0, 0);
        registry = new BridgeMessageRegistry(address(this));
        address[] memory set = new address[](1);
        set[0] = vm.addr(GUARDIAN);
        guardians = new BridgeGuardianManager(address(this), set, 1);
        vault.configureBridge(MINERVA_CHAIN_ID, SEPOLIA_CHAIN_ID, address(registry), address(guardians), 15 minutes);
        vault.grantRole(vault.RELAYER_ROLE(), address(this));
        registry.grantRole(registry.VAULT_ROLE(), address(vault));
        actors.push(address(0xA11CE));
        actors.push(address(0xB0B));
        actors.push(address(0xCA7));
    }

    function actorCount() external view returns (uint256) {
        return actors.length;
    }

    function trackedCount() external view returns (uint256) {
        return tracked.length;
    }

    function deposit(uint256 actorSeed, uint256 amount) external {
        address actor = actors[actorSeed % actors.length];
        amount = 1 ether + (amount % 1_000 ether);
        mrv.mint(actor, amount);
        vm.prank(actor);
        mrv.approve(address(vault), amount);
        vm.prank(actor);
        vault.deposit(amount);
    }

    function requestWithdraw(uint256 actorSeed, uint256 fraction) external {
        address actor = actors[actorSeed % actors.length];
        uint256 shares = vault.sharesOf(actor);
        if (shares == 0) return;
        uint256 part = 1 + (fraction % shares);
        vm.prank(actor);
        try vault.requestWithdraw(part) returns (uint256 id) {
            openRequests.push(id);
            (,, uint256 mrvAmount,,,,) = vault.withdrawalRequests(id);
            totalQueued += mrvAmount;
        } catch {}
    }

    function completeWithdraw(uint256 idx) external {
        if (openRequests.length == 0) return;
        uint256 id = openRequests[idx % openRequests.length];
        (address owner,, uint256 mrvAmount,, uint256 unlockTime, bool completed, bool cancelled) = vault.withdrawalRequests(id);
        if (completed || cancelled) return;
        if (block.timestamp < unlockTime) vm.warp(unlockTime);
        vm.prank(owner);
        vault.completeWithdraw(id);
        totalPaidOut += mrvAmount;
        totalQueued -= mrvAmount;
    }

    function cancelWithdraw(uint256 idx) external {
        if (openRequests.length == 0) return;
        uint256 id = openRequests[idx % openRequests.length];
        (address owner,, uint256 mrvAmount,,, bool completed, bool cancelled) = vault.withdrawalRequests(id);
        if (completed || cancelled) return;
        vm.prank(owner);
        vault.cancelWithdraw(id);
        totalQueued -= mrvAmount;
    }

    function replenish(uint256 lpAmount, uint256 protocolAmount) external {
        lpAmount = lpAmount % 500 ether;
        protocolAmount = protocolAmount % 500 ether;
        if (lpAmount + protocolAmount == 0) return;
        mrv.mint(address(this), lpAmount + protocolAmount);
        mrv.approve(address(vault), lpAmount + protocolAmount);
        vault.replenish(lpAmount, protocolAmount);
    }

    function message(uint256 amount, uint256 deadline) internal returns (BridgeMessageCodec.BridgeMessage memory) {
        nonce++;
        return BridgeMessageCodec.BridgeMessage({
            sourceChainId: MINERVA_CHAIN_ID,
            destinationChainId: SEPOLIA_CHAIN_ID,
            sourceAsset: BridgeMessageCodec.NATIVE_MRV_ASSET,
            destinationAsset: address(mrv),
            sender: address(0xA11CE),
            recipient: address(0xCAFE),
            amount: amount,
            fee: 0,
            nonce: nonce,
            deadline: deadline,
            sourceTxHash: bytes32(0)
        });
    }

    function release(uint256 amount, uint256 reserveFirst) external {
        amount = 1 + (amount % 1_500 ether);
        BridgeMessageCodec.BridgeMessage memory m = message(amount, block.timestamp + 1 hours);
        bytes32 hash = BridgeMessageCodec.hash(m);
        if (reserveFirst % 2 == 0) {
            try vault.reserveLiquidity(hash, amount) {} catch {}
        }
        bytes[] memory sigs = new bytes[](1);
        sigs[0] = guardianSign(GUARDIAN, hash);
        try vault.releaseToBridgeRecipient(m, sigs) {
            released[hash] = true;
            tracked.push(hash);
        } catch {
            if (vault.reservedByMessage(hash) != 0) vault.unreserveLiquidity(hash);
        }
    }

    function expire(uint256 amount) external {
        amount = 1 + (amount % 1_500 ether);
        BridgeMessageCodec.BridgeMessage memory m = message(amount, block.timestamp + 1);
        bytes32 hash = BridgeMessageCodec.hash(m);
        try vault.reserveLiquidity(hash, amount) {} catch {}
        vm.warp(block.timestamp + 1 + 15 minutes);
        try vault.markInboundExpired(m) {
            expired[hash] = true;
            tracked.push(hash);
            // An expired message can never be released afterwards.
            bytes[] memory sigs = new bytes[](1);
            sigs[0] = guardianSign(GUARDIAN, hash);
            try vault.releaseToBridgeRecipient(m, sigs) {
                released[hash] = true;
            } catch {}
        } catch {}
    }
}

/// Random lock, release, settle, expire, cancel and refund sequences against the Minerva vault.
contract MinervaLedgerHandler is Test {
    uint256 constant MINERVA_CHAIN_ID = 77137;
    uint256 constant SEPOLIA_CHAIN_ID = 11155111;
    address constant SEPOLIA_MRV = 0x5987384F96b17B00571696141192Bdc91CcDAA84;

    MinervaBridgeMessageRegistry public registry;
    MinervaBridgeGuardianVerifier public verifier;
    MinervaNativeBridgeVault public vault;

    address[] public actors;
    bytes32[] public locks;
    mapping(bytes32 => bool) public executed;
    mapping(bytes32 => bool) public refunded;
    uint256 public openGross; // gross of locks that are Locked or Cancelled
    uint256 public inboundNonce;

    constructor() {
        registry = new MinervaBridgeMessageRegistry(address(this));
        address[] memory set = new address[](1);
        set[0] = address(this);
        verifier = new MinervaBridgeGuardianVerifier(address(this), set, 1, MinervaBridgeGuardianVerifier.GuardianMode.DevnetSingle);
        uint256[] memory remoteChainIds = new uint256[](1);
        remoteChainIds[0] = SEPOLIA_CHAIN_ID;
        address[] memory remoteAssets = new address[](1);
        remoteAssets[0] = SEPOLIA_MRV;
        vault = new MinervaNativeBridgeVault(
            address(this), registry, verifier, MINERVA_CHAIN_ID, remoteChainIds, remoteAssets, 1 ether, 0, 0, 30, 15 minutes
        );
        registry.grantRole(registry.VAULT_ROLE(), address(vault));
        actors.push(address(0xA11CE));
        actors.push(address(0xB0B));
        actors.push(address(0xCA7));
        vm.deal(address(this), 1_000 ether);
        vault.fundNativeLiquidity{value: 1_000 ether}();
    }

    function lockCount() external view returns (uint256) {
        return locks.length;
    }

    function fund(uint256 amount) external {
        amount = 1 + (amount % 500 ether);
        vm.deal(address(this), amount);
        vault.fundNativeLiquidity{value: amount}();
    }

    function lock(uint256 actorSeed, uint256 amount) external {
        address actor = actors[actorSeed % actors.length];
        amount = 2 ether + (amount % 500 ether);
        vm.deal(actor, amount);
        vm.prank(actor);
        try vault.lockNativeMRV{value: amount}(address(0xCAFE), block.timestamp + 1 hours) returns (bytes32 hash) {
            locks.push(hash);
            openGross += amount;
        } catch {}
    }

    function confirm(uint256 idx, uint256 lpSeed) external {
        if (locks.length == 0) return;
        bytes32 hash = locks[idx % locks.length];
        (,, uint256 amount,, uint256 gross,,,, MinervaNativeBridgeVault.LockStatus status,) = vault.nativeLocks(hash);
        if (status != MinervaNativeBridgeVault.LockStatus.Locked) return;
        uint256 lpPortion = lpSeed % (amount + 1);
        bytes[] memory none = new bytes[](0);
        vault.confirmOutboundExecuted(hash, lpPortion, none);
        executed[hash] = true;
        openGross -= gross;
    }

    function cancelAndRefund(uint256 idx, uint256 refundNow) external {
        if (locks.length == 0) return;
        bytes32 hash = locks[idx % locks.length];
        (address sender,,,, uint256 gross,,,, MinervaNativeBridgeVault.LockStatus status,) = vault.nativeLocks(hash);
        bytes[] memory none = new bytes[](0);
        if (status == MinervaNativeBridgeVault.LockStatus.Locked) {
            vault.cancelOutbound(hash, none);
            status = MinervaNativeBridgeVault.LockStatus.Cancelled;
        }
        if (status == MinervaNativeBridgeVault.LockStatus.Cancelled && refundNow % 2 == 0) {
            vm.prank(sender);
            vault.refundLockedMRV(hash);
            refunded[hash] = true;
            openGross -= gross;
        }
    }

    function release(uint256 amount) external {
        amount = 1 + (amount % 2_000 ether);
        inboundNonce++;
        BridgeMessageCodec.BridgeMessage memory m = BridgeMessageCodec.BridgeMessage({
            sourceChainId: SEPOLIA_CHAIN_ID,
            destinationChainId: MINERVA_CHAIN_ID,
            sourceAsset: SEPOLIA_MRV,
            destinationAsset: BridgeMessageCodec.NATIVE_MRV_ASSET,
            sender: address(0xCAFE),
            recipient: address(0xBEEF),
            amount: amount,
            fee: 0,
            nonce: inboundNonce,
            deadline: block.timestamp + 1 hours,
            sourceTxHash: keccak256(abi.encodePacked("in", inboundNonce))
        });
        bytes[] memory none = new bytes[](0);
        try vault.releaseNativeMRV(m, none) {} catch {}
    }
}

/// Deposit escrow, attested settlement, cancellation, refund and sweeps against the adapter.
contract AdapterLedgerHandler is Test {
    uint256 constant GUARDIAN = 0xA1;
    uint256 constant MINERVA_CHAIN_ID = 77137;
    uint256 constant SEPOLIA_CHAIN_ID = 11155111;

    MockMRV public mrv;
    MRVBridgeLiquidityVault public vault;
    BridgeGuardianManager public guardians;
    MRVBridgeDepositAdapter public adapter;

    address[] public actors;
    bytes32[] public deposits;
    mapping(bytes32 => bool) public executed;
    mapping(bytes32 => bool) public cancelled;

    constructor() {
        mrv = new MockMRV();
        vault = new MRVBridgeLiquidityVault(address(this), mrv, 1 ether, 1 days, 0, 0);
        address[] memory set = new address[](1);
        set[0] = vm.addr(GUARDIAN);
        guardians = new BridgeGuardianManager(address(this), set, 1);
        adapter = new MRVBridgeDepositAdapter(
            address(this), mrv, SEPOLIA_CHAIN_ID, MINERVA_CHAIN_ID, address(vault), 1 ether, 0, 0, 30
        );
        adapter.setGuardianManager(address(guardians));
        actors.push(address(0xA11CE));
        actors.push(address(0xB0B));
    }

    function depositCount() external view returns (uint256) {
        return deposits.length;
    }

    function deposit(uint256 actorSeed, uint256 amount) external {
        address actor = actors[actorSeed % actors.length];
        amount = 2 ether + (amount % 300 ether);
        mrv.mint(actor, amount);
        vm.prank(actor);
        mrv.approve(address(adapter), amount);
        vm.prank(actor);
        bytes32 hash = adapter.bridgeToMinerva(address(0xBEEF), amount, block.timestamp + 1 hours);
        deposits.push(hash);
    }

    function confirm(uint256 idx, uint256 lpSeed) external {
        if (deposits.length == 0) return;
        bytes32 hash = deposits[idx % deposits.length];
        if (adapter.depositStatus(hash) != MRVBridgeDepositAdapter.DepositStatus.Escrowed) return;
        uint256 lpPortion = lpSeed % (adapter.depositAmount(hash) + 1);
        bytes[] memory sigs = new bytes[](1);
        sigs[0] = guardianSign(GUARDIAN, adapter.executedHashFor(hash, lpPortion));
        adapter.confirmDepositExecuted(hash, lpPortion, sigs);
        executed[hash] = true;
    }

    function cancelAndRefund(uint256 idx, uint256 refundNow) external {
        if (deposits.length == 0) return;
        bytes32 hash = deposits[idx % deposits.length];
        MRVBridgeDepositAdapter.DepositStatus status = adapter.depositStatus(hash);
        if (status == MRVBridgeDepositAdapter.DepositStatus.Escrowed) {
            bytes[] memory sigs = new bytes[](1);
            sigs[0] = guardianSign(GUARDIAN, adapter.cancelHashFor(hash));
            adapter.cancelDeposit(hash, sigs);
            cancelled[hash] = true;
            status = MRVBridgeDepositAdapter.DepositStatus.Cancelled;
        }
        if (status == MRVBridgeDepositAdapter.DepositStatus.Cancelled && refundNow % 2 == 0) {
            vm.prank(adapter.depositSender(hash));
            adapter.refundDeposit(hash);
        }
    }

    function sweep() external {
        try adapter.sweepSettledToVault() {} catch {}
    }
}

contract LedgerInvariantsTest is Test {
    EthereumLedgerHandler eth;
    MinervaLedgerHandler minerva;
    AdapterLedgerHandler adapterHandler;

    function setUp() public {
        eth = new EthereumLedgerHandler();
        minerva = new MinervaLedgerHandler();
        adapterHandler = new AdapterLedgerHandler();
    }

    function targetContracts() public view returns (address[] memory targets) {
        targets = new address[](3);
        targets[0] = address(eth);
        targets[1] = address(minerva);
        targets[2] = address(adapterHandler);
    }

    function targetSelectors() public view returns (FuzzSelector[] memory selectors) {
        selectors = new FuzzSelector[](3);
        bytes4[] memory ethSelectors = new bytes4[](7);
        ethSelectors[0] = EthereumLedgerHandler.deposit.selector;
        ethSelectors[1] = EthereumLedgerHandler.requestWithdraw.selector;
        ethSelectors[2] = EthereumLedgerHandler.completeWithdraw.selector;
        ethSelectors[3] = EthereumLedgerHandler.cancelWithdraw.selector;
        ethSelectors[4] = EthereumLedgerHandler.replenish.selector;
        ethSelectors[5] = EthereumLedgerHandler.release.selector;
        ethSelectors[6] = EthereumLedgerHandler.expire.selector;
        selectors[0] = FuzzSelector({addr: address(eth), selectors: ethSelectors});
        bytes4[] memory minervaSelectors = new bytes4[](5);
        minervaSelectors[0] = MinervaLedgerHandler.fund.selector;
        minervaSelectors[1] = MinervaLedgerHandler.lock.selector;
        minervaSelectors[2] = MinervaLedgerHandler.confirm.selector;
        minervaSelectors[3] = MinervaLedgerHandler.cancelAndRefund.selector;
        minervaSelectors[4] = MinervaLedgerHandler.release.selector;
        selectors[1] = FuzzSelector({addr: address(minerva), selectors: minervaSelectors});
        bytes4[] memory adapterSelectors = new bytes4[](4);
        adapterSelectors[0] = AdapterLedgerHandler.deposit.selector;
        adapterSelectors[1] = AdapterLedgerHandler.confirm.selector;
        adapterSelectors[2] = AdapterLedgerHandler.cancelAndRefund.selector;
        adapterSelectors[3] = AdapterLedgerHandler.sweep.selector;
        selectors[2] = FuzzSelector({addr: address(adapterHandler), selectors: adapterSelectors});
    }

    // I1: every unit of value in the Ethereum vault belongs to exactly one ledger.
    function invariant_ethereumBalanceIdentity() public view {
        (uint256 lp, uint256 protocol, uint256 queued, uint256 reserved, uint256 balance) = eth.vault().ledger();
        assertEq(balance, lp + protocol + queued);
        assertTrue(reserved <= lp + protocol);
        assertEq(queued, eth.totalQueued());
    }

    // Shares are conserved: the actors' shares sum to the total.
    function invariant_ethereumSharesConserved() public view {
        uint256 sum;
        for (uint256 i = 0; i < eth.actorCount(); i++) sum += eth.vault().sharesOf(eth.actors(i));
        assertEq(sum, eth.vault().totalShares());
    }

    // I3/I4: an inbound message is released or expired, never both.
    function invariant_ethereumReleasedXorExpired() public view {
        for (uint256 i = 0; i < eth.trackedCount(); i++) {
            bytes32 hash = eth.tracked(i);
            assertTrue(!(eth.released(hash) && eth.expired(hash)));
            assertTrue(!(eth.vault().releasedByMessage(hash) && eth.vault().expiredByMessage(hash)));
        }
    }

    // I1 on Minerva: balance == LP + protocol + escrow, and escrow equals open locks.
    function invariant_minervaBalanceIdentity() public view {
        (uint256 lp, uint256 protocol, uint256 escrow, uint256 balance) = minerva.vault().ledger();
        assertEq(balance, lp + protocol + escrow);
        assertEq(escrow, minerva.openGross());
    }

    // I4: no lock is both executed (settled) and refunded.
    function invariant_minervaNoDoublePayout() public view {
        for (uint256 i = 0; i < minerva.lockCount(); i++) {
            bytes32 hash = minerva.locks(i);
            assertTrue(!(minerva.executed(hash) && minerva.refunded(hash)));
        }
    }

    // Adapter: escrow plus settled equals the balance; no deposit is both executed and cancelled.
    function invariant_adapterLedger() public view {
        MRVBridgeDepositAdapter adapter = adapterHandler.adapter();
        assertEq(
            adapterHandler.mrv().balanceOf(address(adapter)),
            adapter.escrowedMRV() + adapter.settledLpMRV() + adapter.settledProtocolMRV()
        );
        for (uint256 i = 0; i < adapterHandler.depositCount(); i++) {
            bytes32 hash = adapterHandler.deposits(i);
            assertTrue(!(adapterHandler.executed(hash) && adapterHandler.cancelled(hash)));
        }
        (uint256 lp, uint256 protocol, uint256 queued,, uint256 balance) = adapterHandler.vault().ledger();
        assertEq(balance, lp + protocol + queued);
    }
}
