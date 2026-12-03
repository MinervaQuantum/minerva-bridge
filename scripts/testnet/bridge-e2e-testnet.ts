/**
 * Bridge end-to-end check between Minerva and one remote chain.
 *
 *   pnpm bridge:e2e:testnet                       # dry run: config, code, liquidity, heads
 *   BRIDGE_E2E_EXECUTE=1 pnpm bridge:e2e:testnet  # drive one deposit each way through the relayer
 *
 * The remote chain is BRIDGE_E2E_REMOTE_CHAIN or the default remote chain of the env file
 * (BRIDGE_DEFAULT_REMOTE_CHAIN). Remote -> Minerva waits for the chain's real finality rule:
 * for Robinhood Chain that is the node's `finalized` tag plus the block floor, which takes about
 * twenty minutes and is never bypassed here. Block-count chains (Sepolia) accept
 * BRIDGE_E2E_REMOTE_CONFIRMATIONS, and the Minerva side BRIDGE_E2E_MINERVA_CONFIRMATIONS,
 * as test overrides.
 *
 * Other knobs: BRIDGE_E2E_AMOUNT_WEI (2 MRV), BRIDGE_E2E_DEADLINE_SECONDS (7200),
 * BRIDGE_E2E_FINALITY_TIMEOUT_SECONDS (5400), BRIDGE_E2E_POLL_SECONDS (30),
 * BRIDGE_E2E_MINT_TEST_MRV=1 (mint the amount on MockMRV when the relayer is short).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  defaultBridgeConfig,
  getBridgeConfigFromEnv,
  hashBridgeMessage,
  NATIVE_MRV_ASSET_ID,
  remoteChainEnvName,
  ZERO_BYTES32,
  type BridgeConfig,
  type RemoteChainConfig,
} from "../../packages/bridge-config/src/index.js";
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  formatUnits,
  getAddress,
  http,
  parseAbi,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

process.env.BRIDGE_RELAYER_DISABLE_SERVER ??= "1";

function loadEnvFile(filePath: string): void {
  if (!fs.existsSync(filePath)) return;
  for (const rawLine of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}

loadEnvFile(path.resolve(".env.testnet"));
loadEnvFile(path.resolve(".env.testnet.local"));
// Keys live outside the repo (scripts/lib/load-secrets.sh has the same rule for the shell scripts).
for (const file of (process.env.MINERVA_BRIDGE_SECRETS_FILES ?? process.env.MINERVA_BRIDGE_SECRETS_FILE ?? [path.join(os.homedir(), ".minerva", "bridge-deployer.env"), path.join(os.homedir(), ".minerva", "bridge-testnet-keys.env")].join(":")).split(":")) {
  if (file) loadEnvFile(file.replace(/^~(?=$|\/)/, os.homedir()));
}

const erc20Abi = parseAbi([
  "function balanceOf(address owner) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
  "function approve(address spender,uint256 amount) returns (bool)",
  "function mint(address to,uint256 amount)",
]);
const liquidityVaultAbi = parseAbi([
  "function availableLiquidity() view returns (uint256)",
  "function totalVaultMRV() view returns (uint256)",
]);
const adapterAbi = parseAbi(["function bridgeToMinerva(address minervaRecipient,uint256 amount,uint256 deadline) returns (bytes32)"]);
const nativeVaultAbi = parseAbi([
  "function availableNativeLiquidity() view returns (uint256)",
  "function lockNativeMRVTo(uint256 destinationChainId,address remoteRecipient,uint256 deadline) payable returns (bytes32)",
  "function isRemoteChain(uint256 chainId) view returns (bool)",
  "function remoteAssets(uint256 chainId) view returns (address)",
  "function defaultRemoteChainId() view returns (uint256)",
]);

type PublicClient = ReturnType<typeof createPublicClient>;

const TERMINAL_FAILURES = new Set(["PendingLiquidity", "Failed", "Expired", "Cancelled", "Refundable", "Refunded"]);

function optionalEnv(...names: string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name];
    if (value && value.trim()) return value.trim();
  }
  return undefined;
}

function envNumber(name: string, fallback: number): number {
  const value = optionalEnv(name);
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`${name} must be a non-negative number`);
  return parsed;
}

function requireHex(value: string | undefined, label: string): Hex {
  if (!value || !/^0x[0-9a-fA-F]*$/.test(value) || value.length % 2 !== 0) {
    throw new Error(`${label} must be even-length 0x hex`);
  }
  return value as Hex;
}

function describeRule(remote: RemoteChainConfig): string {
  return remote.finality.kind === "finalized-tag"
    ? `node finalized tag, at least ${remote.finality.minConfirmations} blocks behind the head`
    : `${remote.finality.confirmations} confirmations`;
}

function selectRemote(config: BridgeConfig): RemoteChainConfig {
  const key = optionalEnv("BRIDGE_E2E_REMOTE_CHAIN") ?? config.defaultRemoteChainKey;
  const remote = config.remoteChains.find((chain) => chain.key === key);
  if (!remote) {
    throw new Error(`BRIDGE_E2E_REMOTE_CHAIN=${key} is not in BRIDGE_REMOTE_CHAINS (${config.remoteChains.map((chain) => chain.key).join(", ")})`);
  }
  return remote;
}

/** Same resolution order as the relayer: per-chain key, shared remote key, legacy Sepolia key, deployer key. */
function remoteRelayerAccount(remote: RemoteChainConfig) {
  const key = optionalEnv(
    remoteChainEnvName(remote.key, "RELAYER_PRIVATE_KEY"),
    "BRIDGE_REMOTE_RELAYER_PRIVATE_KEY",
    ...(remote.key === "sepolia" ? ["SEPOLIA_RELAYER_PRIVATE_KEY"] : []),
    "ETHEREUM_DEPLOYER_PRIVATE_KEY",
  );
  return privateKeyToAccount(requireHex(key, `${remote.name} relayer private key`));
}

