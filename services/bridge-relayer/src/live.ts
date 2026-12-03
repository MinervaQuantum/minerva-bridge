import {
  defaultRemoteChain,
  finalizedBlockFor,
  getBridgeConfigFromEnv,
  isMinervaOutbound,
  remoteChainById,
  type BridgeConfig,
  type HexAddress,
  type RemoteChainConfig,
} from "@minerva-bridge/bridge-config";
import { createPublicClient, http, parseAbi, type PublicClient } from "viem";
import {
  classifyLiquidity,
  fastLaneExposureWei,
  observeBridgeEvent,
  refreshFinality,
  scannerCursorKey,
  updateChainHead,
  updateScannerCursor,
  type RelayerStore,
} from "./index.js";
import {
  depositEventFor,
  observedMinervaLockEvent,
  observedRemoteDepositEvent,
  minervaNativeLockedEvent,
  type BridgeEventArgs,
} from "./events.js";
import {
  confirmSourceExecutions,
  executeReadyBridgeMessages,
  processExpiredMessages,
  reconcileDestinationExecutions,
  verifyMinervaGuardianScheme,
} from "./execution.js";
import { saveConfiguredRelayerStore } from "./persistence.js";

const liquidityVaultAbi = parseAbi([
  "function availableLiquidity() view returns (uint256)",
]);

const nativeVaultAbi = parseAbi([
  "function availableNativeLiquidity() view returns (uint256)",
]);

/** One public client per chain the relayer watches. `remotes` is keyed by chain id. */
export interface BridgeClients {
  minerva: PublicClient;
  remotes: Map<number, PublicClient>;
  /** @deprecated The default remote chain's client; prefer `remoteClient(clients, chainId)`. */
  sepolia: PublicClient;
}

export interface ScanSummary {
  chainId: number;
  address: HexAddress;
  eventName: string;
  fromBlock: number;
  toBlock: number;
  observed: number;
}

/** Head information the finality rules need: the latest block and, where the chain provides one, the finalized block. */
export interface ChainHead {
  latestBlock: number;
  finalizedTagBlock?: number;
}

export function createBridgeClients(config: BridgeConfig = getBridgeConfigFromEnv()): BridgeClients {
  const remotes = new Map<number, PublicClient>();
  for (const remote of config.remoteChains) {
    if (!remote.rpcUrl) throw new Error(`remote chain ${remote.key} has no RPC URL; set ${remote.key === "sepolia" ? "SEPOLIA_RPC_URL" : `BRIDGE_${remote.key.toUpperCase().replace(/-/g, "_")}_RPC_URL`}`);
    remotes.set(remote.chainId, createPublicClient({ transport: http(remote.rpcUrl) }));
  }
  const primary = remotes.get(defaultRemoteChain(config).chainId);
  if (!primary) throw new Error("no remote chains configured");
  return {
    minerva: createPublicClient({ transport: http(config.minervaRpcUrl) }),
    remotes,
    sepolia: primary,
  };
}

export function remoteClient(clients: BridgeClients, chainId: number | bigint): PublicClient {
  const client = clients.remotes.get(Number(chainId));
  if (!client) throw new Error(`no RPC client for remote chain ${chainId}`);
  return client;
}

/** Reads the head of a remote chain according to its finality rule. */
export async function readRemoteHead(client: PublicClient, remote: RemoteChainConfig): Promise<ChainHead> {
  const latestBlock = Number(await client.getBlockNumber());
  if (remote.finality.kind !== "finalized-tag") return { latestBlock };
  // Arbitrum Nitro reports the finalized tag once the batch is posted and its parent block is final.
  const finalized = await client.getBlock({ blockTag: "finalized" });
  return { latestBlock, finalizedTagBlock: Number(finalized.number) };
}

function toBridgeEventArgs(args: Record<string, unknown>, recipientKey: "remoteRecipient" | "minervaRecipient"): BridgeEventArgs {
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
  source: { kind: "minerva" } | { kind: "remote"; remote: RemoteChainConfig };
  fromBlock: number;
  toBlock: number;
  maxRange: number;
}): Promise<ScanSummary> {
  const eventName = params.source.kind === "minerva" ? "NativeMRVLocked" : params.source.remote.depositEvent;
  const summary: ScanSummary = {
    chainId: params.chainId,
    address: params.address,
    eventName,
    fromBlock: params.fromBlock,
    toBlock: params.toBlock,
    observed: 0,
  };
  if (params.toBlock < params.fromBlock) return summary;

  // Public RPCs cap eth_getLogs spans (Orbit chains produce several blocks per second), so
  // scan in chunks and advance the cursor after each one.
  for (let from = params.fromBlock; from <= params.toBlock; from += params.maxRange) {
    const to = Math.min(params.toBlock, from + params.maxRange - 1);
    const logs =
      params.source.kind === "minerva"
        ? await params.client.getLogs({ address: params.address, event: minervaNativeLockedEvent, fromBlock: BigInt(from), toBlock: BigInt(to) })
        : await params.client.getLogs({ address: params.address, event: depositEventFor(params.source.remote), fromBlock: BigInt(from), toBlock: BigInt(to) });

    for (const log of logs) {
      const position = requireLogPosition(log);
      const args = toBridgeEventArgs(log.args as Record<string, unknown>, params.source.kind === "minerva" ? "remoteRecipient" : "minervaRecipient");
      const event =
        params.source.kind === "minerva"
          ? observedMinervaLockEvent({ args, config: params.config, ...position })
          : observedRemoteDepositEvent({ args, config: params.config, ...position });
      observeBridgeEvent(params.store, event);
    }
    summary.observed += logs.length;
    updateScannerCursor(params.store, params.chainId, params.address, eventName, to);
  }
  return summary;
}

