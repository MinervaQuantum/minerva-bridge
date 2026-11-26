import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  getBridgeConfigFromEnv,
  type BridgeMessageStatus,
  type HexAddress,
} from "../../packages/bridge-config/src/index.js";
import {
  sendRawMinervaPQTxV1,
  signMinervaPQTxV1,
  type Hex,
} from "../../packages/minerva-pq-tx/src/index.js";
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  formatUnits,
  getAddress,
  http,
  parseAbi,
  type Address,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { loadMinervaPQRelayerKey } from "../../services/bridge-relayer/src/execution.js";
import { minervaNativeLockedEvent, sepoliaDepositEvent } from "../../services/bridge-relayer/src/events.js";

process.env.BRIDGE_RELAYER_DISABLE_SERVER ??= "1";

type Direction = "sepolia_to_minerva" | "minerva_to_sepolia";

interface RemoteMessage {
  messageHash: Hex;
  direction?: Direction;
  sourceTxHash?: Hex;
  sourceBlockNumber?: number;
  sourceFinalized?: boolean;
  status: BridgeMessageStatus;
  destinationTxHash?: Hex;
  attempts?: number;
  error?: string;
}

interface SourceSubmission {
  direction: Direction;
  sourceTxHash: Hex;
  sourceBlockNumber: bigint;
  messageHash: Hex;
}

interface ExecutedMessage extends SourceSubmission {
  statuses: BridgeMessageStatus[];
  destinationTxHash?: Hex;
}

const erc20Abi = parseAbi([
  "function approve(address spender,uint256 amount) returns (bool)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
]);

const sepoliaAdapterAbi = parseAbi([
  "function bridgeToMinerva(address minervaRecipient,uint256 amount,uint256 deadline) returns (bytes32)",
]);

const nativeVaultAbi = parseAbi([
  "function lockNativeMRV(address ethereumRecipient,uint256 deadline) payable returns (bytes32)",
]);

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function jsonReplacer(_key: string, value: unknown) {
  return typeof value === "bigint" ? value.toString() : value;
}

function sepoliaAccount() {
  return privateKeyToAccount(
    requireHex(optionalEnv("SEPOLIA_RELAYER_PRIVATE_KEY", "ETHEREUM_DEPLOYER_PRIVATE_KEY"), "Sepolia relayer private key"),
  );
}

