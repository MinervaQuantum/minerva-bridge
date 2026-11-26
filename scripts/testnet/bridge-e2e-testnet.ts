import fs from "node:fs";
import path from "node:path";
import {
  defaultBridgeConfig,
  getBridgeConfigFromEnv,
  hashBridgeMessage,
  NATIVE_MRV_ASSET_ID,
  ZERO_BYTES32,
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

const erc20Abi = parseAbi([
  "function balanceOf(address owner) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
  "function approve(address spender,uint256 amount) returns (bool)",
]);
const sepoliaVaultAbi = parseAbi([
  "function availableLiquidity() view returns (uint256)",
  "function totalVaultMRV() view returns (uint256)",
]);
const sepoliaAdapterAbi = parseAbi(["function bridgeToMinerva(address minervaRecipient,uint256 amount,uint256 deadline) returns (bytes32)"]);
const nativeVaultAbi = parseAbi([
  "function availableNativeLiquidity() view returns (uint256)",
  "function lockNativeMRV(address remoteRecipient,uint256 deadline) payable returns (bytes32)",
]);

function optionalEnv(...names: string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name];
    if (value && value.trim()) return value.trim();
  }
  return undefined;
}

function requireHex(value: string | undefined, label: string): Hex {
  if (!value || !/^0x[0-9a-fA-F]*$/.test(value) || value.length % 2 !== 0) {
    throw new Error(`${label} must be even-length 0x hex`);
  }
  return value as Hex;
}

function sepoliaAccount() {
  return privateKeyToAccount(requireHex(optionalEnv("SEPOLIA_RELAYER_PRIVATE_KEY", "ETHEREUM_DEPLOYER_PRIVATE_KEY"), "Sepolia relayer private key"));
}

async function requireCode(client: ReturnType<typeof createPublicClient>, address: Address, label: string) {
  const bytecode = await client.getBytecode({ address });
  if (!bytecode || bytecode === "0x") throw new Error(`${label} has empty code at ${address}`);
  return bytecode.length;
}

