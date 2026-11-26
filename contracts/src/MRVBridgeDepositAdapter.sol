// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./BridgeAccessControl.sol";
import "./BridgeAttestations.sol";
import "./BridgeGuardianManager.sol";
import "./BridgeMessageCodec.sol";
import "./IERC20.sol";

interface IBridgeLiquidityVaultReplenish {
    function replenish(uint256 lpAmount, uint256 protocolAmount) external;
}

/// @title MRVBridgeDepositAdapter
/// @notice Remote-chain entry point for `ERC-20 MRV -> native MRV on Minerva`. One adapter is
/// deployed per remote chain (Sepolia, Robinhood Chain, Ethereum); `localChainId` is the chain
/// it runs on and is written into every message, so a deposit on one chain can never be
/// replayed as a message from another. User MRV stays in escrow here until guardians attest
/// the Minerva release (then it becomes bridge inventory and can be swept to the vault) or
/// attest that Minerva recorded the message as Expired (then the depositor can refund).
contract MRVBridgeDepositAdapter is BridgeAccessControl {
    using BridgeMessageCodec for BridgeMessageCodec.BridgeMessage;

    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");
    bytes32 public constant CAP_MANAGER_ROLE = keccak256("CAP_MANAGER_ROLE");
    bytes32 public constant RELAYER_ROLE = keccak256("RELAYER_ROLE");

    enum DepositStatus {
        Unknown,
        Escrowed, // user MRV held here until the Minerva release is confirmed or the deposit is cancelled
        Executed, // released on Minerva; the MRV is settled bridge inventory and may be swept to the vault
        Cancelled, // guardian evidence that Minerva recorded the message as Expired; refundable
        Refunded
    }
    uint16 public constant BPS_DENOMINATOR = 10_000;

    IERC20 public immutable mrv;
    /// @notice The chain this adapter is deployed on; the source chain of every deposit message.
    uint256 public immutable localChainId;
    uint256 public immutable minervaChainId;

    address public liquidityVault;
    uint256 public outboundNonce;
    uint256 public minBridgeAmount;
    uint256 public maxSingleTransfer;
    uint256 public dailyTransferCap;
    uint256 public bridgeFeeBps;
    bool public depositsPaused;
    uint256 public dailyDeposited;
    uint256 public dailyDepositDay;

    mapping(bytes32 => bool) public bridgeDeposits;
    mapping(bytes32 => address) public depositSender;
    mapping(bytes32 => uint256) public depositAmount;
    address public guardianManager;
    mapping(bytes32 => uint256) public depositGross;
    mapping(bytes32 => DepositStatus) public depositStatus;
    /// @notice MRV belonging to depositors whose transfer has neither executed nor been cancelled.
    uint256 public escrowedMRV;
    /// @notice MRV from executed deposits attributed to LP inventory (the matching Minerva
    /// release drew on LP-owned native inventory). Only settled MRV may be swept into the vault.
    uint256 public settledLpMRV;
    /// @notice MRV from executed deposits attributed to protocol inventory, including fees.
    uint256 public settledProtocolMRV;

    event MRVBridgeDeposit(
        bytes32 indexed messageHash,
        uint256 indexed nonce,
        address indexed sender,
        address minervaRecipient,
        uint256 amount,
        uint256 fee,
        uint256 sourceChainId,
        uint256 destinationChainId,
        uint256 deadline
    );
    event LiquidityVaultUpdated(address indexed liquidityVault);
    event AdapterMRVDepositedToVault(address indexed liquidityVault, uint256 amount);
    event AdapterPaused(bool paused);
    event AdapterLimitsUpdated(uint256 minBridgeAmount, uint256 maxSingleTransfer, uint256 dailyTransferCap);
    event AdapterFeeUpdated(uint256 bridgeFeeBps);
    event GuardianManagerUpdated(address indexed guardianManager);
    event DepositExecuted(bytes32 indexed messageHash, uint256 grossAmount, uint256 lpPortion, uint256 protocolPortion);
    event DepositCancelled(bytes32 indexed messageHash, address indexed executor);
    event DepositRefunded(bytes32 indexed messageHash, address indexed sender, uint256 grossAmount);

    error DepositsPaused();
    error InvalidAmount();
    error AmountTooSmall();
    error MaxSingleTransferExceeded();
    error DailyTransferCapExceeded();
    error InvalidRecipient();
    error InvalidDeadline();
    error InvalidChainId();
    error GuardianManagerNotSet();
    error InvalidGuardianAttestation();
    error DepositNotEscrowed();
    error DepositNotCancelled();
    error NotDepositSender();
    error InvalidLpPortion();
    error NothingToSweep();
    error TransferFailed();

    constructor(
        address initialOwner,
        IERC20 mrvToken,
        uint256 initialLocalChainId,
        uint256 initialMinervaChainId,
        address initialLiquidityVault,
        uint256 initialMinBridgeAmount,
        uint256 initialMaxSingleTransfer,
        uint256 initialDailyTransferCap,
        uint256 initialBridgeFeeBps
    ) BridgeAccessControl(initialOwner) {
        if (address(mrvToken) == address(0)) revert ZeroAddress();
        if (initialBridgeFeeBps > BPS_DENOMINATOR) revert InvalidAmount();
        if (initialLocalChainId == 0 || initialMinervaChainId == 0 || initialLocalChainId == initialMinervaChainId) {
            revert InvalidChainId();
        }
        mrv = mrvToken;
        localChainId = initialLocalChainId;
        minervaChainId = initialMinervaChainId;
        liquidityVault = initialLiquidityVault;
        minBridgeAmount = initialMinBridgeAmount;
        maxSingleTransfer = initialMaxSingleTransfer;
        dailyTransferCap = initialDailyTransferCap;
        bridgeFeeBps = initialBridgeFeeBps;
    }

    function bridgeToMinerva(address minervaRecipient, uint256 amount, uint256 deadline)
        external
        returns (bytes32 messageHash)
    {
        if (depositsPaused) revert DepositsPaused();
        if (minervaRecipient == address(0)) revert InvalidRecipient();
        if (deadline <= block.timestamp) revert InvalidDeadline();
        if (amount == 0) revert InvalidAmount();

        uint256 fee = (amount * bridgeFeeBps) / BPS_DENOMINATOR;
        uint256 netAmount = amount - fee;
        if (netAmount < minBridgeAmount) revert AmountTooSmall();
        _checkTransferCaps(netAmount);

        outboundNonce++;
        BridgeMessageCodec.BridgeMessage memory message = BridgeMessageCodec.BridgeMessage({
            sourceChainId: localChainId,
            destinationChainId: minervaChainId,
            sourceAsset: address(mrv),
            destinationAsset: BridgeMessageCodec.NATIVE_MRV_ASSET,
            sender: msg.sender,
            recipient: minervaRecipient,
            amount: netAmount,
            fee: fee,
            nonce: outboundNonce,
            deadline: deadline,
            sourceTxHash: bytes32(0)
        });
        messageHash = message.hash();

        bridgeDeposits[messageHash] = true;
        depositSender[messageHash] = msg.sender;
        depositAmount[messageHash] = netAmount;
        depositGross[messageHash] = amount;
        depositStatus[messageHash] = DepositStatus.Escrowed;
        escrowedMRV += amount;
        if (!mrv.transferFrom(msg.sender, address(this), amount)) revert TransferFailed();

        emit MRVBridgeDeposit(
            messageHash,
            outboundNonce,
            msg.sender,
            minervaRecipient,
            netAmount,
            fee,
            localChainId,
            minervaChainId,
            deadline
        );
    }

    /// @notice Settles an executed deposit with guardian evidence of the Minerva release.
    /// `lpPortion` is the part of the released native amount drawn from LP-owned
    /// inventory on Minerva; the same part of the escrow is attributed to LP inventory
    /// here, the rest (including the fee) to protocol inventory. Anyone may submit.
    function confirmDepositExecuted(bytes32 messageHash, uint256 lpPortion, bytes[] calldata guardianAttestations) external {
        if (depositStatus[messageHash] != DepositStatus.Escrowed) revert DepositNotEscrowed();
        if (lpPortion > depositAmount[messageHash]) revert InvalidLpPortion();
        if (guardianManager == address(0)) revert GuardianManagerNotSet();
        bytes32 attested = BridgeAttestations.executedHash(messageHash, minervaChainId, lpPortion);
        if (!BridgeGuardianManager(guardianManager).verifyAttestation(attested, guardianAttestations)) {
            revert InvalidGuardianAttestation();
        }
        depositStatus[messageHash] = DepositStatus.Executed;
        uint256 gross = depositGross[messageHash];
        uint256 protocolPortion = gross - lpPortion;
        escrowedMRV -= gross;
        settledLpMRV += lpPortion;
        settledProtocolMRV += protocolPortion;
        emit DepositExecuted(messageHash, gross, lpPortion, protocolPortion);
    }

    function executedHashFor(bytes32 messageHash, uint256 lpPortion) external view returns (bytes32) {
        return BridgeAttestations.executedHash(messageHash, minervaChainId, lpPortion);
    }

    /// @notice Cancels an escrowed deposit with guardian evidence that Minerva recorded
    /// the message as Expired. A timer alone never cancels a deposit.
    function cancelDeposit(bytes32 messageHash, bytes[] calldata guardianAttestations) external {
        if (depositStatus[messageHash] != DepositStatus.Escrowed) revert DepositNotEscrowed();
        if (guardianManager == address(0)) revert GuardianManagerNotSet();
        bytes32 attested = BridgeAttestations.cancelHash(messageHash, minervaChainId);
        if (!BridgeGuardianManager(guardianManager).verifyAttestation(attested, guardianAttestations)) {
            revert InvalidGuardianAttestation();
        }
        depositStatus[messageHash] = DepositStatus.Cancelled;
        emit DepositCancelled(messageHash, msg.sender);
    }

    function refundDeposit(bytes32 messageHash) external {
        if (depositStatus[messageHash] != DepositStatus.Cancelled) revert DepositNotCancelled();
        if (depositSender[messageHash] != msg.sender) revert NotDepositSender();
        depositStatus[messageHash] = DepositStatus.Refunded;
        uint256 gross = depositGross[messageHash];
        escrowedMRV -= gross;
        if (!mrv.transfer(msg.sender, gross)) revert TransferFailed();
        emit DepositRefunded(messageHash, msg.sender, gross);
    }

    function cancelHashFor(bytes32 messageHash) external view returns (bytes32) {
        return BridgeAttestations.cancelHash(messageHash, minervaChainId);
    }

    /// @notice Sweeps settled (executed) MRV into the liquidity vault as inventory, without
    /// minting shares, in the LP/protocol split recorded at settlement. Anyone may call
    /// it. Escrowed deposits can never be swept.
    function sweepSettledToVault() external returns (uint256 lpAmount, uint256 protocolAmount) {
        if (liquidityVault == address(0)) revert ZeroAddress();
        lpAmount = settledLpMRV;
        protocolAmount = settledProtocolMRV;
        if (lpAmount + protocolAmount == 0) revert NothingToSweep();
        settledLpMRV = 0;
        settledProtocolMRV = 0;
        if (!mrv.approve(liquidityVault, lpAmount + protocolAmount)) revert TransferFailed();
        IBridgeLiquidityVaultReplenish(liquidityVault).replenish(lpAmount, protocolAmount);
        emit AdapterMRVDepositedToVault(liquidityVault, lpAmount + protocolAmount);
    }

    function setGuardianManager(address newGuardianManager) external onlyOwner {
        if (newGuardianManager == address(0)) revert ZeroAddress();
        guardianManager = newGuardianManager;
        emit GuardianManagerUpdated(newGuardianManager);
    }

    function setLiquidityVault(address newLiquidityVault) external onlyOwner {
        liquidityVault = newLiquidityVault;
        emit LiquidityVaultUpdated(newLiquidityVault);
    }

    function pauseDeposits(bool paused) external onlyRole(PAUSER_ROLE) {
        depositsPaused = paused;
        emit AdapterPaused(paused);
    }

    function setAdapterLimits(uint256 newMinBridgeAmount, uint256 newMaxSingleTransfer, uint256 newDailyTransferCap)
        external
        onlyRole(CAP_MANAGER_ROLE)
    {
        minBridgeAmount = newMinBridgeAmount;
        maxSingleTransfer = newMaxSingleTransfer;
        dailyTransferCap = newDailyTransferCap;
        emit AdapterLimitsUpdated(newMinBridgeAmount, newMaxSingleTransfer, newDailyTransferCap);
    }

    function setBridgeFeeBps(uint256 newBridgeFeeBps) external onlyOwner {
        if (newBridgeFeeBps > BPS_DENOMINATOR) revert InvalidAmount();
        bridgeFeeBps = newBridgeFeeBps;
        emit AdapterFeeUpdated(newBridgeFeeBps);
    }

    function _checkTransferCaps(uint256 amount) internal {
        if (maxSingleTransfer != 0 && amount > maxSingleTransfer) revert MaxSingleTransferExceeded();
        uint256 currentDay = block.timestamp / 1 days;
        if (currentDay != dailyDepositDay) {
            dailyDepositDay = currentDay;
            dailyDeposited = 0;
        }
        if (dailyTransferCap != 0 && dailyDeposited + amount > dailyTransferCap) revert DailyTransferCapExceeded();
        dailyDeposited += amount;
    }
}
