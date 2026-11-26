import {
  hashBridgeMessage,
  NATIVE_MRV_ASSET_ID,
  ZERO_BYTES32,
  type BridgeConfig,
  type BridgeDirection,
  type BridgeMessage,
  type HexAddress,
} from "@minerva-bridge/bridge-config";
import { getAddress, parseAbiItem, type Hex } from "viem";

export const minervaNativeLockedEvent = parseAbiItem(
  "event NativeMRVLocked(bytes32 indexed messageHash,uint256 indexed nonce,address indexed sender,address ethereumRecipient,uint256 amount,uint256 fee,uint256 sourceChainId,uint256 destinationChainId,uint256 deadline)",
);

export const sepoliaDepositEvent = parseAbiItem(
  "event SepoliaMRVBridgeDeposit(bytes32 indexed messageHash,uint256 indexed nonce,address indexed sender,address minervaRecipient,uint256 amount,uint256 fee,uint256 sourceChainId,uint256 destinationChainId,uint256 deadline)",
);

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

export function minervaLockMessage(args: BridgeEventArgs, config: BridgeConfig): BridgeMessage {
  return {
    sourceChainId: args.sourceChainId,
    destinationChainId: args.destinationChainId,
    sourceAsset: NATIVE_MRV_ASSET_ID,
    destinationAsset: config.sepoliaMrvToken,
    sender: normalizeAddress(args.sender),
    recipient: normalizeAddress(args.recipient),
    amount: args.amount,
    fee: args.fee,
    nonce: args.nonce,
    deadline: args.deadline,
    sourceTxHash: ZERO_BYTES32,
  };
}

export function sepoliaDepositMessage(args: BridgeEventArgs, config: BridgeConfig): BridgeMessage {
  return {
    sourceChainId: args.sourceChainId,
    destinationChainId: args.destinationChainId,
    sourceAsset: config.sepoliaMrvToken,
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

export function observedMinervaLockEvent(params: {
  args: BridgeEventArgs;
  config: BridgeConfig;
  transactionHash: Hex;
  blockHash: Hex;
  blockNumber: bigint;
  logIndex: number;
}): ObservedBridgeEvent {
  const message = minervaLockMessage(params.args, params.config);
  assertExpectedHash(params.args.messageHash, message);
  return {
    direction: "minerva_to_sepolia",
    messageHash: params.args.messageHash,
    message,
    sourceTxHash: params.transactionHash,
    sourceBlockHash: params.blockHash,
    sourceBlockNumber: Number(params.blockNumber),
    sourceLogIndex: params.logIndex,
  };
}

export function observedSepoliaDepositEvent(params: {
  args: BridgeEventArgs;
  config: BridgeConfig;
  transactionHash: Hex;
  blockHash: Hex;
  blockNumber: bigint;
  logIndex: number;
}): ObservedBridgeEvent {
  const message = sepoliaDepositMessage(params.args, params.config);
  assertExpectedHash(params.args.messageHash, message);
  return {
    direction: "sepolia_to_minerva",
    messageHash: params.args.messageHash,
    message,
    sourceTxHash: params.transactionHash,
    sourceBlockHash: params.blockHash,
    sourceBlockNumber: Number(params.blockNumber),
    sourceLogIndex: params.logIndex,
  };
}