async function runExecutableBridgeE2E(params: {
  config: ReturnType<typeof getBridgeConfigFromEnv>;
  sepolia: ReturnType<typeof createPublicClient>;
  minerva: ReturnType<typeof createPublicClient>;
  decimals: number;
}) {
  const [
    { createRelayerStore, observeBridgeEvent },
    { refreshBridgeMessageReadiness },
    { executeReadyBridgeMessages, loadMinervaPQRelayerKey },
    {
      observedMinervaLockEvent,
      observedSepoliaDepositEvent,
      minervaNativeLockedEvent,
      sepoliaDepositEvent,
    },
  ] = await Promise.all([
    import("../../services/bridge-relayer/src/index.js"),
    import("../../services/bridge-relayer/src/live.js"),
    import("../../services/bridge-relayer/src/execution.js"),
    import("../../services/bridge-relayer/src/events.js"),
  ]);

  const config = {
    ...params.config,
    confirmationsMinerva: Number(process.env.BRIDGE_E2E_MINERVA_CONFIRMATIONS ?? "0"),
    confirmationsSepolia: Number(process.env.BRIDGE_E2E_SEPOLIA_CONFIRMATIONS ?? "0"),
  };
  const pqKey = loadMinervaPQRelayerKey();
  const amount = BigInt(process.env.BRIDGE_E2E_AMOUNT_WEI ?? "2000000000000000000");
  const deadline = BigInt(Math.floor(Date.now() / 1000) + Number(process.env.BRIDGE_E2E_DEADLINE_SECONDS ?? "3600"));
  const sepolia = params.sepolia;
  const minerva = params.minerva;
  const sepoliaRelayer = sepoliaAccount();
  const sepoliaWallet = createWalletClient({ account: sepoliaRelayer, transport: http(config.sepoliaRpcUrl) });
  const store = createRelayerStore();

  const approveHash = await sepoliaWallet.writeContract({
    address: config.sepoliaMrvToken,
    abi: erc20Abi,
    functionName: "approve",
    args: [config.sepoliaDepositAdapter, amount],
  });
  const approveReceipt = await sepolia.waitForTransactionReceipt({ hash: approveHash });
  if (approveReceipt.status !== "success") throw new Error(`Sepolia approve reverted: ${approveHash}`);

  const sepoliaDepositHash = await sepoliaWallet.writeContract({
    address: config.sepoliaDepositAdapter,
    abi: sepoliaAdapterAbi,
    functionName: "bridgeToMinerva",
    args: [pqKey.address, amount, deadline],
  });
  const sepoliaDepositReceipt = await sepolia.waitForTransactionReceipt({ hash: sepoliaDepositHash });
  if (sepoliaDepositReceipt.status !== "success") throw new Error(`Sepolia bridge deposit reverted: ${sepoliaDepositHash}`);
  if (sepoliaDepositReceipt.blockNumber === null) throw new Error("Sepolia deposit receipt missing block number");
  const sepoliaLogs = await sepolia.getLogs({
    address: config.sepoliaDepositAdapter,
    event: sepoliaDepositEvent,
    fromBlock: sepoliaDepositReceipt.blockNumber,
    toBlock: sepoliaDepositReceipt.blockNumber,
  });
  const sepoliaLog = sepoliaLogs.find((log) => log.transactionHash?.toLowerCase() === sepoliaDepositHash.toLowerCase());
  if (!sepoliaLog?.transactionHash || !sepoliaLog.blockHash || sepoliaLog.blockNumber === null || sepoliaLog.logIndex === null) {
    throw new Error("Sepolia bridge deposit event was not found");
  }
  const sepoliaObserved = observedSepoliaDepositEvent({
    args: {
      messageHash: sepoliaLog.args.messageHash as Hex,
      nonce: sepoliaLog.args.nonce as bigint,
      sender: sepoliaLog.args.sender as Address,
      recipient: sepoliaLog.args.minervaRecipient as Address,
      amount: sepoliaLog.args.amount as bigint,
      fee: sepoliaLog.args.fee as bigint,
      sourceChainId: sepoliaLog.args.sourceChainId as bigint,
      destinationChainId: sepoliaLog.args.destinationChainId as bigint,
      deadline: sepoliaLog.args.deadline as bigint,
    },
    config,
    transactionHash: sepoliaLog.transactionHash,
    blockHash: sepoliaLog.blockHash,
    blockNumber: sepoliaLog.blockNumber,
    logIndex: sepoliaLog.logIndex,
  });
  observeBridgeEvent(store, sepoliaObserved);
  // The relayer keys remote clients by chain id; the single-chain harness only has Sepolia.
  const relayerClients = { sepolia, minerva, remotes: new Map([[config.sepoliaChainId, sepolia]]) };
  await refreshBridgeMessageReadiness(store, relayerClients, config);
  const executedSepoliaToMinerva = await executeReadyBridgeMessages(store, relayerClients, config);
  if (executedSepoliaToMinerva.length !== 1) throw new Error("Sepolia -> Minerva message did not execute");

  const { signMinervaPQTxV1, sendRawMinervaPQTxV1 } = await import("../../packages/minerva-pq-tx/src/index.js");
  const qLockData = encodeFunctionData({
    abi: nativeVaultAbi,
    functionName: "lockNativeMRV",
    args: [sepoliaRelayer.address, deadline],
  });
  const qNonce = await minerva.getTransactionCount({ address: pqKey.address });
  const qSigned = signMinervaPQTxV1({
    chainId: config.minervaChainId,
    nonce: qNonce,
    gasTipCap: 1_000_000_000n,
    gasFeeCap: 2_000_000_000n,
    gas: 1_500_000n,
    factorySalt: pqKey.salt,
    to: config.minervaNativeBridgeVault,
    value: amount,
    data: qLockData,
    pqPublicKey: pqKey.publicKey,
    pqPrivateKey: pqKey.privateKey,
  });
  const qLockHash = await sendRawMinervaPQTxV1(qSigned.rawTransaction, { rpcUrl: config.minervaRpcUrl });
  const qLockReceipt = await minerva.waitForTransactionReceipt({ hash: qLockHash });
  if (qLockReceipt.status !== "success") throw new Error(`Minerva native lock reverted: ${qLockHash}`);
  if (qLockReceipt.blockNumber === null) throw new Error("Minerva lock receipt missing block number");
  const qLogs = await minerva.getLogs({
    address: config.minervaNativeBridgeVault,
    event: minervaNativeLockedEvent,
    fromBlock: qLockReceipt.blockNumber,
    toBlock: qLockReceipt.blockNumber,
  });
  const qLog = qLogs.find((log) => log.transactionHash?.toLowerCase() === qLockHash.toLowerCase());
  if (!qLog?.transactionHash || !qLog.blockHash || qLog.blockNumber === null || qLog.logIndex === null) {
    throw new Error("Minerva native lock event was not found");
  }
  const qObserved = observedMinervaLockEvent({
    args: {
      messageHash: qLog.args.messageHash as Hex,
      nonce: qLog.args.nonce as bigint,
      sender: qLog.args.sender as Address,
      recipient: qLog.args.remoteRecipient as Address,
      amount: qLog.args.amount as bigint,
      fee: qLog.args.fee as bigint,
      sourceChainId: qLog.args.sourceChainId as bigint,
      destinationChainId: qLog.args.destinationChainId as bigint,
      deadline: qLog.args.deadline as bigint,
    },
    config,
    transactionHash: qLog.transactionHash,
    blockHash: qLog.blockHash,
    blockNumber: qLog.blockNumber,
    logIndex: qLog.logIndex,
  });
  observeBridgeEvent(store, qObserved);
  await refreshBridgeMessageReadiness(store, relayerClients, config);
  const executedMinervaToSepolia = await executeReadyBridgeMessages(store, relayerClients, config);
  if (!executedMinervaToSepolia.some((record) => record.messageHash === qObserved.messageHash)) {
    throw new Error("Minerva -> Sepolia message did not execute");
  }

  return {
    amount: amount.toString(),
    amountFormatted: formatUnits(amount, params.decimals),
    finalityUsed: {
      sepoliaConfirmations: config.confirmationsSepolia,
      minervaConfirmations: config.confirmationsMinerva,
    },
    sepoliaToMinerva: {
      sourceTxHash: sepoliaDepositHash,
      messageHash: sepoliaObserved.messageHash,
      destinationTxHash: executedSepoliaToMinerva[0]?.destinationTxHash,
      status: executedSepoliaToMinerva[0]?.status,
    },
    minervaToSepolia: {
      sourceTxHash: qLockHash,
      messageHash: qObserved.messageHash,
      destinationTxHash: store.messages.get(qObserved.messageHash)?.destinationTxHash,
      status: store.messages.get(qObserved.messageHash)?.status,
    },
  };
}

