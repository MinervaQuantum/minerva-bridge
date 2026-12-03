"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { encodeFunctionData, formatUnits, parseEventLogs } from "viem";
import { useAccount, useChainId, usePublicClient, useReadContract, useSwitchChain, useWriteContract } from "wagmi";
import { ConnectButton } from "@rainbow-me/rainbowkit";
import { inboundDirection, outboundDirection } from "@minerva-bridge/bridge-config";
import { depositAdapterAbi, erc20Abi, nativeBridgeVaultAbi } from "@/lib/abis";
import { fetchBridgeConfig, type PublicBridgeConfig } from "@/lib/api";
import { LIVE_FAST_LANE, LIVE_MINERVA, LIVE_REMOTE } from "@/lib/deployments";
import { isEvmAddress, parseMrv, toMrv, truncate } from "@/lib/format";
import { minervaClient, useMinervaLedger, useRemoteLedger } from "@/lib/inventory";
import { useMinervaWallet } from "@/lib/minerva-wallet";
import { useStoredTransfers, type StoredTransfer } from "@/lib/transfers";

const DEADLINE_SECONDS = 2 * 60 * 60;
const MINERVA_GAS_RESERVE_WEI = 50_000_000_000_000_000n; // 0.05 MRV kept back for the lock transaction

function ChainTag({ kind }: { kind: "erc20" | "native" }) {
  return (
    <span className="br-tokentag">
      {kind === "erc20" ? (
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
          <rect x="1" y="1" width="14" height="14" rx="3" fill="none" stroke="var(--ink-2)" strokeWidth="1.5" />
          <path d="M4 11 L8 5 L12 11" fill="none" stroke="var(--ink)" strokeWidth="1.5" />
        </svg>
      ) : (
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="8" r="7" fill="none" stroke="var(--accent)" strokeWidth="1.5" />
          <path d="M4 11 L8 5 L12 11" fill="none" stroke="var(--ink)" strokeWidth="1.5" />
        </svg>
      )}
      {kind === "erc20" ? "MRV · ERC-20" : "MRV · native"}
    </span>
  );
}