/** Test overrides apply to block-count rules only; a finalized-tag chain is always waited for. */
function applyFinalityOverrides(config: BridgeConfig, remote: RemoteChainConfig): { config: BridgeConfig; remote: RemoteChainConfig } {
  const remoteOverride = optionalEnv("BRIDGE_E2E_REMOTE_CONFIRMATIONS", "BRIDGE_E2E_SEPOLIA_CONFIRMATIONS");
  let patchedRemote = remote;
  if (remoteOverride !== undefined && remote.finality.kind === "confirmations") {
    patchedRemote = { ...remote, finality: { kind: "confirmations", confirmations: Number(remoteOverride) } };
  }
  const remoteChains = config.remoteChains.map((chain) => (chain.key === remote.key ? patchedRemote : chain));
  const patched: BridgeConfig = {
    ...config,
    remoteChains,
    confirmationsMinerva: envNumber("BRIDGE_E2E_MINERVA_CONFIRMATIONS", 0),
    confirmationsSepolia:
      patchedRemote.key === config.defaultRemoteChainKey && patchedRemote.finality.kind === "confirmations"
        ? patchedRemote.finality.confirmations
        : config.confirmationsSepolia,
  };
  return { config: patched, remote: patchedRemote };
}

async function requireCode(client: PublicClient, address: Address, label: string) {
  const bytecode = await client.getBytecode({ address });
  if (!bytecode || bytecode === "0x") throw new Error(`${label} has empty code at ${address}`);
  return bytecode.length;
}

function findLog<T extends { transactionHash?: Hex | null; blockHash?: Hex | null; blockNumber?: bigint | null; logIndex?: number | null }>(
  logs: T[],
  txHash: Hex,
  label: string,
): T & { transactionHash: Hex; blockHash: Hex; blockNumber: bigint; logIndex: number } {
  const log = logs.find((entry) => entry.transactionHash?.toLowerCase() === txHash.toLowerCase());
  if (!log?.transactionHash || !log.blockHash || log.blockNumber === null || log.blockNumber === undefined || log.logIndex === null || log.logIndex === undefined) {
    throw new Error(`${label} event was not found`);
  }
  return log as T & { transactionHash: Hex; blockHash: Hex; blockNumber: bigint; logIndex: number };
}

