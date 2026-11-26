import {
  getBridgeConfigFromEnv,
  type BridgeConfig,
  type HexAddress,
} from "@minerva-bridge/bridge-config";
import { createPublicClient, http, parseAbi, type PublicClient } from "viem";
import {
  classifyLiquidity,
  observeBridgeEvent,
  refreshFinality,
  scannerCursorKey,
  updateChainHead,
  updateScannerCursor,
  type RelayerStore,
} from "./index.js";
import {
  observedMinervaLockEvent,
  observedSepoliaDepositEvent,
  minervaNativeLockedEvent,
  sepoliaDepositEvent,
  type BridgeEventArgs,
} from "./events.js";
import {
  confirmSourceExecutions,
  executeReadyBridgeMessages,
  processExpiredMessages,
  reconcileDestinationExecutions,
} from "./execution.js";
import { saveConfiguredRelayerStore } from "./persistence.js";

const liquidityVaultAbi = parseAbi([
  "function availableLiquidity() view returns (uint256)",
]);

const nativeVaultAbi = parseAbi([
  "function availableNativeLiquidity() view returns (uint256)",
  "function releaseNativeMRV((uint256 sourceChainId,uint256 destinationChainId,address sourceAsset,address destinationAsset,address sender,address recipient,uint256 amount,uint256 fee,uint256 nonce,uint256 deadline,bytes32 sourceTxHash) message,bytes[] guardianAttestations) returns (bytes32)",
]);

export interface BridgeClients {
  sepolia: PublicClient;
  minerva: PublicClient;
}

export interface ScanSummary {
  chainId: number;
  address: HexAddress;
  eventName: string;
  fromBlock: number;
  toBlock: number;
  observed: number;
}

export function createBridgeClients(config: BridgeConfig = getBridgeConfigFromEnv()): BridgeClients {
  return {
    sepolia: createPublicClient({ transport: http(config.sepoliaRpcUrl) }),
    minerva: createPublicClient({ transport: http(config.minervaRpcUrl) }),
  };
}

function toBridgeEventArgs(args: Record<string, unknown>, recipientKey: "ethereumRecipient" | "minervaRecipient"): BridgeEventArgs {
  return {
    messageHash: args.messageHash as `0x${string}`,
    nonce: args.nonce as bigint,
    sender: args.sender as HexAddress,
    recipient: args[recipientKey] as HexAddress,
    amount: args.amount as bigint,
    fee: args.fee as bigint,
    sourceChainId: args.sourceChainId as bigint,
    destinationChainId: args.destinationChainId as bigint,
    deadline: args.deadline as bigint,
  };
}

function requireLogPosition(log: {
  transactionHash: `0x${string}` | null;
  blockHash: `0x${string}` | null;
  blockNumber: bigint | null;
  logIndex: number | null;
}) {
  if (!log.transactionHash || !log.blockHash || log.blockNumber === null || log.logIndex === null) {
    throw new Error("bridge log is missing transaction/block position");
  }
  return {
    transactionHash: log.transactionHash,
    blockHash: log.blockHash,
    blockNumber: log.blockNumber,
    logIndex: log.logIndex,
  };
}

async function scanRange(params: {
  store: RelayerStore;
  client: PublicClient;
  config: BridgeConfig;
  chainId: number;
  address: HexAddress;
  eventName: "NativeMRVLocked" | "SepoliaMRVBridgeDeposit";
  fromBlock: number;
  toBlock: number;
}): Promise<ScanSummary> {
  if (params.toBlock < params.fromBlock) {
    return {
      chainId: params.chainId,
      address: params.address,
      eventName: params.eventName,
      fromBlock: params.fromBlock,
      toBlock: params.toBlock,
      observed: 0,
    };
  }

  const isMinervaLock = params.eventName === "NativeMRVLocked";
  const logs = await params.client.getLogs({
    address: params.address,
    event: isMinervaLock ? minervaNativeLockedEvent : sepoliaDepositEvent,
    fromBlock: BigInt(params.fromBlock),
    toBlock: BigInt(params.toBlock),
  });

  for (const log of logs) {
    const position = requireLogPosition(log);
    const args = toBridgeEventArgs(
      log.args as Record<string, unknown>,
      isMinervaLock ? "ethereumRecipient" : "minervaRecipient",
    );
    const event = isMinervaLock
      ? observedMinervaLockEvent({ args, config: params.config, ...position })
      : observedSepoliaDepositEvent({ args, config: params.config, ...position });
    observeBridgeEvent(params.store, event);
  }

  updateScannerCursor(params.store, params.chainId, params.address, params.eventName, params.toBlock);
  return {
    chainId: params.chainId,
    address: params.address,
    eventName: params.eventName,
    fromBlock: params.fromBlock,
    toBlock: params.toBlock,
    observed: logs.length,
  };
}