export function TransferCard({ onTracked }: { onTracked: (id: string) => void }) {
  const { address: evmAddress, isConnected } = useAccount();
  const connectedChainId = useChainId();
  const { switchChain } = useSwitchChain();
  const minerva = useMinervaWallet();
  const { add, update } = useStoredTransfers();

  const [bridgeConfig, setBridgeConfig] = useState<PublicBridgeConfig | null>(null);
  useEffect(() => {
    const ac = new AbortController();
    fetchBridgeConfig(ac.signal).then((config) => config && setBridgeConfig(config));
    return () => ac.abort();
  }, []);

  // Contract addresses: the indexer's view when it is up, the deployment records otherwise.
  const published = bridgeConfig?.remoteChains?.find((chain) => chain.chainId === LIVE_REMOTE.chainId);
  const remote = useMemo(
    () => ({
      ...LIVE_REMOTE,
      mrvToken: published?.contracts.mrvToken ?? LIVE_REMOTE.mrvToken,
      depositAdapter: published?.contracts.depositAdapter ?? LIVE_REMOTE.depositAdapter,
      liquidityVault: published?.contracts.liquidityVault ?? LIVE_REMOTE.liquidityVault,
      guardianManager: published?.contracts.guardianManager ?? LIVE_REMOTE.guardianManager,
    }),
    [published],
  );
  const minervaVault = bridgeConfig?.minerva.nativeBridgeVault ?? LIVE_MINERVA.nativeBridgeVault;
  const minervaVerifier = bridgeConfig?.minerva.guardianVerifier ?? LIVE_MINERVA.guardianVerifier;

  const minervaLedger = useMinervaLedger(minervaVault, minervaVerifier);
  const remoteLedger = useRemoteLedger(remote);

  const [toMinerva, setToMinerva] = useState(true);
  const [amount, setAmount] = useState("");
  const [recipientOverride, setRecipientOverride] = useState<string | null>(null);
  const [busy, setBusy] = useState<null | "wallet" | "mining">(null);
  const [message, setMessage] = useState<{ tone: "ok" | "bad" | "muted"; text: string } | null>(null);

  const amountWei = parseMrv(amount);
  const feeBps = minervaLedger ? Number(minervaLedger.bridgeFeeBps) : (bridgeConfig?.fees.bridgeFeeBps ?? LIVE_MINERVA.bridgeFeeBps);
  const feeWei = (amountWei * BigInt(feeBps)) / 10_000n;
  const amountOutWei = amountWei - feeWei;
  const minWei = minervaLedger?.minBridgeAmount ?? BigInt(LIVE_MINERVA.minBridgeAmountWei);
  const maxWei = minervaLedger?.maxSingleTransfer ?? BigInt(LIVE_MINERVA.maxSingleTransferWei);
  const destinationInventory = toMinerva ? (minervaLedger ? minervaLedger.lp + minervaLedger.protocol : null) : remoteLedger ? remoteLedger.lp + remoteLedger.protocol : null;

  // The fast lane: releases up to the cap go out on block inclusion instead of waiting for full
  // finality. Settings come from the indexer when it is up, the build-time env otherwise.
  const fastLane = bridgeConfig?.finality.fastLane;
  const fastMaxWei = BigInt((fastLane ? fastLane.maxAmountWei : LIVE_FAST_LANE.maxAmountWei) || "0");
  const fastConfirmations = toMinerva ? (fastLane?.remoteConfirmations ?? LIVE_FAST_LANE.remoteConfirmations) : (fastLane?.minervaConfirmations ?? LIVE_FAST_LANE.minervaConfirmations);
  const fastSeconds = published?.finality.fastSeconds ? (toMinerva ? published.finality.fastSeconds.inbound : published.finality.fastSeconds.outbound) : LIVE_FAST_LANE.estimateSeconds;
  const fastLaneOpen = fastMaxWei > 0n;
  const isFast = fastLaneOpen && amountOutWei > 0n && amountOutWei <= fastMaxWei;
  const slowSeconds = toMinerva ? remote.expectedFinalitySeconds : LIVE_MINERVA.confirmations * LIVE_MINERVA.blockTimeSeconds;

  const defaultRecipient = toMinerva ? minerva.address ?? "" : evmAddress ?? "";
  const recipient = recipientOverride ?? defaultRecipient;

  // Balances on the source side.
  const erc20Balance = useReadContract({
    address: remote.mrvToken,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: evmAddress ? [evmAddress] : undefined,
    chainId: remote.chainId,
    query: { enabled: Boolean(evmAddress) && toMinerva, refetchInterval: 20_000 },
  });
  const allowance = useReadContract({
    address: remote.mrvToken,
    abi: erc20Abi,
    functionName: "allowance",
    args: evmAddress ? [evmAddress, remote.depositAdapter] : undefined,
    chainId: remote.chainId,
    query: { enabled: Boolean(evmAddress) && toMinerva },
  });
  const [minervaBalance, setMinervaBalance] = useState<bigint | null>(null);
  useEffect(() => {
    if (!minerva.address) {
      setMinervaBalance(null);
      return;
    }
    let alive = true;
    const load = () => minervaClient.getBalance({ address: minerva.address! }).then((b) => alive && setMinervaBalance(b)).catch(() => alive && setMinervaBalance(null));
    load();
    const timer = window.setInterval(load, 20_000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [minerva.address, busy]);

  const sourceBalance: bigint | null = toMinerva ? ((erc20Balance.data as bigint | undefined) ?? null) : minervaBalance;
  const needsApproval = toMinerva && amountWei > 0n && ((allowance.data as bigint | undefined) ?? 0n) < amountWei;

  const setFraction = (num: bigint, den: bigint) => {
    if (sourceBalance === null) return;
    const base = toMinerva ? sourceBalance : sourceBalance > MINERVA_GAS_RESERVE_WEI ? sourceBalance - MINERVA_GAS_RESERVE_WEI : 0n;
    const value = (base * num) / den;
    setAmount(formatUnits(value, 18).replace(/\.?0+$/, "") || "0");
  };

  const validation = useMemo(() => {
    if (amountWei <= 0n) return { ok: false, msg: "" };
    if (amountWei < minWei) return { ok: false, msg: `The minimum is ${toMrv(minWei)} MRV.` };
    if (amountWei > maxWei) return { ok: false, msg: `The maximum per transfer is ${toMrv(maxWei)} MRV.` };
    if (sourceBalance !== null && amountWei > sourceBalance) return { ok: false, msg: "That is more than the connected wallet holds." };
    if (destinationInventory !== null && amountOutWei > destinationInventory) {
      return { ok: false, msg: `${toMinerva ? "Minerva" : remote.name} holds ${toMrv(destinationInventory)} MRV of inventory; the release would exceed it.` };
    }
    if (!recipient) return { ok: false, msg: toMinerva ? "Connect Minerva Wallet or enter a Minerva address to receive." : `Connect a ${remote.name} wallet or enter an address to receive.` };
    if (!isEvmAddress(recipient)) return { ok: false, msg: "The recipient is not a valid address." };
    return { ok: true, msg: "" };
  }, [amountWei, minWei, maxWei, sourceBalance, destinationInventory, amountOutWei, toMinerva, remote.name, recipient]);

  const remoteClient = usePublicClient({ chainId: remote.chainId });
  const { writeContractAsync } = useWriteContract();

  const recordTransfer = useCallback(
    (partial: Omit<StoredTransfer, "id" | "createdAt" | "amountInWei" | "amountOutWei" | "feeWei" | "recipient" | "finality" | "direction" | "sourceChainId" | "destinationChainId" | "sourceChainName" | "destinationChainName">) => {
      const id = `${partial.sourceTxHash}`;
      const transfer: StoredTransfer = {
        id,
        createdAt: Date.now(),
        direction: toMinerva ? inboundDirection(remote) : outboundDirection(remote),
        sourceChainId: toMinerva ? remote.chainId : LIVE_MINERVA.chainId,
        destinationChainId: toMinerva ? LIVE_MINERVA.chainId : remote.chainId,
        sourceChainName: toMinerva ? remote.name : LIVE_MINERVA.name,
        destinationChainName: toMinerva ? LIVE_MINERVA.name : remote.name,
        recipient: recipient as `0x${string}`,
        amountInWei: amountWei.toString(),
        amountOutWei: amountOutWei.toString(),
        feeWei: feeWei.toString(),
        finality: isFast
          ? { kind: "confirmations", confirmations: fastConfirmations, expectedSeconds: fastSeconds, blockTimeSeconds: toMinerva ? remote.blockTimeSeconds : LIVE_MINERVA.blockTimeSeconds, lane: "fast" }
          : toMinerva
            ? { kind: "finalized-tag", confirmations: 64, expectedSeconds: remote.expectedFinalitySeconds, blockTimeSeconds: remote.blockTimeSeconds, lane: "final" }
            : { kind: "confirmations", confirmations: LIVE_MINERVA.confirmations, expectedSeconds: LIVE_MINERVA.confirmations * LIVE_MINERVA.blockTimeSeconds, blockTimeSeconds: LIVE_MINERVA.blockTimeSeconds, lane: "final" },
        ...partial,
      };
      add(transfer);
      onTracked(id);
      return id;
    },
    [add, onTracked, toMinerva, remote, recipient, amountWei, amountOutWei, feeWei, isFast, fastConfirmations, fastSeconds],
  );

  const depositOnRemote = useCallback(async () => {
    if (!evmAddress || !remoteClient || !validation.ok) return;
    if (connectedChainId !== remote.chainId) {
      switchChain?.({ chainId: remote.chainId });
      return;
    }
    setMessage(null);
    try {
      if (needsApproval) {
        setBusy("wallet");
        const hash = await writeContractAsync({ address: remote.mrvToken, abi: erc20Abi, functionName: "approve", args: [remote.depositAdapter, amountWei], chainId: remote.chainId });
        setBusy("mining");
        await remoteClient.waitForTransactionReceipt({ hash });
        await allowance.refetch();
        setMessage({ tone: "muted", text: "Approval confirmed. Send the deposit when you are ready." });
        return;
      }
      setBusy("wallet");
      const deadline = BigInt(Math.floor(Date.now() / 1000) + DEADLINE_SECONDS);
      const hash = await writeContractAsync({
        address: remote.depositAdapter,
        abi: depositAdapterAbi,
        functionName: "bridgeToMinerva",
        args: [recipient as `0x${string}`, amountWei, deadline],
        chainId: remote.chainId,
      });
      setBusy("mining");
      const id = recordTransfer({ sourceTxHash: hash, sender: evmAddress, sourceExplorerUrl: `${remote.explorerUrl}/tx/${hash}`, destinationExplorerUrl: LIVE_MINERVA.explorerUrl });
      const receipt = await remoteClient.waitForTransactionReceipt({ hash });
      const logs = parseEventLogs({ abi: depositAdapterAbi, logs: receipt.logs, eventName: "MRVBridgeDeposit" });
      const log = logs.find((entry) => entry.transactionHash === hash) ?? logs[0];
      update(id, { messageHash: log?.args.messageHash as `0x${string}` | undefined, sourceBlockNumber: Number(receipt.blockNumber) });
      setAmount("");
      setMessage({
        tone: "ok",
        text: isFast
          ? `Deposit confirmed in block ${receipt.blockNumber.toLocaleString()}. The relayer releases on Minerva within about ${fastSeconds} seconds; nothing more is needed from you.`
          : `Deposit confirmed in block ${receipt.blockNumber.toLocaleString()}. The release on Minerva follows finality; nothing more is needed from you.`,
      });
    } catch (error) {
      setMessage({ tone: "bad", text: error instanceof Error ? shortError(error.message) : "The wallet did not complete the transaction." });
    } finally {
      setBusy(null);
    }
  }, [evmAddress, remoteClient, validation.ok, connectedChainId, remote, switchChain, needsApproval, writeContractAsync, amountWei, allowance, recipient, recordTransfer, update, isFast, fastSeconds]);

  const lockOnMinerva = useCallback(async () => {
    if (!minerva.installed) {
      void minerva.connect();
      return;
    }
    if (!minerva.address) {
      await minerva.connect();
      return;
    }
    if (!validation.ok) return;
    setMessage(null);
    try {
      setBusy("wallet");
      await minerva.ensureChain(LIVE_MINERVA.chainId);
      const deadline = BigInt(Math.floor(Date.now() / 1000) + DEADLINE_SECONDS);
      const data = encodeFunctionData({ abi: nativeBridgeVaultAbi, functionName: "lockNativeMRVTo", args: [BigInt(remote.chainId), recipient as `0x${string}`, deadline] });
      const hash = await minerva.sendTransaction({ to: minervaVault, value: amountWei, data });
      setBusy("mining");
      const id = recordTransfer({ sourceTxHash: hash, sender: minerva.address, sourceExplorerUrl: `${LIVE_MINERVA.explorerUrl}/tx/${hash}`, destinationExplorerUrl: remote.explorerUrl });
      const receipt = await minervaClient.waitForTransactionReceipt({ hash });
      const logs = parseEventLogs({ abi: nativeBridgeVaultAbi, logs: receipt.logs, eventName: "NativeMRVLocked" });
      const log = logs.find((entry) => entry.transactionHash === hash) ?? logs[0];
      update(id, { messageHash: log?.args.messageHash as `0x${string}` | undefined, sourceBlockNumber: Number(receipt.blockNumber) });
      setAmount("");
      setMessage({
        tone: "ok",
        text: isFast
          ? `Lock confirmed in Minerva block ${receipt.blockNumber.toLocaleString()}. The relayer releases on ${remote.name} within about ${fastSeconds} seconds.`
          : `Lock confirmed in Minerva block ${receipt.blockNumber.toLocaleString()}. The release on ${remote.name} follows ${LIVE_MINERVA.confirmations} confirmations.`,
      });
    } catch (error) {
      setMessage({ tone: "bad", text: error instanceof Error ? shortError(error.message) : "Minerva Wallet did not complete the transaction." });
    } finally {
      setBusy(null);
    }
  }, [minerva, validation.ok, remote, recipient, minervaVault, amountWei, recordTransfer, update, isFast, fastSeconds]);

  const sourceName = toMinerva ? remote.name : LIVE_MINERVA.name;
  const destinationName = toMinerva ? LIVE_MINERVA.name : remote.name;
  const amountLabel = amountWei > 0n ? `${toMrv(amountWei)} MRV` : "MRV";
  const actionLabel = busy === "wallet" ? "Confirm in your wallet…" : busy === "mining" ? "Waiting for the transaction…" : toMinerva ? (needsApproval ? `Approve ${amountLabel}` : `Deposit ${amountLabel} on ${remote.name}`) : `Lock ${amountLabel} on Minerva`;

  return (
    <section aria-labelledby="transfer-heading" className="br-panel br-stack-20">
      <div className="br-row-between">
        <h2 id="transfer-heading" className="br-h2">
          Transfer
        </h2>
        <span className="br-step-detail">Fee {(feeBps / 100).toFixed(2)}% · inventory read on-chain</span>
      </div>

      <div className="br-stack-10">
        <div className="br-field">
          <div className="br-field-head">
            <label htmlFor="amount-in">From · {sourceName}</label>
            <span>
              Balance <span className="mono dim">{sourceBalance === null ? "—" : `${toMrv(sourceBalance)} MRV`}</span>
            </span>
          </div>
          <div className="br-field-row">
            <input id="amount-in" className="mono br-amount" type="text" inputMode="decimal" placeholder="0" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label="Amount to bridge" />
            <ChainTag kind={toMinerva ? "erc20" : "native"} />
          </div>
          <div className="br-chips">
            <button type="button" className="br-chip" onClick={() => setFraction(1n, 4n)} disabled={sourceBalance === null}>
              25%
            </button>
            <button type="button" className="br-chip" onClick={() => setFraction(1n, 2n)} disabled={sourceBalance === null}>
              50%
            </button>
            <button type="button" className="br-chip" onClick={() => setFraction(1n, 1n)} disabled={sourceBalance === null}>
              Max
            </button>
          </div>
        </div>

        <div className="br-swap">
          <button
            type="button"
            aria-label="Swap direction"
            onClick={() => {
              setToMinerva((v) => !v);
              setRecipientOverride(null);
              setMessage(null);
            }}
          >
            <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
              <path d="M5 3 V15 M5 15 L2 12 M5 15 L8 12 M13 15 V3 M13 3 L10 6 M13 3 L16 6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        </div>

        <div className="br-field">
          <div className="br-field-head">
            <span>To · {destinationName}</span>
            <span>
              Destination inventory <span className="mono dim">{destinationInventory === null ? "—" : `${toMrv(destinationInventory)} MRV`}</span>
            </span>
          </div>
          <div className="br-field-row">
            <span className="mono br-amount" aria-live="polite">
              {amountWei > 0n ? toMrv(amountOutWei) : "0"}
            </span>
            <ChainTag kind={toMinerva ? "native" : "erc20"} />
          </div>
          <div className="br-field-head">
            {recipientOverride === null ? (
              <span>
                Recipient{" "}
                {recipient ? (
                  <>
                    <span className="mono dim">{truncate(recipient, 6, 4)}</span> · {toMinerva ? "your Minerva Wallet" : `your ${remote.name} wallet`}
                  </>
                ) : (
                  <span className="dim">{toMinerva ? "connect Minerva Wallet to fill" : `connect a ${remote.name} wallet to fill`}</span>
                )}
              </span>
            ) : (
              <input className="mono br-recipient" value={recipientOverride} onChange={(e) => setRecipientOverride(e.target.value)} placeholder={`0x… address on ${destinationName}`} aria-label="Recipient address" />
            )}
            <button type="button" className="br-link" onClick={() => setRecipientOverride(recipientOverride === null ? recipient : null)}>
              {recipientOverride === null ? "Change" : "Use my wallet"}
            </button>
          </div>
        </div>
      </div>

      <dl className="br-quote">
        <dt>Bridge fee</dt>
        <dd className="mono">
          {amountWei > 0n ? `${toMrv(feeWei)} MRV` : "—"} <span className="dim">({(feeBps / 100).toFixed(2)}%)</span>
        </dd>
        <dt>Time to receive</dt>
        <dd>
          {isFast || (fastLaneOpen && amountWei === 0n) ? (
            <>
              about {fastSeconds} s <span className="dim">· instant lane for releases up to {toMrv(fastMaxWei, 0)} MRV</span>
            </>
          ) : (
            <>
              about {Math.max(1, Math.round(slowSeconds / 60))} min{" "}
              <span className="dim">
                {toMinerva ? "· waits for the rollup's finalized tag" : `· ${LIVE_MINERVA.confirmations} Minerva confirmations`}
                {fastLaneOpen ? ` · up to ${toMrv(fastMaxWei, 0)} MRV would be instant` : ""}
              </span>
            </>
          )}
        </dd>
        <dt>Limits</dt>
        <dd className="mono">
          min {toMrv(minWei)} · max {toMrv(maxWei)} · daily cap {toMrv(minervaLedger?.dailyCap ?? BigInt(LIVE_MINERVA.dailyTransferCapWei))}
        </dd>
        <dt>If it cannot complete</dt>
        <dd>refund to the sender from escrow after guardians attest the cancellation; never on a timer</dd>
      </dl>

      {validation.msg ? <p className="br-note warn">{validation.msg}</p> : null}
      {message ? <p className={`br-note ${message.tone}`}>{message.text}</p> : null}
      {minerva.error && !toMinerva ? <p className="br-note bad">{minerva.error}</p> : null}

      {toMinerva ? (
        <ConnectButton.Custom>
          {({ account, chain, openConnectModal, mounted }) => {
            if (!mounted || !account || !chain || !isConnected) {
              return (
                <button type="button" className="br-primary" onClick={openConnectModal}>
                  Connect a {remote.name} wallet
                </button>
              );
            }
            if (connectedChainId !== remote.chainId) {
              return (
                <button type="button" className="br-primary" onClick={() => switchChain?.({ chainId: remote.chainId })}>
                  Switch to {remote.name}
                </button>
              );
            }
            return (
              <button type="button" className="br-primary" disabled={!validation.ok || busy !== null} onClick={depositOnRemote}>
                {actionLabel}
              </button>
            );
          }}
        </ConnectButton.Custom>
      ) : (
        <button type="button" className="br-primary" disabled={Boolean(minerva.address) && (!validation.ok || busy !== null)} onClick={lockOnMinerva}>
          {!minerva.installed ? "Install Minerva Wallet" : minerva.connecting ? "Connecting…" : !minerva.address ? "Connect Minerva Wallet" : actionLabel}
        </button>
      )}
      <p className="br-step-detail br-center">
        {toMinerva ? (needsApproval ? "Two wallet confirmations: approve, then deposit." : "One wallet confirmation. The release on Minerva needs nothing from you.") : "Signed in Minerva Wallet with a post-quantum key. The release needs nothing more from you."}
      </p>
    </section>
  );
}

function shortError(text: string): string {
  const firstLine = text.split("\n")[0];
  return firstLine.length > 180 ? `${firstLine.slice(0, 177)}…` : firstLine;
}