const MINERVA_MAX_LOG_RANGE = 2_000;

export async function scanBridgeEvents(
  store: RelayerStore,
  clients: BridgeClients = createBridgeClients(),
  config: BridgeConfig = getBridgeConfigFromEnv(),
): Promise<ScanSummary[]> {
  const minervaHead = Number(await clients.minerva.getBlockNumber());
  updateChainHead(store, config.minervaChainId, minervaHead, config.confirmationsMinerva);

  const minervaCursor = store.scannerCursors.get(
    scannerCursorKey(config.minervaChainId, config.minervaNativeBridgeVault, "NativeMRVLocked"),
  );
  const scans: Promise<ScanSummary>[] = [
    scanRange({
      store,
      client: clients.minerva,
      config,
      chainId: config.minervaChainId,
      address: config.minervaNativeBridgeVault,
      source: { kind: "minerva" },
      fromBlock: (minervaCursor?.lastScannedBlock ?? Math.max(0, minervaHead - MINERVA_MAX_LOG_RANGE)) + 1,
      toBlock: minervaHead,
      maxRange: MINERVA_MAX_LOG_RANGE,
    }),
  ];

  for (const remote of config.remoteChains) {
    if (!remote.deployed) continue;
    const client = remoteClient(clients, remote.chainId);
    const head = await readRemoteHead(client, remote);
    setChainHead(store, remote, head);
    const cursor = store.scannerCursors.get(scannerCursorKey(remote.chainId, remote.depositAdapter, remote.depositEvent));
    scans.push(
      scanRange({
        store,
        client,
        config,
        chainId: remote.chainId,
        address: remote.depositAdapter,
        source: { kind: "remote", remote },
        fromBlock: (cursor?.lastScannedBlock ?? Math.max(0, head.latestBlock - remote.maxLogRangeBlocks)) + 1,
        toBlock: head.latestBlock,
        maxRange: remote.maxLogRangeBlocks,
      }),
    );
  }
  return Promise.all(scans);
}

function setChainHead(store: RelayerStore, remote: RemoteChainConfig, head: ChainHead) {
  store.chainHeads.set(remote.chainId, {
    latestBlock: head.latestBlock,
    finalizedBlock: finalizedBlockFor(remote.finality, head.latestBlock, head.finalizedTagBlock),
  });
}

export async function refreshBridgeMessageReadiness(
  store: RelayerStore,
  clients: BridgeClients = createBridgeClients(),
  config: BridgeConfig = getBridgeConfigFromEnv(),
): Promise<void> {
  const minervaHead = Number(await clients.minerva.getBlockNumber());
  updateChainHead(store, config.minervaChainId, minervaHead, config.confirmationsMinerva);
  const minervaLiquidity = await clients.minerva.readContract({
    address: config.minervaNativeBridgeVault,
    abi: nativeVaultAbi,
    functionName: "availableNativeLiquidity",
  });

  const remoteLiquidity = new Map<number, bigint>();
  for (const remote of config.remoteChains) {
    if (!remote.deployed) continue;
    const client = remoteClient(clients, remote.chainId);
    setChainHead(store, remote, await readRemoteHead(client, remote));
    remoteLiquidity.set(
      remote.chainId,
      await client.readContract({ address: remote.liquidityVault, abi: liquidityVaultAbi, functionName: "availableLiquidity" }),
    );
  }

  // Fast-lane budget for this tick: the exposure cap minus fast releases still awaiting full
  // finality. Each admission below spends from it; `undefined` means no cap is configured.
  const exposureCap = BigInt(config.fastLane.maxExposureWei);
  let fastBudget: bigint | undefined = exposureCap > 0n ? exposureCap - fastLaneExposureWei(store) : undefined;
  if (fastBudget !== undefined && fastBudget < 0n) fastBudget = 0n;

  for (const record of store.messages.values()) {
    const sourceHead = store.chainHeads.get(record.sourceChainId);
    if (!sourceHead) continue;
    const wasFinalized = record.sourceFinalized;
    refreshFinality(record, sourceHead.latestBlock, config, sourceHead.finalizedBlock, fastBudget);
    if (!wasFinalized && record.sourceFinalized && record.lane === "fast" && fastBudget !== undefined) {
      fastBudget = fastBudget > BigInt(record.amount) ? fastBudget - BigInt(record.amount) : 0n;
    }
    if (record.sourceFinalized && (record.status === "Attested" || record.status === "PendingLiquidity")) {
      const destinationLiquidity = isMinervaOutbound(record.direction)
        ? remoteLiquidity.get(record.destinationChainId)
        : minervaLiquidity;
      if (destinationLiquidity === undefined) continue;
      classifyLiquidity(record, destinationLiquidity.toString(), config);
    }
  }
}

export function remoteOf(config: BridgeConfig, chainId: number | bigint): RemoteChainConfig {
  const remote = remoteChainById(config, chainId);
  if (!remote) throw new Error(`chain ${chainId} is not a configured remote chain`);
  return remote;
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
  let schemeChecked = false;

  const tick = async () => {
    if (running) return;
    running = true;
    try {
      if (!schemeChecked && process.env.RELAYER_MODE === "execute") {
        // A relayer configured for one guardian scheme must never sign for a verifier of the other:
        // the attestations would be ignored and every release would revert.
        const scheme = await verifyMinervaGuardianScheme(clients.minerva, config);
        if (!scheme.matches) {
          throw new Error(
            `MINERVA_GUARDIAN_SCHEME=${config.minervaGuardianScheme} but the verifier at ${config.minervaGuardianVerifier} reports ${scheme.onChain}`,
          );
        }
        schemeChecked = true;
        console.log(`[minerva-bridge-relayer] Minerva guardian scheme ${scheme.onChain}`);
      }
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
