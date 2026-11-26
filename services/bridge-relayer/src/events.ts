import {
  hashBridgeMessage,
  inboundDirection,
  outboundDirection,
  remoteChainById,
  NATIVE_MRV_ASSET_ID,
  ZERO_BYTES32,
  type BridgeConfig,
  type BridgeDirection,
  type BridgeMessage,
  type HexAddress,
  type RemoteChainConfig,
} from "@minerva-bridge/bridge-config";
import { getAddress, parseAbiItem, type Hex } from "viem";

export const minervaNativeLockedEvent = parseAbiItem(
  "event NativeMRVLocked(bytes32 indexed messageHash,uint256 indexed nonce,address indexed sender,address remoteRecipient,uint256 amount,uint256 fee,uint256 sourceChainId,uint256 destinationChainId,uint256 deadline)",
);

/** Deposit event of the generic MRVBridgeDepositAdapter (Robinhood Chain, new Sepolia deployments). */
export const remoteDepositEvent = parseAbiItem(
  "event MRVBridgeDeposit(bytes32 indexed messageHash,uint256 indexed nonce,address indexed sender,address minervaRecipient,uint256 amount,uint256 fee,uint256 sourceChainId,uint256 destinationChainId,uint256 deadline)",
);

/** Deposit event of the first Sepolia adapter; same layout, older name. */
export const sepoliaDepositEvent = parseAbiItem(
  "event SepoliaMRVBridgeDeposit(bytes32 indexed messageHash,uint256 indexed nonce,address indexed sender,address minervaRecipient,uint256 amount,uint256 fee,uint256 sourceChainId,uint256 destinationChainId,uint256 deadline)",
);

export function depositEventFor(remote: Pick<RemoteChainConfig, "depositEvent">) {
  return remote.depositEvent === "SepoliaMRVBridgeDeposit" ? sepoliaDepositEvent : remoteDepositEvent;
}

export interface BridgeEventArgs {
  messageHash: Hex;
  nonce: bigint;
  sender: HexAddress;
  recipient: HexAddress;
  amount: bigint;
  fee: bigint;
  sourceChainId: bigint;
  destinationChainId: bigint;
  deadline: bigint;
}

export interface ObservedBridgeEvent {
  direction: BridgeDirection;
  messageHash: Hex;
  message: BridgeMessage;
  sourceTxHash: Hex;
  sourceBlockHash: Hex;
  sourceBlockNumber: number;
  sourceLogIndex: number;
}

function normalizeAddress(value: string): HexAddress {
  return getAddress(value) as HexAddress;
}

function assertExpectedHash(messageHash: Hex, message: BridgeMessage): void {
  const computedHash = hashBridgeMessage(message);
  if (computedHash.toLowerCase() !== messageHash.toLowerCase()) {
    throw new Error(`bridge message hash mismatch: event=${messageHash} computed=${computedHash}`);
  }
}

function requireRemote(config: BridgeConfig, chainId: bigint, role: string): RemoteChainConfig {
  const remote = remoteChainById(config, chainId);
  if (!remote) throw new Error(`bridge event names ${role} chain ${chainId}, which is not a configured remote chain`);
  return remote;
}

/** Message for a Minerva lock; the destination asset is the MRV token of the event's destination chain. */
export function minervaLockMessage(args: BridgeEventArgs, config: BridgeConfig): BridgeMessage {
  const remote = requireRemote(config, args.destinationChainId, "destination");
  return {
    sourceChainId: args.sourceChainId,
    destinationChainId: args.destinationChainId,
    sourceAsset: NATIVE_MRV_ASSET_ID,
    destinationAsset: remote.mrvToken,
    sender: normalizeAddress(args.sender),
    recipient: normalizeAddress(args.recipient),
    amount: args.amount,
    fee: args.fee,
    nonce: args.nonce,
    deadline: args.deadline,
    sourceTxHash: ZERO_BYTES32,
  };
}

/** Message for a deposit on a remote chain; the source asset is that chain's MRV token. */
export function remoteDepositMessage(args: BridgeEventArgs, config: BridgeConfig): BridgeMessage {
  const remote = requireRemote(config, args.sourceChainId, "source");
  return {
    sourceChainId: args.sourceChainId,
    destinationChainId: args.destinationChainId,
    sourceAsset: remote.mrvToken,
    destinationAsset: NATIVE_MRV_ASSET_ID,
    sender: normalizeAddress(args.sender),
    recipient: normalizeAddress(args.recipient),
    amount: args.amount,
    fee: args.fee,
    nonce: args.nonce,
    deadline: args.deadline,
    sourceTxHash: ZERO_BYTES32,
  };
}

/** @deprecated Use remoteDepositMessage; kept for the single-chain callers. */
export const sepoliaDepositMessage = remoteDepositMessage;

interface LogPosition {
  transactionHash: Hex;
  blockHash: Hex;
  blockNumber: bigint;
  logIndex: number;
}

export function observedMinervaLockEvent(params: { args: BridgeEventArgs; config: BridgeConfig } & LogPosition): ObservedBridgeEvent {
  const message = minervaLockMessage(params.args, params.config);
  assertExpectedHash(params.args.messageHash, message);
  const remote = requireRemote(params.config, params.args.destinationChainId, "destination");
  return {
    direction: outboundDirection(remote),
    messageHash: params.args.messageHash,
    message,
    sourceTxHash: params.transactionHash,
    sourceBlockHash: params.blockHash,
    sourceBlockNumber: Number(params.blockNumber),
    sourceLogIndex: params.logIndex,
  };
}

export function observedRemoteDepositEvent(params: { args: BridgeEventArgs; config: BridgeConfig } & LogPosition): ObservedBridgeEvent {
  const message = remoteDepositMessage(params.args, params.config);
  assertExpectedHash(params.args.messageHash, message);
  const remote = requireRemote(params.config, params.args.sourceChainId, "source");
  return {
    direction: inboundDirection(remote),
    messageHash: params.args.messageHash,
    message,
    sourceTxHash: params.transactionHash,
    sourceBlockHash: params.blockHash,
    sourceBlockNumber: Number(params.blockNumber),
    sourceLogIndex: params.logIndex,
  };
}

/** @deprecated Use observedRemoteDepositEvent. */
export const observedSepoliaDepositEvent = observedRemoteDepositEvent;