async function main() {
  const config = getBridgeConfigFromEnv();
  const sepolia = createPublicClient({ transport: http(config.sepoliaRpcUrl) });
  const minerva = createPublicClient({ transport: http(config.minervaRpcUrl) });

  const [sepoliaChainId, minervaChainId, sepoliaHead, minervaHead] = await Promise.all([
    sepolia.getChainId(),
    minerva.getChainId(),
    sepolia.getBlockNumber(),
    minerva.getBlockNumber(),
  ]);
  if (sepoliaChainId !== config.sepoliaChainId) {
    throw new Error(`Sepolia chain ID mismatch: expected ${config.sepoliaChainId}, got ${sepoliaChainId}`);
  }
  if (minervaChainId !== config.minervaChainId) {
    throw new Error(`Minerva chain ID mismatch: expected ${config.minervaChainId}, got ${minervaChainId}`);
  }

  await Promise.all([
    requireCode(sepolia, config.sepoliaMrvToken, "Sepolia MRV"),
    requireCode(sepolia, config.sepoliaLiquidityVault, "Sepolia liquidity vault"),
    requireCode(sepolia, config.sepoliaMessageRegistry, "Sepolia message registry"),
    requireCode(sepolia, config.sepoliaDepositAdapter, "Sepolia deposit adapter"),
    requireCode(minerva, config.minervaMessageRegistry, "Minerva bridge registry"),
    requireCode(minerva, config.minervaGuardianVerifier, "Minerva guardian verifier"),
    requireCode(minerva, config.minervaNativeBridgeVault, "Minerva native vault"),
  ]);

  const [symbol, decimals, sepoliaVaultBalance, sepoliaAvailableLiquidity, minervaAvailableLiquidity] =
    await Promise.all([
      sepolia.readContract({ address: config.sepoliaMrvToken, abi: erc20Abi, functionName: "symbol" }),
      sepolia.readContract({ address: config.sepoliaMrvToken, abi: erc20Abi, functionName: "decimals" }),
      sepolia.readContract({
        address: config.sepoliaMrvToken,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [config.sepoliaLiquidityVault],
      }),
      sepolia.readContract({
        address: config.sepoliaLiquidityVault,
        abi: sepoliaVaultAbi,
        functionName: "availableLiquidity",
      }),
      minerva.readContract({
        address: config.minervaNativeBridgeVault,
        abi: nativeVaultAbi,
        functionName: "availableNativeLiquidity",
      }),
    ]);

  const sampleHash = hashBridgeMessage({
    sourceChainId: defaultBridgeConfig.minervaChainId,
    destinationChainId: defaultBridgeConfig.sepoliaChainId,
    sourceAsset: NATIVE_MRV_ASSET_ID,
    destinationAsset: defaultBridgeConfig.sepoliaMrvToken,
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
  const execution = executionReadiness();
  let minervaPQRelayerBalance: bigint | undefined;
  if (execution.minervaPQRelayerConfigured) {
    const key = loadMinervaPQRelayerKey();
    minervaPQRelayerBalance = await minerva.getBalance({ address: key.address });
  }
  let liveE2E: Awaited<ReturnType<typeof runExecutableBridgeE2E>> | undefined;
  if (execute) {
    if (!execution.canExecute) throw new Error(`execution env is incomplete: ${execution.missing.join("; ")}`);
    const minGasBalance = 3_000_000_000_000_000n;
    if ((minervaPQRelayerBalance ?? 0n) < minGasBalance) {
      throw new Error("Minerva PQ relayer balance is too low for release execution; reset testnet with guardian gas genesis");
    }
    liveE2E = await runExecutableBridgeE2E({ config, sepolia, minerva, decimals });
  }
  const summary = {
    ok: true,
    mode: execute ? "execute" : "dry-run",
    sepolia: {
      chainId: sepoliaChainId,
      blockNumber: sepoliaHead.toString(),
      mrv: config.sepoliaMrvToken,
      symbol,
      decimals,
      vault: config.sepoliaLiquidityVault,
      vaultBalance: sepoliaVaultBalance.toString(),
      vaultBalanceFormatted: formatUnits(sepoliaVaultBalance, decimals),
      availableLiquidity: sepoliaAvailableLiquidity.toString(),
      availableLiquidityFormatted: formatUnits(sepoliaAvailableLiquidity, decimals),
      depositAdapter: config.sepoliaDepositAdapter,
    },
    minerva: {
      chainId: minervaChainId,
      blockNumber: minervaHead.toString(),
      registry: config.minervaMessageRegistry,
      guardianVerifier: config.minervaGuardianVerifier,
      nativeVault: config.minervaNativeBridgeVault,
      availableNativeLiquidity: minervaAvailableLiquidity.toString(),
      availableNativeLiquidityFormatted: formatUnits(minervaAvailableLiquidity, 18),
    },
    finality: {
      sepoliaConfirmations: config.confirmationsSepolia,
      minervaConfirmations: config.confirmationsMinerva,
    },
    execution: {
      ...execution,
      minervaPQRelayerBalance: minervaPQRelayerBalance?.toString(),
      minervaPQRelayerBalanceFormatted: minervaPQRelayerBalance
        ? formatUnits(minervaPQRelayerBalance, 18)
        : undefined,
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