function relayerServer(action: string, ...args: string[]): string {
  return execFileSync("bash", ["scripts/testnet/relayer-server.sh", action, ...args], {
    cwd: process.cwd(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function queryRemoteMessage(messageHash: Hex): RemoteMessage {
  const stdout = relayerServer("message", messageHash);
  const json = stdout
    .trim()
    .split(/\r?\n/)
    .reverse()
    .find((line) => line.trim().startsWith("{"));
  if (!json) throw new Error(`relayer message query returned no JSON for ${messageHash}`);
  return JSON.parse(json) as RemoteMessage;
}

function restartRemoteRelayer(): void {
  relayerServer("restart");
}

function requireLogPosition(log: {
  transactionHash: Hex | null;
  blockNumber: bigint | null;
}): { sourceTxHash: Hex; sourceBlockNumber: bigint } {
  if (!log.transactionHash || log.blockNumber === null) throw new Error("bridge log is missing tx/block position");
  return { sourceTxHash: log.transactionHash, sourceBlockNumber: log.blockNumber };
}

async function submitSepoliaToMinerva(params: {
  amount: bigint;
  deadline: bigint;
  config: ReturnType<typeof getBridgeConfigFromEnv>;
  sepolia: ReturnType<typeof createPublicClient>;
  minervaRecipient: HexAddress;
}): Promise<SourceSubmission> {
  const account = sepoliaAccount();
  const wallet = createWalletClient({ account, transport: http(params.config.sepoliaRpcUrl) });
  const approveHash = await wallet.writeContract({
    address: params.config.sepoliaMrvToken,
    abi: erc20Abi,
    functionName: "approve",
    args: [params.config.sepoliaDepositAdapter, params.amount],
  });
  const approveReceipt = await params.sepolia.waitForTransactionReceipt({ hash: approveHash });
  if (approveReceipt.status !== "success") throw new Error(`Sepolia approve reverted: ${approveHash}`);

  const sourceTxHash = await wallet.writeContract({
    address: params.config.sepoliaDepositAdapter,
    abi: sepoliaAdapterAbi,
    functionName: "bridgeToMinerva",
    args: [params.minervaRecipient, params.amount, params.deadline],
  });
  const receipt = await params.sepolia.waitForTransactionReceipt({ hash: sourceTxHash });
  if (receipt.status !== "success") throw new Error(`Sepolia bridge deposit reverted: ${sourceTxHash}`);
  if (receipt.blockNumber === null) throw new Error("Sepolia bridge receipt has no block number");

  const logs = await params.sepolia.getLogs({
    address: params.config.sepoliaDepositAdapter,
    event: sepoliaDepositEvent,
    fromBlock: receipt.blockNumber,
    toBlock: receipt.blockNumber,
  });
  const log = logs.find((entry) => entry.transactionHash?.toLowerCase() === sourceTxHash.toLowerCase());
  if (!log?.args.messageHash) throw new Error("Sepolia bridge deposit event was not found");
  return {
    direction: "sepolia_to_minerva",
    ...requireLogPosition(log),
    messageHash: log.args.messageHash as Hex,
  };
}

async function submitMinervaToSepolia(params: {
  amount: bigint;
  deadline: bigint;
  config: ReturnType<typeof getBridgeConfigFromEnv>;
  minerva: ReturnType<typeof createPublicClient>;
  ethereumRecipient: Address;
}): Promise<SourceSubmission> {
  const pqKey = loadMinervaPQRelayerKey();
  const data = encodeFunctionData({
    abi: nativeVaultAbi,
    functionName: "lockNativeMRV",
    args: [params.ethereumRecipient, params.deadline],
  });
  const nonce = await params.minerva.getTransactionCount({ address: pqKey.address });
  const signed = signMinervaPQTxV1({
    chainId: params.config.minervaChainId,
    nonce,
    gasTipCap: 1_000_000_000n,
    gasFeeCap: 2_000_000_000n,
    gas: 1_500_000n,
    factorySalt: pqKey.salt,
    to: params.config.minervaNativeBridgeVault,
    value: params.amount,
    data,
    pqPublicKey: pqKey.publicKey,
    pqPrivateKey: pqKey.privateKey,
  });
  const sourceTxHash = await sendRawMinervaPQTxV1(signed.rawTransaction, { rpcUrl: params.config.minervaRpcUrl });
  const receipt = await params.minerva.waitForTransactionReceipt({ hash: sourceTxHash });
  if (receipt.status !== "success") throw new Error(`Minerva native lock reverted: ${sourceTxHash}`);
  if (receipt.blockNumber === null) throw new Error("Minerva bridge receipt has no block number");

  const logs = await params.minerva.getLogs({
    address: params.config.minervaNativeBridgeVault,
    event: minervaNativeLockedEvent,
    fromBlock: receipt.blockNumber,
    toBlock: receipt.blockNumber,
  });
  const log = logs.find((entry) => entry.transactionHash?.toLowerCase() === sourceTxHash.toLowerCase());
  if (!log?.args.messageHash) throw new Error("Minerva native lock event was not found");
  return {
    direction: "minerva_to_sepolia",
    ...requireLogPosition(log),
    messageHash: log.args.messageHash as Hex,
  };
}

async function waitForExecution(submission: SourceSubmission): Promise<ExecutedMessage> {
  const timeoutMs = Number(process.env.BRIDGE_ALWAYS_ON_TIMEOUT_MS ?? "1800000");
  const pollMs = Number(process.env.BRIDGE_ALWAYS_ON_POLL_MS ?? "15000");
  const restartDuringFinality = process.env.BRIDGE_ALWAYS_ON_RESTART_DURING_FINALITY !== "0";
  const restartAfterExecuted = process.env.BRIDGE_ALWAYS_ON_RESTART_AFTER_EXECUTED !== "0";
  const startedAt = Date.now();
  const statuses: BridgeMessageStatus[] = [];
  let lastStatus = "";
  let restartedDuringFinality = false;

  while (Date.now() - startedAt < timeoutMs) {
    const message = queryRemoteMessage(submission.messageHash);
    if (message.status !== lastStatus) {
      statuses.push(message.status);
      lastStatus = message.status;
      console.log(
        `[minerva-bridge-always-on] ${submission.direction} ${submission.messageHash} -> ${message.status}`,
      );
    }
    if (message.direction && message.direction !== submission.direction) {
      throw new Error(`relayer recorded wrong direction for ${submission.messageHash}: ${message.direction}`);
    }
    if (message.status === "WaitingFinality" && restartDuringFinality && !restartedDuringFinality) {
      console.log(`[minerva-bridge-always-on] restarting relayer during WaitingFinality for ${submission.messageHash}`);
      restartRemoteRelayer();
      restartedDuringFinality = true;
    }
    if (message.status === "Executed") {
      const destinationTxHash = message.destinationTxHash;
      if (restartAfterExecuted) {
        console.log(`[minerva-bridge-always-on] restarting relayer after Executed for ${submission.messageHash}`);
        restartRemoteRelayer();
        await sleep(Math.min(pollMs, 10_000));
        const afterRestart = queryRemoteMessage(submission.messageHash);
        if (afterRestart.status !== "Executed") {
          throw new Error(`message ${submission.messageHash} did not remain Executed after restart`);
        }
        if (destinationTxHash && afterRestart.destinationTxHash !== destinationTxHash) {
          throw new Error(`message ${submission.messageHash} destination tx changed after restart`);
        }
      }
      return { ...submission, statuses, destinationTxHash };
    }
    if (message.status === "Failed" || message.status === "Reorged") {
      throw new Error(`message ${submission.messageHash} ended as ${message.status}: ${message.error ?? "no error"}`);
    }
    await sleep(pollMs);
  }

  throw new Error(`timed out waiting for relayer execution of ${submission.messageHash}`);
}

async function main() {
  loadEnvFile(path.resolve(".env.testnet"));
  loadEnvFile(path.resolve(".env.testnet.local"));

  const config = getBridgeConfigFromEnv();
  const sepolia = createPublicClient({ transport: http(config.sepoliaRpcUrl) });
  const minerva = createPublicClient({ transport: http(config.minervaRpcUrl) });
  const pqKey = loadMinervaPQRelayerKey();
  const sepoliaRelayer = sepoliaAccount();
  const amount = BigInt(process.env.BRIDGE_ALWAYS_ON_AMOUNT_WEI ?? "2000000000000000000");
  const deadline = BigInt(Math.floor(Date.now() / 1000) + Number(process.env.BRIDGE_ALWAYS_ON_DEADLINE_SECONDS ?? "7200"));
  const direction = process.env.BRIDGE_ALWAYS_ON_DIRECTION ?? "both";

  const [sepoliaChainId, minervaChainId, symbol, decimals] = await Promise.all([
    sepolia.getChainId(),
    minerva.getChainId(),
    sepolia.readContract({ address: config.sepoliaMrvToken, abi: erc20Abi, functionName: "symbol" }),
    sepolia.readContract({ address: config.sepoliaMrvToken, abi: erc20Abi, functionName: "decimals" }),
  ]);
  if (sepoliaChainId !== config.sepoliaChainId) throw new Error(`Sepolia chain mismatch: ${sepoliaChainId}`);
  if (minervaChainId !== config.minervaChainId) throw new Error(`Minerva chain mismatch: ${minervaChainId}`);

  const executed: ExecutedMessage[] = [];
  if (direction === "both" || direction === "sepolia_to_minerva") {
    console.log(
      `[minerva-bridge-always-on] submitting Sepolia -> Minerva source transfer (${formatUnits(amount, decimals)} ${symbol})`,
    );
    const submission = await submitSepoliaToMinerva({
      amount,
      deadline,
      config,
      sepolia,
      minervaRecipient: pqKey.address,
    });
    executed.push(await waitForExecution(submission));
  }

  if (direction === "both" || direction === "minerva_to_sepolia") {
    console.log(
      `[minerva-bridge-always-on] submitting Minerva -> Sepolia source transfer (${formatUnits(amount, 18)} MRV)`,
    );
    const submission = await submitMinervaToSepolia({
      amount,
      deadline,
      config,
      minerva,
      ethereumRecipient: getAddress(sepoliaRelayer.address),
    });
    executed.push(await waitForExecution(submission));
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        amount: amount.toString(),
        sepoliaConfirmations: config.confirmationsSepolia,
        minervaConfirmations: config.confirmationsMinerva,
        executed,
      },
      jsonReplacer,
      2,
    ),
  );
}

main().catch((error) => {
  console.error(`[minerva-bridge-always-on] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
