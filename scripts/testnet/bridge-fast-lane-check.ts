/**
 * Times one transfer each way through the HOSTED relayer (not an in-process one), so the result
 * is what a user of the bridge web app sees.
 *
 *   pnpm bridge:timing:testnet
 *
 * Remote -> Minerva: the remote deployer account approves and deposits BRIDGE_TIMING_AMOUNT_WEI
 * (2 MRV) to the Minerva bridge admin. Minerva -> remote: the Minerva PQ relayer account locks the
 * same amount to the remote deployer. Each leg polls BRIDGE_TIMING_RELAYER_URL
 * (https://testnet.minervachain.org/bridge/relayer) every second until the message is Executed
 * and reports the lane the relayer used and the seconds from the source block to the release.
 * The summary is written to artifacts/e2e/fast-lane-<timestamp>.json.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getBridgeConfigFromEnv, type BridgeConfig, type RemoteChainConfig } from "../../packages/bridge-config/src/index.js";
import { createPublicClient, createWalletClient, encodeFunctionData, formatUnits, http, parseAbi, type Address, type Hex } from "viem";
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
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (!(key in process.env)) process.env[key] = value;
  }
}

loadEnvFile(path.resolve(".env.testnet"));
loadEnvFile(path.resolve(".env.testnet.local"));
for (const file of (process.env.MINERVA_BRIDGE_SECRETS_FILES ?? process.env.MINERVA_BRIDGE_SECRETS_FILE ?? [path.join(os.homedir(), ".minerva", "bridge-deployer.env"), path.join(os.homedir(), ".minerva", "bridge-testnet-keys.env")].join(":")).split(":")) {
  if (file) loadEnvFile(file.replace(/^~(?=$|\/)/, os.homedir()));
}

const erc20Abi = parseAbi([
  "function balanceOf(address owner) view returns (uint256)",
  "function approve(address spender,uint256 amount) returns (bool)",
  "function mint(address to,uint256 amount)",
]);
const adapterAbi = parseAbi(["function bridgeToMinerva(address minervaRecipient,uint256 amount,uint256 deadline) returns (bytes32)"]);
const nativeVaultAbi = parseAbi(["function lockNativeMRVTo(uint256 destinationChainId,address remoteRecipient,uint256 deadline) payable returns (bytes32)"]);

const log = (message: string) => console.error(`[minerva-bridge-timing] ${message}`);

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

type RelayerRecord = { status: string; lane?: string; destinationTxHash?: string; sourceBlockNumber?: number; error?: string; sourceFinalized?: boolean };

async function fetchRecord(relayerUrl: string, messageHash: Hex): Promise<RelayerRecord | null> {
  try {
    const res = await fetch(`${relayerUrl}/bridge/messages/${messageHash}`, { cache: "no-store" });
    if (!res.ok) return null;
    return (await res.json()) as RelayerRecord;
  } catch {
    return null;
  }
}

const TERMINAL = new Set(["Failed", "Expired", "Cancelled", "Refundable", "Refunded", "Reorged", "PendingLiquidity"]);

/** Polls the hosted relayer until the message is Executed; returns seconds since `since` and the record. */
async function waitForRelease(relayerUrl: string, messageHash: Hex, since: number, label: string, timeoutSeconds: number) {
  const started = Date.now();
  let lastStatus = "";
  for (;;) {
    const record = await fetchRecord(relayerUrl, messageHash);
    const status = record?.status ?? "Unknown";
    if (status !== lastStatus) {
      log(`${label}: ${status}${record?.lane ? ` (${record.lane} lane)` : ""} at +${((Date.now() - since) / 1000).toFixed(1)} s`);
      lastStatus = status;
    }
    if (record && status === "Executed") return { seconds: (Date.now() - since) / 1000, record };
    if (record && TERMINAL.has(status)) throw new Error(`${label}: ${status}${record.error ? ` (${record.error})` : ""}`);
    if ((Date.now() - started) / 1000 > timeoutSeconds) throw new Error(`${label}: still ${status} after ${timeoutSeconds} s`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

function selectRemote(config: BridgeConfig): RemoteChainConfig {
  const key = process.env.BRIDGE_TIMING_REMOTE_CHAIN?.trim() || config.defaultRemoteChainKey;
  const remote = config.remoteChains.find((chain) => chain.key === key);
  if (!remote) throw new Error(`remote chain ${key} is not configured`);
  return remote;
}

async function main() {
  const config = getBridgeConfigFromEnv();
  const remote = selectRemote(config);
  const relayerUrl = (process.env.BRIDGE_TIMING_RELAYER_URL?.trim() || "https://testnet.minervachain.org/bridge/relayer").replace(/\/$/, "");
  const amount = BigInt(process.env.BRIDGE_TIMING_AMOUNT_WEI ?? "2000000000000000000");
  const timeoutSeconds = Number(process.env.BRIDGE_TIMING_TIMEOUT_SECONDS ?? 1800);
  const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 7200);

  const remoteClient = createPublicClient({ transport: http(remote.rpcUrl) });
  const minerva = createPublicClient({ transport: http(config.minervaRpcUrl) });
  const depositor = privateKeyToAccount(requireEnv(process.env.BRIDGE_TIMING_REMOTE_PRIVATE_KEY ? "BRIDGE_TIMING_REMOTE_PRIVATE_KEY" : "ETHEREUM_DEPLOYER_PRIVATE_KEY") as Hex);
  const remoteWallet = createWalletClient({ account: depositor, transport: http(remote.rpcUrl) });
  const { loadMinervaPQRelayerKey } = await import("../../services/bridge-relayer/src/execution.js");
  const { signMinervaPQTxV1, sendRawMinervaPQTxV1 } = await import("../../packages/minerva-pq-tx/src/index.js");
  const { depositEventFor, minervaNativeLockedEvent } = await import("../../services/bridge-relayer/src/events.js");
  const pqKey = loadMinervaPQRelayerKey();
  const minervaRecipient = (process.env.MINERVA_BRIDGE_ADMIN_ADDRESS?.trim() || pqKey.address) as Address;

  const status = await (await fetch(`${relayerUrl}/bridge/status`)).json() as { fastLane?: { enabled: boolean; maxAmountWei: string } };
  log(`relayer ${relayerUrl}: fast lane ${status.fastLane?.enabled ? `on, cap ${formatUnits(BigInt(status.fastLane.maxAmountWei), 18)} MRV` : "off"}`);
  log(`amount ${formatUnits(amount, 18)} MRV each way; depositor ${depositor.address}; Minerva locker ${pqKey.address}`);

  // Leg 1: remote -> Minerva.
  const held = await remoteClient.readContract({ address: remote.mrvToken, abi: erc20Abi, functionName: "balanceOf", args: [depositor.address] });
  if (held < amount) {
    log(`minting ${formatUnits(amount, 18)} test MRV to ${depositor.address}`);
    const mintHash = await remoteWallet.writeContract({ address: remote.mrvToken, abi: erc20Abi, functionName: "mint", args: [depositor.address, amount] });
    const mintReceipt = await remoteClient.waitForTransactionReceipt({ hash: mintHash });
    if (mintReceipt.status !== "success") throw new Error(`mint reverted: ${mintHash}`);
  }
  const approveHash = await remoteWallet.writeContract({ address: remote.mrvToken, abi: erc20Abi, functionName: "approve", args: [remote.depositAdapter, amount] });
  if ((await remoteClient.waitForTransactionReceipt({ hash: approveHash })).status !== "success") throw new Error(`approve reverted: ${approveHash}`);
  const depositHash = await remoteWallet.writeContract({ address: remote.depositAdapter, abi: adapterAbi, functionName: "bridgeToMinerva", args: [minervaRecipient, amount, deadline()] });
  const depositReceipt = await remoteClient.waitForTransactionReceipt({ hash: depositHash });
  const depositSeen = Date.now();
  if (depositReceipt.status !== "success") throw new Error(`deposit reverted: ${depositHash}`);
  const depositLog = (await remoteClient.getLogs({ address: remote.depositAdapter, event: depositEventFor(remote), fromBlock: depositReceipt.blockNumber, toBlock: depositReceipt.blockNumber })).find((entry) => entry.transactionHash === depositHash);
  if (!depositLog) throw new Error("deposit log not found");
  const depositMessageHash = depositLog.args.messageHash as Hex;
  const depositBlock = await remoteClient.getBlock({ blockNumber: depositReceipt.blockNumber });
  log(`${remote.name} deposit ${depositHash} in block ${depositReceipt.blockNumber} (message ${depositMessageHash})`);
  const inbound = await waitForRelease(relayerUrl, depositMessageHash, depositSeen, `${remote.name} -> Minerva`, timeoutSeconds);
  const inboundReceipt = inbound.record.destinationTxHash ? await minerva.waitForTransactionReceipt({ hash: inbound.record.destinationTxHash as Hex }) : null;
  const inboundBlock = inboundReceipt ? await minerva.getBlock({ blockNumber: inboundReceipt.blockNumber }) : null;
  log(`released on Minerva in ${inbound.record.destinationTxHash} after ${inbound.seconds.toFixed(1)} s (${inbound.record.lane ?? "unknown"} lane)`);

  // Leg 2: Minerva -> remote.
  const lockData = encodeFunctionData({ abi: nativeVaultAbi, functionName: "lockNativeMRVTo", args: [BigInt(remote.chainId), depositor.address, deadline()] });
  const lockSigned = signMinervaPQTxV1({
    chainId: config.minervaChainId,
    nonce: await minerva.getTransactionCount({ address: pqKey.address }),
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
  const lockSent = Date.now();
  const lockReceipt = await minerva.waitForTransactionReceipt({ hash: lockHash });
  const lockSeen = Date.now();
  if (lockReceipt.status !== "success") throw new Error(`lock reverted: ${lockHash}`);
  const lockLog = (await minerva.getLogs({ address: config.minervaNativeBridgeVault, event: minervaNativeLockedEvent, fromBlock: lockReceipt.blockNumber, toBlock: lockReceipt.blockNumber })).find((entry) => entry.transactionHash === lockHash);
  if (!lockLog) throw new Error("lock log not found");
  const lockMessageHash = lockLog.args.messageHash as Hex;
  const lockBlock = await minerva.getBlock({ blockNumber: lockReceipt.blockNumber });
  log(`Minerva lock ${lockHash} in block ${lockReceipt.blockNumber} (message ${lockMessageHash}); ${((lockSeen - lockSent) / 1000).toFixed(1)} s from send to block`);
  const outbound = await waitForRelease(relayerUrl, lockMessageHash, lockSeen, `Minerva -> ${remote.name}`, timeoutSeconds);
  const outboundReceipt = outbound.record.destinationTxHash ? await remoteClient.waitForTransactionReceipt({ hash: outbound.record.destinationTxHash as Hex }) : null;
  const outboundBlock = outboundReceipt ? await remoteClient.getBlock({ blockNumber: outboundReceipt.blockNumber }) : null;
  log(`released on ${remote.name} in ${outbound.record.destinationTxHash} after ${outbound.seconds.toFixed(1)} s (${outbound.record.lane ?? "unknown"} lane)`);

  const summary = {
    ranAt: new Date().toISOString(),
    relayerUrl,
    fastLane: status.fastLane ?? null,
    amountWei: amount.toString(),
    remoteToMinerva: {
      sourceTxHash: depositHash,
      sourceBlock: depositReceipt.blockNumber.toString(),
      messageHash: depositMessageHash,
      lane: inbound.record.lane ?? null,
      destinationTxHash: inbound.record.destinationTxHash ?? null,
      destinationBlock: inboundReceipt?.blockNumber.toString() ?? null,
      secondsUntilExecuted: Number(inbound.seconds.toFixed(1)),
      chainSecondsSourceToDestinationBlock: inboundBlock ? Number(inboundBlock.timestamp - depositBlock.timestamp) : null,
    },
    minervaToRemote: {
      sourceTxHash: lockHash,
      sourceBlock: lockReceipt.blockNumber.toString(),
      messageHash: lockMessageHash,
      lane: outbound.record.lane ?? null,
      destinationTxHash: outbound.record.destinationTxHash ?? null,
      destinationBlock: outboundReceipt?.blockNumber.toString() ?? null,
      secondsFromSendToSourceBlock: Number(((lockSeen - lockSent) / 1000).toFixed(1)),
      secondsUntilExecuted: Number(outbound.seconds.toFixed(1)),
      chainSecondsSourceToDestinationBlock: outboundBlock ? Number(outboundBlock.timestamp - lockBlock.timestamp) : null,
    },
  };
  const outDir = path.resolve("artifacts/e2e");
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, `fast-lane-${summary.ranAt.replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(outFile, `${JSON.stringify(summary, null, 2)}\n`);
  log(`summary written to ${outFile}`);
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((error) => {
  console.error(`[minerva-bridge-timing] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