export async function scanBridgeEvents(
  store: RelayerStore,
  clients: BridgeClients = createBridgeClients(),
  config: BridgeConfig = getBridgeConfigFromEnv(),
): Promise<ScanSummary[]> {
  const [minervaHeadRaw, sepoliaHeadRaw] = await Promise.all([
    clients.minerva.getBlockNumber(),
    clients.sepolia.getBlockNumber(),
  ]);
  const minervaHead = Number(minervaHeadRaw);
  const sepoliaHead = Number(sepoliaHeadRaw);
  updateChainHead(store, config.minervaChainId, minervaHead, config.confirmationsMinerva);
  updateChainHead(store, config.sepoliaChainId, sepoliaHead, config.confirmationsSepolia);

  const minervaCursor = store.scannerCursors.get(
    scannerCursorKey(config.minervaChainId, config.minervaNativeBridgeVault, "NativeMRVLocked"),
  );
  const sepoliaCursor = store.scannerCursors.get(
    scannerCursorKey(config.sepoliaChainId, config.sepoliaDepositAdapter, "SepoliaMRVBridgeDeposit"),
  );

  return Promise.all([
    scanRange({
      store,
      client: clients.minerva,
      config,
      chainId: config.minervaChainId,
      address: config.minervaNativeBridgeVault,
      eventName: "NativeMRVLocked",
      fromBlock: (minervaCursor?.lastScannedBlock ?? Math.max(0, minervaHead - 2_000)) + 1,
      toBlock: minervaHead,
    }),
    scanRange({
      store,
      client: clients.sepolia,
      config,
      chainId: config.sepoliaChainId,
      address: config.sepoliaDepositAdapter,
      eventName: "SepoliaMRVBridgeDeposit",
      fromBlock: (sepoliaCursor?.lastScannedBlock ?? Math.max(0, sepoliaHead - 2_000)) + 1,
      toBlock: sepoliaHead,
    }),
  ]);
}

export async function refreshBridgeMessageReadiness(
  store: RelayerStore,
  clients: BridgeClients = createBridgeClients(),
  config: BridgeConfig = getBridgeConfigFromEnv(),
): Promise<void> {
  const [minervaHeadRaw, sepoliaHeadRaw, sepoliaLiquidity, minervaLiquidity] = await Promise.all([
    clients.minerva.getBlockNumber(),
    clients.sepolia.getBlockNumber(),
    clients.sepolia.readContract({
      address: config.sepoliaLiquidityVault,
      abi: liquidityVaultAbi,
      functionName: "availableLiquidity",
    }),
    clients.minerva.readContract({
      address: config.minervaNativeBridgeVault,
      abi: nativeVaultAbi,
      functionName: "availableNativeLiquidity",
    }),
  ]);
  const minervaHead = Number(minervaHeadRaw);
  const sepoliaHead = Number(sepoliaHeadRaw);

  for (const record of store.messages.values()) {
    const sourceHead = record.direction === "minerva_to_sepolia" ? minervaHead : sepoliaHead;
    refreshFinality(record, sourceHead, config);
    if (record.sourceFinalized && (record.status === "Attested" || record.status === "PendingLiquidity")) {
      const destinationLiquidity = record.direction === "minerva_to_sepolia" ? sepoliaLiquidity : minervaLiquidity;
      classifyLiquidity(record, destinationLiquidity.toString(), config);
    }
  }
}

export function startRelayerPolling(params: {
  store: RelayerStore;
  stateFile: string;
  config?: BridgeConfig;
  clients?: BridgeClients;
  intervalMs?: number;
}) {
  const config = params.config ?? getBridgeConfigFromEnv();
  const clients = params.clients ?? createBridgeClients(config);
  const intervalMs = params.intervalMs ?? config.relayerPollIntervalMs;
  let running = false;

  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await scanBridgeEvents(params.store, clients, config);
      await refreshBridgeMessageReadiness(params.store, clients, config);
      await reconcileDestinationExecutions(params.store, clients, config);
      if (process.env.RELAYER_MODE === "execute") {
        await executeReadyBridgeMessages(params.store, clients, config);
        await reconcileDestinationExecutions(params.store, clients, config);
        await confirmSourceExecutions(params.store, clients, config);
        await processExpiredMessages(params.store, clients, config);
      }
      await saveConfiguredRelayerStore(params.stateFile, params.store);
    } finally {
      running = false;
    }
  };

  void tick().catch((error) => {
    console.error("[minerva-bridge-relayer] poll failed", error);
  });

  const timer = setInterval(() => {
    void tick().catch((error) => {
      console.error("[minerva-bridge-relayer] poll failed", error);
    });
  }, intervalMs);
  timer.unref();
  return timer;
}