async function runExecutableBridgeE2E(params: {
  config: BridgeConfig;
  remote: RemoteChainConfig;
  remoteClient: PublicClient;
  minerva: PublicClient;
  decimals: number;
}) {
  const [
    { createRelayerStore, observeBridgeEvent },
    { createBridgeClients, readRemoteHead, refreshBridgeMessageReadiness },
    { executeReadyBridgeMessages, loadMinervaPQRelayerKey },
    { observedMinervaLockEvent, observedRemoteDepositEvent, minervaNativeLockedEvent, depositEventFor },
  ] = await Promise.all([
    import("../../services/bridge-relayer/src/index.js"),
    import("../../services/bridge-relayer/src/live.js"),
    import("../../services/bridge-relayer/src/execution.js"),
    import("../../services/bridge-relayer/src/events.js"),
  ]);

  const { config, remote } = applyFinalityOverrides(params.config, params.remote);
  const { remoteClient, minerva } = params;
  const pqKey = loadMinervaPQRelayerKey();
  const amount = BigInt(process.env.BRIDGE_E2E_AMOUNT_WEI ?? "2000000000000000000");
  const deadline = BigInt(Math.floor(Date.now() / 1000) + envNumber("BRIDGE_E2E_DEADLINE_SECONDS", 7200));
  const relayer = remoteRelayerAccount(remote);
  const remoteWallet = createWalletClient({ account: relayer, transport: http(remote.rpcUrl) });
  const store = createRelayerStore();
  const clients = createBridgeClients(config);
  const log = (message: string) => console.error(`[minerva-bridge-e2e] ${message}`);

  const waitUntilReady = async (messageHash: Hex, label: string) => {
    const timeoutSeconds = envNumber("BRIDGE_E2E_FINALITY_TIMEOUT_SECONDS", 5400);
    const pollSeconds = envNumber("BRIDGE_E2E_POLL_SECONDS", 30);
    const started = Date.now();
    let lastLog = 0;
    for (;;) {
      await refreshBridgeMessageReadiness(store, clients, config);
      const record = store.messages.get(messageHash);
      if (!record) throw new Error(`${label}: message ${messageHash} is no longer tracked`);
      const head = store.chainHeads.get(record.sourceChainId);
      const elapsed = Math.round((Date.now() - started) / 1000);
      if (record.status === "ReadyToSubmit") {
        return { waitedSeconds: elapsed, sourceLatestBlock: head?.latestBlock, sourceFinalizedBlock: head?.finalizedBlock };
      }
      if (TERMINAL_FAILURES.has(record.status)) {
        throw new Error(`${label}: ${record.status}${record.error ? ` (${record.error})` : ""}`);
      }
      if (elapsed >= timeoutSeconds) {
        throw new Error(
          `${label}: still ${record.status} after ${elapsed} s (source block ${record.sourceBlockNumber}, latest ${head?.latestBlock}, finalized ${head?.finalizedBlock})`,
        );
      }
      if (Date.now() - lastLog >= 60_000) {
        log(`${label}: ${record.status}; source block ${record.sourceBlockNumber}, latest ${head?.latestBlock}, finalized ${head?.finalizedBlock}, ${elapsed} s elapsed`);
        lastLog = Date.now();
      }
      await new Promise((resolve) => setTimeout(resolve, pollSeconds * 1000));
    }
  };

  // Remote -> Minerva: ERC-20 MRV deposit on the remote chain, native MRV release on Minerva.
  const held = await remoteClient.readContract({ address: remote.mrvToken, abi: erc20Abi, functionName: "balanceOf", args: [relayer.address] });
  if (held < amount) {
    if (process.env.BRIDGE_E2E_MINT_TEST_MRV !== "1") {
      throw new Error(`relayer ${relayer.address} holds ${formatUnits(held, params.decimals)} MRV on ${remote.name}, needs ${formatUnits(amount, params.decimals)} (BRIDGE_E2E_MINT_TEST_MRV=1 mints on MockMRV)`);
    }
    log(`minting ${formatUnits(amount, params.decimals)} test MRV to the relayer on ${remote.name}`);
    const mintHash = await remoteWallet.writeContract({ address: remote.mrvToken, abi: erc20Abi, functionName: "mint", args: [relayer.address, amount] });
    const mintReceipt = await remoteClient.waitForTransactionReceipt({ hash: mintHash });
    if (mintReceipt.status !== "success") throw new Error(`${remote.name} mint reverted: ${mintHash}`);
  }

  const approveHash = await remoteWallet.writeContract({ address: remote.mrvToken, abi: erc20Abi, functionName: "approve", args: [remote.depositAdapter, amount] });
  const approveReceipt = await remoteClient.waitForTransactionReceipt({ hash: approveHash });
  if (approveReceipt.status !== "success") throw new Error(`${remote.name} approve reverted: ${approveHash}`);

  const depositHash = await remoteWallet.writeContract({
    address: remote.depositAdapter,
    abi: adapterAbi,
    functionName: "bridgeToMinerva",
    args: [pqKey.address, amount, deadline],
  });
  const depositReceipt = await remoteClient.waitForTransactionReceipt({ hash: depositHash });
  if (depositReceipt.status !== "success") throw new Error(`${remote.name} bridge deposit reverted: ${depositHash}`);
  const depositLogs = await remoteClient.getLogs({
    address: remote.depositAdapter,
    event: depositEventFor(remote),
    fromBlock: depositReceipt.blockNumber,
    toBlock: depositReceipt.blockNumber,
  });
  const depositLog = findLog(depositLogs, depositHash, `${remote.name} bridge deposit`);
  const headAtDeposit = await readRemoteHead(remoteClient, remote);
  log(`${remote.name} deposit ${depositHash} in block ${depositLog.blockNumber} (head ${headAtDeposit.latestBlock}, finalized tag ${headAtDeposit.finalizedTagBlock ?? "n/a"})`);
  const depositObserved = observedRemoteDepositEvent({
    args: {
      messageHash: depositLog.args.messageHash as Hex,
      nonce: depositLog.args.nonce as bigint,
      sender: depositLog.args.sender as Address,
      recipient: depositLog.args.minervaRecipient as Address,
      amount: depositLog.args.amount as bigint,
      fee: depositLog.args.fee as bigint,
      sourceChainId: depositLog.args.sourceChainId as bigint,
      destinationChainId: depositLog.args.destinationChainId as bigint,
      deadline: depositLog.args.deadline as bigint,
    },
    config,
    transactionHash: depositLog.transactionHash,
    blockHash: depositLog.blockHash,
    blockNumber: depositLog.blockNumber,
    logIndex: depositLog.logIndex,
  });
  observeBridgeEvent(store, depositObserved);
  log(`waiting for ${remote.name} finality: ${describeRule(remote)}`);
  const inboundWait = await waitUntilReady(depositObserved.messageHash, `${remote.name} -> Minerva`);
  const executedInbound = await executeReadyBridgeMessages(store, clients, config);
  const inboundRecord = executedInbound.find((record) => record.messageHash === depositObserved.messageHash);
  if (!inboundRecord) {
    const failed = store.messages.get(depositObserved.messageHash);
    throw new Error(`${remote.name} -> Minerva message did not execute: ${failed?.status ?? "untracked"}${failed?.error ? ` (${failed.error})` : ""}`);
  }
  log(`released on Minerva in ${inboundRecord.destinationTxHash}`);

  // Minerva -> remote: native MRV lock on Minerva (PQ transaction), ERC-20 release on the remote chain.
  const { signMinervaPQTxV1, sendRawMinervaPQTxV1 } = await import("../../packages/minerva-pq-tx/src/index.js");
  const lockData = encodeFunctionData({
    abi: nativeVaultAbi,
    functionName: "lockNativeMRVTo",
    args: [BigInt(remote.chainId), relayer.address, deadline],
  });
  const lockNonce = await minerva.getTransactionCount({ address: pqKey.address });
  const lockSigned = signMinervaPQTxV1({
    chainId: config.minervaChainId,
    nonce: lockNonce,
    gasTipCap: 1_000_000_000n,
    gasFeeCap: 2_000_000_000n,
    gas: 1_500_000n,
    factorySalt: pqKey.salt,
    to: config.minervaNativeBridgeVault,
    value: amount,
    data: lockData,
    pqPublicKey: pqKey.publicKey,
    pqPrivateKey: pqKey.privateKey,
  });
  const lockHash = await sendRawMinervaPQTxV1(lockSigned.rawTransaction, { rpcUrl: config.minervaRpcUrl });
  const lockReceipt = await minerva.waitForTransactionReceipt({ hash: lockHash });
  if (lockReceipt.status !== "success") throw new Error(`Minerva native lock reverted: ${lockHash}`);
  const lockLogs = await minerva.getLogs({
    address: config.minervaNativeBridgeVault,
    event: minervaNativeLockedEvent,
    fromBlock: lockReceipt.blockNumber,
    toBlock: lockReceipt.blockNumber,
  });
  const lockLog = findLog(lockLogs, lockHash, "Minerva native lock");
  const lockObserved = observedMinervaLockEvent({
    args: {
      messageHash: lockLog.args.messageHash as Hex,
      nonce: lockLog.args.nonce as bigint,
      sender: lockLog.args.sender as Address,
      recipient: lockLog.args.remoteRecipient as Address,
      amount: lockLog.args.amount as bigint,
      fee: lockLog.args.fee as bigint,
      sourceChainId: lockLog.args.sourceChainId as bigint,
      destinationChainId: lockLog.args.destinationChainId as bigint,
      deadline: lockLog.args.deadline as bigint,
    },
    config,
    transactionHash: lockLog.transactionHash,
    blockHash: lockLog.blockHash,
    blockNumber: lockLog.blockNumber,
    logIndex: lockLog.logIndex,
  });
  observeBridgeEvent(store, lockObserved);
  log(`Minerva lock ${lockHash} bound to chain ${lockObserved.message.destinationChainId}`);
  const outboundWait = await waitUntilReady(lockObserved.messageHash, `Minerva -> ${remote.name}`);
  const executedOutbound = await executeReadyBridgeMessages(store, clients, config);
  const outboundRecord = executedOutbound.find((record) => record.messageHash === lockObserved.messageHash);
  if (!outboundRecord) {
    const failed = store.messages.get(lockObserved.messageHash);
    throw new Error(`Minerva -> ${remote.name} message did not execute: ${failed?.status ?? "untracked"}${failed?.error ? ` (${failed.error})` : ""}`);
  }
  log(`released on ${remote.name} in ${outboundRecord.destinationTxHash}`);

  return {
    amount: amount.toString(),
    amountFormatted: formatUnits(amount, params.decimals),
    finalityUsed: {
      remote: describeRule(remote),
      remoteOverridden: remote.finality !== params.remote.finality,
      minervaConfirmations: config.confirmationsMinerva,
    },
    remoteToMinerva: {
      direction: depositObserved.direction,
      sourceTxHash: depositHash,
      sourceBlock: depositLog.blockNumber.toString(),
      finalizedTagAtDeposit: headAtDeposit.finalizedTagBlock,
      ...inboundWait,
      messageHash: depositObserved.messageHash,
      destinationTxHash: inboundRecord.destinationTxHash,
      status: inboundRecord.status,
    },
    minervaToRemote: {
      direction: lockObserved.direction,
      sourceTxHash: lockHash,
      sourceBlock: lockLog.blockNumber.toString(),
      ...outboundWait,
      messageHash: lockObserved.messageHash,
      destinationTxHash: outboundRecord.destinationTxHash,
      status: outboundRecord.status,
    },
  };
}

async function main() {
  const config = getBridgeConfigFromEnv();
  const remote = selectRemote(config);
  const remoteClient = createPublicClient({ transport: http(remote.rpcUrl) });
  const minerva = createPublicClient({ transport: http(config.minervaRpcUrl) });
  const { readRemoteHead } = await import("../../services/bridge-relayer/src/live.js");

  const [remoteChainId, minervaChainId, remoteHead, minervaHead] = await Promise.all([
    remoteClient.getChainId(),
    minerva.getChainId(),
    readRemoteHead(remoteClient, remote),
    minerva.getBlockNumber(),
  ]);
  if (remoteChainId !== remote.chainId) {
    throw new Error(`${remote.name} chain ID mismatch: expected ${remote.chainId}, got ${remoteChainId}`);
  }
  if (minervaChainId !== config.minervaChainId) {
    throw new Error(`Minerva chain ID mismatch: expected ${config.minervaChainId}, got ${minervaChainId}`);
  }
  if (!remote.deployed) {
    throw new Error(
      `${remote.name} has no bridge deployment in the env file; run BRIDGE_REMOTE_CHAIN=${remote.key} pnpm deploy:remote and deploy:remote-adapter`,
    );
  }

  await Promise.all([
    requireCode(remoteClient, remote.mrvToken, `${remote.name} MRV`),
    requireCode(remoteClient, remote.liquidityVault, `${remote.name} liquidity vault`),
    requireCode(remoteClient, remote.messageRegistry, `${remote.name} message registry`),
    requireCode(remoteClient, remote.depositAdapter, `${remote.name} deposit adapter`),
    requireCode(minerva, config.minervaMessageRegistry, "Minerva bridge registry"),
    requireCode(minerva, config.minervaGuardianVerifier, "Minerva guardian verifier"),
    requireCode(minerva, config.minervaNativeBridgeVault, "Minerva native vault"),
  ]);

  const [symbol, decimals, remoteVaultBalance, remoteAvailableLiquidity, minervaAvailableLiquidity, registered, registeredAsset, defaultRemoteChainId] =
    await Promise.all([
      remoteClient.readContract({ address: remote.mrvToken, abi: erc20Abi, functionName: "symbol" }),
      remoteClient.readContract({ address: remote.mrvToken, abi: erc20Abi, functionName: "decimals" }),
      remoteClient.readContract({ address: remote.mrvToken, abi: erc20Abi, functionName: "balanceOf", args: [remote.liquidityVault] }),
      remoteClient.readContract({ address: remote.liquidityVault, abi: liquidityVaultAbi, functionName: "availableLiquidity" }),
      minerva.readContract({ address: config.minervaNativeBridgeVault, abi: nativeVaultAbi, functionName: "availableNativeLiquidity" }),
      minerva.readContract({ address: config.minervaNativeBridgeVault, abi: nativeVaultAbi, functionName: "isRemoteChain", args: [BigInt(remote.chainId)] }),
      minerva.readContract({ address: config.minervaNativeBridgeVault, abi: nativeVaultAbi, functionName: "remoteAssets", args: [BigInt(remote.chainId)] }),
      minerva.readContract({ address: config.minervaNativeBridgeVault, abi: nativeVaultAbi, functionName: "defaultRemoteChainId" }),
    ]);
  if (!registered) {
    throw new Error(`Minerva vault ${config.minervaNativeBridgeVault} does not list chain ${remote.chainId}; add ${remote.chainId}:${remote.mrvToken} to MINERVA_BRIDGE_REMOTE_CHAINS and reinstall the genesis, or call setRemoteChain`);
  }
  if (getAddress(registeredAsset) !== getAddress(remote.mrvToken)) {
    throw new Error(`Minerva vault maps chain ${remote.chainId} to ${registeredAsset}, but the env file says ${remote.mrvToken}`);
  }

  const sampleHash = hashBridgeMessage({
    sourceChainId: defaultBridgeConfig.minervaChainId,
    destinationChainId: remote.chainId,
    sourceAsset: NATIVE_MRV_ASSET_ID,
    destinationAsset: remote.mrvToken,
    sender: "0x00000000000000000000000000000000000000a1",
    recipient: "0x00000000000000000000000000000000000000b2",
    amount: "99700000000000000000",
    fee: "300000000000000000",
    nonce: 1,
    deadline: 2_000_000_000,
    sourceTxHash: ZERO_BYTES32,
  });

  const execute = process.env.BRIDGE_E2E_EXECUTE === "1";
  const { executionReadiness, loadMinervaPQRelayerKey } = await import("../../services/bridge-relayer/src/execution.js");
  const execution = executionReadiness(config);
  let minervaPQRelayerBalance: bigint | undefined;
  if (execution.minervaPQRelayerConfigured) {
    const key = loadMinervaPQRelayerKey();
    minervaPQRelayerBalance = await minerva.getBalance({ address: key.address });
  }
  let remoteRelayer: { address: Address; gasBalance: string; mrvBalance: string } | undefined;
  const remoteReadiness = execution.remotes.find((entry) => entry.key === remote.key);
  if (remoteReadiness?.configured && remoteReadiness.address) {
    const [gas, mrv] = await Promise.all([
      remoteClient.getBalance({ address: remoteReadiness.address }),
      remoteClient.readContract({ address: remote.mrvToken, abi: erc20Abi, functionName: "balanceOf", args: [remoteReadiness.address] }),
    ]);
    remoteRelayer = { address: remoteReadiness.address, gasBalance: formatUnits(gas, 18), mrvBalance: formatUnits(mrv, decimals) };
  }

  let liveE2E: Awaited<ReturnType<typeof runExecutableBridgeE2E>> | undefined;
  if (execute) {
    if (!execution.canExecute) throw new Error(`execution env is incomplete: ${execution.missing.join("; ")}`);
    const minGasBalance = 3_000_000_000_000_000n;
    if ((minervaPQRelayerBalance ?? 0n) < minGasBalance) {
      throw new Error("Minerva PQ relayer balance is too low for release execution; the genesis guardian gas balance funds it");
    }
    liveE2E = await runExecutableBridgeE2E({ config, remote, remoteClient, minerva, decimals });
  }

  const summary = {
    ok: true,
    mode: execute ? "execute" : "dry-run",
    remote: {
      key: remote.key,
      name: remote.name,
      chainId: remoteChainId,
      rollup: remote.rollup ?? null,
      blockNumber: remoteHead.latestBlock.toString(),
      finalizedTagBlock: remoteHead.finalizedTagBlock?.toString(),
      finality: describeRule(remote),
      mrv: remote.mrvToken,
      symbol,
      decimals,
      vault: remote.liquidityVault,
      vaultBalance: remoteVaultBalance.toString(),
      vaultBalanceFormatted: formatUnits(remoteVaultBalance, decimals),
      availableLiquidity: remoteAvailableLiquidity.toString(),
      availableLiquidityFormatted: formatUnits(remoteAvailableLiquidity, decimals),
      depositAdapter: remote.depositAdapter,
      depositEvent: remote.depositEvent,
      explorerUrl: remote.explorerUrl,
      relayer: remoteRelayer,
    },
    minerva: {
      chainId: minervaChainId,
      blockNumber: minervaHead.toString(),
      registry: config.minervaMessageRegistry,
      guardianVerifier: config.minervaGuardianVerifier,
      nativeVault: config.minervaNativeBridgeVault,
      availableNativeLiquidity: minervaAvailableLiquidity.toString(),
      availableNativeLiquidityFormatted: formatUnits(minervaAvailableLiquidity, 18),
      remoteChainRegistered: registered,
      remoteAsset: registeredAsset,
      defaultRemoteChainId: defaultRemoteChainId.toString(),
      confirmations: config.confirmationsMinerva,
    },
    execution: {
      ...execution,
      minervaPQRelayerBalance: minervaPQRelayerBalance?.toString(),
      minervaPQRelayerBalanceFormatted: minervaPQRelayerBalance ? formatUnits(minervaPQRelayerBalance, 18) : undefined,
    },
    liveE2E,
    sampleMessageHash: sampleHash,
  };

  console.log(JSON.stringify(summary, null, 2));
}

main().catch((error) => {
  console.error(`[minerva-bridge-e2e] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
