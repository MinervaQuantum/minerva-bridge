"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { BaseError, ContractFunctionRevertedError, encodeFunctionData, formatUnits, parseEventLogs } from "viem";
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
import { classifyRecipient, type RecipientFacts, type RecipientVerdict } from "@/lib/recipientGuard";
import { referralDataSuffix, useReferral, withReferral } from "@/lib/referral";

const DEADLINE_SECONDS = 6 * 60 * 60;
const MINERVA_GAS_RESERVE_WEI = 50_000_000_000_000_000n; // 0.05 MRV kept back for the lock transaction

function MinervaMark({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 22 22" aria-hidden="true">
      <circle cx="11" cy="11" r="9.5" fill="var(--surface)" stroke="var(--accent)" strokeWidth="1.5" />
      <path d="M6 15 L11 6 L16 15" fill="none" stroke="var(--ink)" strokeWidth="1.5" />
    </svg>
  );
}

/** Remote chain mark: a neutral disc with the chain's initial (no third-party logo is bundled). */
function RemoteMark({ name }: { name: string }) {
  return <span className="bx-disc" style={{ background: "#2f9d6a" }}>{name.trim().charAt(0).toUpperCase() || "R"}</span>;
}

function AssetPill({ kind, remoteName }: { kind: "erc20" | "native"; remoteName: string }) {
  return (
    <span className="bx-asset">
      <span className="bx-logo">
        {kind === "erc20" ? (
          <>
            <MinervaMark />
            <span className="bx-logo-badge" title={remoteName}>
              <span className="bx-disc" style={{ background: "#2f9d6a", fontSize: 8 }}>{remoteName.trim().charAt(0).toUpperCase() || "R"}</span>
            </span>
          </>
        ) : (
          <MinervaMark />
        )}
      </span>
      <span className="bx-asset-text">
        <b>MRV</b>
        <span>{kind === "erc20" ? `${remoteName} · ERC-20` : "Minerva · native"}</span>
      </span>
    </span>
  );
}

export function TransferCard({ onTracked }: { onTracked: (id: string) => void }) {
  const { address: evmAddress, isConnected } = useAccount();
  const connectedChainId = useChainId();
  const { switchChain } = useSwitchChain();
  const minerva = useMinervaWallet();
  const { referrer, clear: clearReferral } = useReferral();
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
  // Both vaults apply the minimum to the amount after the fee (AmountTooSmall otherwise), so the
  // smallest amount a wallet can send is the minimum grossed up by the fee, rounded up.
  const minSendWei = feeBps < 10_000 ? (minWei * 10_000n + BigInt(10_000 - feeBps) - 1n) / BigInt(10_000 - feeBps) : minWei;
  const destinationInventory = toMinerva ? (minervaLedger ? minervaLedger.lp + minervaLedger.protocol : null) : remoteLedger ? remoteLedger.lp + remoteLedger.protocol : null;

  // The fast lane: releases up to the cap go out on block inclusion instead of waiting for full
  // finality. Settings come from the indexer when it is up, the build-time env otherwise.
  const fastLane = bridgeConfig?.finality.fastLane;
  const fastMaxWei = BigInt((fastLane ? fastLane.maxAmountWei : LIVE_FAST_LANE.maxAmountWei) || "0");
  const fastConfirmations = toMinerva ? (fastLane?.remoteConfirmations ?? LIVE_FAST_LANE.remoteConfirmations) : (fastLane?.minervaConfirmations ?? LIVE_FAST_LANE.minervaConfirmations);
  const fastSeconds = published?.finality.fastSeconds ? (toMinerva ? published.finality.fastSeconds.inbound : published.finality.fastSeconds.outbound) : LIVE_FAST_LANE.estimateSeconds;
  // Full Minerva finality as the services report it; the build-time value only when they are down.
  const minervaConfirmations = bridgeConfig?.finality.minervaConfirmations ?? LIVE_MINERVA.confirmations;
  // The outbound lane closes on its own when its block count is not below full finality.
  const fastLaneOpen = fastMaxWei > 0n && (toMinerva || (fastLane?.minervaOutbound ?? fastConfirmations < minervaConfirmations));
  const isFast = fastLaneOpen && amountOutWei > 0n && amountOutWei <= fastMaxWei;
  const slowSeconds = toMinerva ? remote.expectedFinalitySeconds : minervaConfirmations * LIVE_MINERVA.blockTimeSeconds;

  const defaultRecipient = toMinerva ? minerva.address ?? "" : evmAddress ?? "";
  const recipient = recipientOverride ?? defaultRecipient;

  // Balances on both sides: the connected wallet on the source chain, the recipient on the
  // destination chain (the recipient may be a typed-in address rather than a connected wallet).
  const recipientAddress = isEvmAddress(recipient) ? (recipient as `0x${string}`) : undefined;
  const erc20Holder = toMinerva ? evmAddress : recipientAddress;
  const erc20Balance = useReadContract({
    address: remote.mrvToken,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: erc20Holder ? [erc20Holder] : undefined,
    chainId: remote.chainId,
    query: { enabled: Boolean(erc20Holder), refetchInterval: 20_000 },
  });
  const allowance = useReadContract({
    address: remote.mrvToken,
    abi: erc20Abi,
    functionName: "allowance",
    args: evmAddress ? [evmAddress, remote.depositAdapter] : undefined,
    chainId: remote.chainId,
    query: { enabled: Boolean(evmAddress) && toMinerva },
  });
  const minervaHolder = toMinerva ? recipientAddress : minerva.address ?? undefined;
  const [minervaBalance, setMinervaBalance] = useState<bigint | null>(null);
  useEffect(() => {
    if (!minervaHolder) {
      setMinervaBalance(null);
      return;
    }
    let alive = true;
    const load = () => minervaClient.getBalance({ address: minervaHolder }).then((b) => alive && setMinervaBalance(b)).catch(() => alive && setMinervaBalance(null));
    load();
    const timer = window.setInterval(load, 20_000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [minervaHolder, busy]);

  const erc20Held = (erc20Balance.data as bigint | undefined) ?? null;
  const sourceBalance: bigint | null = toMinerva ? erc20Held : minervaBalance;
  const destinationBalance: bigint | null = toMinerva ? minervaBalance : erc20Held;
  const needsApproval = toMinerva && amountWei > 0n && ((allowance.data as bigint | undefined) ?? 0n) < amountWei;

  const setFraction = (num: bigint, den: bigint) => {
    if (sourceBalance === null) return;
    const base = toMinerva ? sourceBalance : sourceBalance > MINERVA_GAS_RESERVE_WEI ? sourceBalance - MINERVA_GAS_RESERVE_WEI : 0n;
    const value = (base * num) / den;
    setAmount(formatUnits(value, 18).replace(/\.?0+$/, "") || "0");
  };

  // Recipient guard: read what both chains know about a typed-in recipient, and refuse one that
  // could never spend what it receives (see lib/recipientGuard.ts).
  const remoteGuardClient = usePublicClient({ chainId: remote.chainId });
  const [recipientFacts, setRecipientFacts] = useState<{ address: string; facts: RecipientFacts } | null>(null);
  const [recipientConfirmed, setRecipientConfirmed] = useState<string | null>(null);
  const recipientIsConnected = toMinerva
    ? Boolean(minerva.address && recipient.toLowerCase() === minerva.address.toLowerCase())
    : Boolean(evmAddress && recipient.toLowerCase() === evmAddress.toLowerCase());
  useEffect(() => {
    if (!isEvmAddress(recipient) || recipientIsConnected) return;
    let cancelled = false;
    const address = recipient as `0x${string}`;
    const timer = setTimeout(async () => {
      // A failed read stays unknown (undefined). It is kept apart from "no code": viem's getCode
      // returns undefined for an address without bytecode.
      type Read<T> = { ok: true; value: T } | { ok: false };
      const read = <T,>(p: Promise<T> | undefined): Promise<Read<T>> =>
        p ? p.then((value) => ({ ok: true as const, value }), () => ({ ok: false as const })) : Promise.resolve({ ok: false as const });
      const [remoteCode, remoteNonce, minervaCode, minervaNonce, control] = await Promise.all([
        read(remoteGuardClient?.getCode({ address })),
        read(remoteGuardClient?.getTransactionCount({ address })),
        read(minervaClient.getCode({ address })),
        read(minervaClient.getTransactionCount({ address })),
        read(minervaClient.request({ method: "minerva_getAccountControl" as never, params: [address] as never }) as Promise<{ exists?: boolean } | null>),
      ]);
      if (cancelled) return;
      const hasCode = (r: Read<string | undefined>) => (r.ok ? Boolean(r.value && r.value !== "0x") : undefined);
      setRecipientFacts({
        address: address.toLowerCase(),
        facts: {
          remoteHasCode: hasCode(remoteCode),
          remoteNonce: remoteNonce.ok ? BigInt(remoteNonce.value) : undefined,
          minervaHasCode: hasCode(minervaCode),
          minervaNonce: minervaNonce.ok ? BigInt(minervaNonce.value) : undefined,
          minervaControlRecord: control.ok ? Boolean(control.value?.exists) : undefined,
        },
      });
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [recipient, recipientIsConnected, remoteGuardClient]);
  const recipientVerdict: RecipientVerdict | "checking" | null = useMemo(() => {
    if (!isEvmAddress(recipient)) return null;
    if (recipientIsConnected) return { status: "ok" };
    if (!recipientFacts || recipientFacts.address !== recipient.toLowerCase()) return "checking";
    return classifyRecipient(
      {
        direction: toMinerva ? "toMinerva" : "toRemote",
        recipient,
        remoteName: remote.name,
        minervaAddress: minerva.address,
        remoteAddress: evmAddress,
        knownContracts: [remote.mrvToken, remote.depositAdapter, remote.liquidityVault, remote.guardianManager, minervaVault, minervaVerifier].filter(Boolean) as string[],
      },
      recipientFacts.facts,
    );
  }, [recipient, recipientIsConnected, recipientFacts, toMinerva, remote, minerva.address, evmAddress, minervaVault, minervaVerifier]);
  const recipientNeedsConfirm = recipientVerdict !== null && recipientVerdict !== "checking" && recipientVerdict.status === "confirm";
  const recipientOk =
    recipientVerdict !== null &&
    recipientVerdict !== "checking" &&
    (recipientVerdict.status === "ok" || (recipientVerdict.status === "confirm" && recipientConfirmed === `${toMinerva}:${recipient.toLowerCase()}`));

  const validation = useMemo(() => {
    if (amountWei <= 0n) return { ok: false, msg: "" };
    if (amountOutWei < minWei) {
      return { ok: false, msg: `The minimum is ${toMrv(minWei)} MRV after the ${(feeBps / 100).toFixed(2)}% fee: send at least ${toMrv(minSendWei, 6)} MRV.` };
    }
    if (amountWei > maxWei) return { ok: false, msg: `The maximum per transfer is ${toMrv(maxWei)} MRV.` };
    if (sourceBalance !== null && amountWei > sourceBalance) return { ok: false, msg: "That is more than the connected wallet holds." };
    if (destinationInventory !== null && amountOutWei > destinationInventory) {
      return { ok: false, msg: `${toMinerva ? "Minerva" : remote.name} holds ${toMrv(destinationInventory)} MRV of inventory; the release would exceed it.` };
    }
    if (!recipient) return { ok: false, msg: toMinerva ? "Connect Minerva Wallet or enter a Minerva address to receive." : `Connect a ${remote.name} wallet or enter an address to receive.` };
    if (!isEvmAddress(recipient)) return { ok: false, msg: "The recipient is not a valid address." };
    if (recipientVerdict === "checking") return { ok: false, msg: "Checking the recipient on both chains…" };
    if (recipientVerdict && recipientVerdict.status === "block") return { ok: false, msg: recipientVerdict.reason };
    if (!recipientOk) return { ok: false, msg: "" };
    return { ok: true, msg: "" };
  }, [amountWei, minWei, minSendWei, maxWei, feeBps, sourceBalance, destinationInventory, amountOutWei, toMinerva, remote.name, recipient, recipientVerdict, recipientOk]);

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
      const args = [recipient as `0x${string}`, amountWei, deadline] as const;
      const dataSuffix = referralDataSuffix(referrer, [evmAddress, recipient]);
      // Dry-run the deposit first: a revert here costs nothing, the same revert after the wallet
      // confirmation costs gas and leaves a failed transaction behind.
      try {
        await remoteClient.simulateContract({ address: remote.depositAdapter, abi: depositAdapterAbi, functionName: "bridgeToMinerva", args, account: evmAddress, dataSuffix });
      } catch (error) {
        setMessage({ tone: "bad", text: explainRevert(error, `${remote.name} rejected the deposit`) });
        return;
      }
      const hash = await writeContractAsync({
        address: remote.depositAdapter,
        abi: depositAdapterAbi,
        functionName: "bridgeToMinerva",
        args,
        chainId: remote.chainId,
        dataSuffix,
      });
      setBusy("mining");
      const id = recordTransfer({ sourceTxHash: hash, sender: evmAddress, sourceExplorerUrl: `${remote.explorerUrl}/tx/${hash}`, destinationExplorerUrl: LIVE_MINERVA.explorerUrl });
      const receipt = await remoteClient.waitForTransactionReceipt({ hash });
      const logs = parseEventLogs({ abi: depositAdapterAbi, logs: receipt.logs, eventName: "MRVBridgeDeposit" });
      const log = logs.find((entry) => entry.transactionHash === hash) ?? logs[0];
      if (receipt.status !== "success" || !log) {
        const failure = `The deposit transaction reverted on ${remote.name} in block ${receipt.blockNumber.toLocaleString()}. Nothing was escrowed; only gas was spent.`;
        update(id, { sourceBlockNumber: Number(receipt.blockNumber), failure });
        setMessage({ tone: "bad", text: failure });
        return;
      }
      update(id, { messageHash: log.args.messageHash as `0x${string}`, sourceBlockNumber: Number(receipt.blockNumber) });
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
  }, [evmAddress, remoteClient, validation.ok, connectedChainId, remote, switchChain, needsApproval, writeContractAsync, amountWei, allowance, recipient, recordTransfer, update, isFast, fastSeconds, referrer]);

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
      const data = withReferral(
        encodeFunctionData({ abi: nativeBridgeVaultAbi, functionName: "lockNativeMRVTo", args: [BigInt(remote.chainId), recipient as `0x${string}`, deadline] }),
        referrer,
        [minerva.address, recipient],
      );
      const hash = await minerva.sendTransaction({ to: minervaVault, value: amountWei, data });
      setBusy("mining");
      const id = recordTransfer({ sourceTxHash: hash, sender: minerva.address, sourceExplorerUrl: `${LIVE_MINERVA.explorerUrl}/tx/${hash}`, destinationExplorerUrl: remote.explorerUrl });
      const receipt = await minervaClient.waitForTransactionReceipt({ hash });
      const logs = parseEventLogs({ abi: nativeBridgeVaultAbi, logs: receipt.logs, eventName: "NativeMRVLocked" });
      const log = logs.find((entry) => entry.transactionHash === hash) ?? logs[0];
      if (receipt.status !== "success" || !log) {
        const failure = `The lock transaction reverted on Minerva in block ${receipt.blockNumber.toLocaleString()}. Nothing was escrowed; only gas was spent.`;
        update(id, { sourceBlockNumber: Number(receipt.blockNumber), failure });
        setMessage({ tone: "bad", text: failure });
        return;
      }
      update(id, { messageHash: log.args.messageHash as `0x${string}`, sourceBlockNumber: Number(receipt.blockNumber) });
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
  }, [minerva, validation.ok, remote, recipient, minervaVault, amountWei, recordTransfer, update, isFast, fastSeconds, referrer]);

  // The referral shown is the one that will be sent: none for a self-referral.
  const sender = toMinerva ? evmAddress : minerva.address;
  const activeReferrer =
    referrer && ![sender, recipient].some((a) => a && a.toLowerCase() === referrer.toLowerCase()) ? referrer : null;

  const sourceName = toMinerva ? remote.name : LIVE_MINERVA.name;
  const destinationName = toMinerva ? LIVE_MINERVA.name : remote.name;
  const amountLabel = `${toMrv(amountWei)} MRV`;
  const actionLabel =
    busy === "wallet" ? "Confirm in your wallet…" : busy === "mining" ? "Waiting for the transaction…" : amountWei <= 0n ? "Enter an amount" : needsApproval ? `Approve ${amountLabel}` : `Bridge ${amountLabel}`;
  const guardianText = minervaLedger ? `${minervaLedger.threshold} of ${minervaLedger.guardians}` : `${LIVE_MINERVA.threshold} of ${LIVE_MINERVA.guardians}`;
  const destinationDry = destinationInventory !== null && destinationInventory === 0n;

  return (
    <section aria-labelledby="transfer-heading" className="bx-card">
      <div className="bx-card-head">
        <h1 id="transfer-heading">Bridge</h1>
        <span className="br-step-detail">
          {remote.name} ↔ {LIVE_MINERVA.name}
        </span>
      </div>

      <div className="bx-block">
        <div className="bx-block-row">
          <label htmlFor="amount-in">From · {sourceName}</label>
          <span>
            Balance <span className="mono" style={{ color: "var(--ink-2)" }}>{sourceBalance === null ? "—" : toMrv(sourceBalance)}</span>
            <button type="button" className="bx-max" onClick={() => setFraction(1n, 1n)} disabled={sourceBalance === null}>
              Max
            </button>
          </span>
        </div>
        <div className="bx-block-main">
          <AssetPill kind={toMinerva ? "erc20" : "native"} remoteName={remote.name} />
          <input id="amount-in" className="mono bx-amount" type="text" inputMode="decimal" placeholder="0" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label="Amount to bridge" />
        </div>
        <div className="bx-block-row">
          <span>{toMinerva ? `ERC-20 · chain ${remote.chainId}` : `native · chain ${LIVE_MINERVA.chainId}`}</span>
          {!toMinerva ? <span>0.05 MRV kept for gas</span> : null}
        </div>
      </div>

      <div className="bx-swaprow">
        <button
          type="button"
          className="bx-swap"
          aria-label="Swap direction"
          onClick={() => {
            setToMinerva((v) => !v);
            setRecipientOverride(null);
            setMessage(null);
          }}
        >
          <svg width="16" height="16" viewBox="0 0 18 18" aria-hidden="true">
            <path d="M9 3 V15 M9 15 L5 11 M9 15 L13 11" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      </div>

      <div className="bx-block">
        <div className="bx-block-row">
          <span>To · {destinationName}</span>
          <span>
            Balance <span className="mono" style={{ color: "var(--ink-2)" }}>{destinationBalance === null ? "—" : toMrv(destinationBalance)}</span>
          </span>
        </div>
        <div className="bx-block-main">
          <AssetPill kind={toMinerva ? "native" : "erc20"} remoteName={remote.name} />
          <span className={`mono bx-amount ${amountWei > 0n ? "" : "empty"}`} aria-live="polite">
            {amountWei > 0n ? toMrv(amountOutWei) : "0"}
          </span>
        </div>
        <div className="bx-block-row">
          {recipientOverride === null ? (
            <span>
              {recipient ? "Receive to " : "Recipient · "}
              {recipient ? (
                <>
                  <span className="mono" style={{ color: "var(--ink-2)" }}>
                    {truncate(recipient, 6, 4)}
                  </span>{" "}
                  · {toMinerva ? "Minerva Wallet" : `your ${remote.name} wallet`}
                </>
              ) : (
                <span className="dim">{toMinerva ? "connect Minerva Wallet to fill" : `connect a ${remote.name} wallet to fill`}</span>
              )}
            </span>
          ) : (
            <input className="mono bx-recipient" value={recipientOverride} onChange={(e) => setRecipientOverride(e.target.value)} placeholder={`0x… address on ${destinationName}`} aria-label="Recipient address" />
          )}
          <button type="button" className="br-link" onClick={() => setRecipientOverride(recipientOverride === null ? recipient : null)}>
            {recipientOverride === null ? "Change" : "Use my wallet"}
          </button>
        </div>
        {recipientNeedsConfirm ? (
          <div className="br-note warn" style={{ marginTop: 0 }} role="group" aria-label="Recipient check">
            <p style={{ margin: 0 }}>{recipientVerdict.reason}</p>
            <label style={{ display: "flex", gap: 8, alignItems: "flex-start", marginTop: 6, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={recipientConfirmed === `${toMinerva}:${recipient.toLowerCase()}`}
                onChange={(e) => setRecipientConfirmed(e.target.checked ? `${toMinerva}:${recipient.toLowerCase()}` : null)}
              />
              <span>{recipientVerdict.confirmLabel}</span>
            </label>
          </div>
        ) : null}
        {destinationDry ? (
          <p className="br-note warn" style={{ marginTop: 0 }}>
            The {destinationName} vault holds no liquidity yet. Transfers in this direction wait until it is funded; a lock that expires is refunded from escrow.
          </p>
        ) : null}
      </div>

      <dl className="bx-quote">
        <dt>Fee</dt>
        <dd className="mono">
          {amountWei > 0n ? `${toMrv(feeWei)} MRV ` : ""}
          <span className="dim">({(feeBps / 100).toFixed(2)}%)</span>
        </dd>
        <dt>Time to receive</dt>
        <dd>
          {isFast || (fastLaneOpen && amountWei === 0n) ? (
            <>
              about {fastSeconds} s <span className="dim bx-quote-extra">· instant lane up to {toMrv(fastMaxWei, 0)} MRV</span>
            </>
          ) : (
            <>
              about {Math.max(1, Math.round(slowSeconds / 60))} min <span className="dim bx-quote-extra">{toMinerva ? "· rollup finality" : `· ${minervaConfirmations} Minerva blocks`}</span>
            </>
          )}
        </dd>
        <dt>Route</dt>
        <dd>
          escrow → {guardianText} guardians → vault
        </dd>
        <dt>Limits</dt>
        <dd className="mono dim">
          {toMrv(minWei)} – {toMrv(maxWei, 0)} after fee · {toMrv(minervaLedger?.dailyCap ?? BigInt(LIVE_MINERVA.dailyTransferCapWei), 0)} per day
        </dd>
      </dl>

      {validation.msg ? <p className="br-note warn">{validation.msg}</p> : null}
      {activeReferrer ? (
        <p className="br-note">
          Referred by <span className="mono">{truncate(activeReferrer, 6, 4)}</span>. Your fee is the same; the bridge pays the referrer from its own share.{" "}
          <button type="button" className="br-link" onClick={clearReferral}>
            Remove
          </button>
        </p>
      ) : null}
      {message ? <p className={`br-note ${message.tone}`}>{message.text}</p> : null}
      {minerva.error && !toMinerva ? <p className="br-note bad">{minerva.error}</p> : null}

      {toMinerva ? (
        <ConnectButton.Custom>
          {({ account, chain, openConnectModal, mounted }) => {
            if (!mounted || !account || !chain || !isConnected) {
              return (
                <button type="button" className="bx-primary" onClick={openConnectModal}>
                  Connect a {remote.name} wallet
                </button>
              );
            }
            if (connectedChainId !== remote.chainId) {
              return (
                <button type="button" className="bx-primary" onClick={() => switchChain?.({ chainId: remote.chainId })}>
                  Switch to {remote.name}
                </button>
              );
            }
            return (
              <button type="button" className="bx-primary" disabled={!validation.ok || busy !== null} onClick={depositOnRemote}>
                {actionLabel}
              </button>
            );
          }}
        </ConnectButton.Custom>
      ) : (
        <button type="button" className="bx-primary" disabled={Boolean(minerva.address) && (!validation.ok || busy !== null)} onClick={lockOnMinerva}>
          {!minerva.installed ? "Install Minerva Wallet" : minerva.connecting ? "Connecting…" : !minerva.address ? "Connect Minerva Wallet" : actionLabel}
        </button>
      )}
      <p className="bx-hint">
        {toMinerva
          ? needsApproval
            ? "Two wallet confirmations: approve, then deposit. The release on Minerva needs nothing from you."
            : "One wallet confirmation. The release on Minerva needs nothing from you."
          : "Signed in Minerva Wallet with a post-quantum key. The release needs nothing more from you."}
        {" "}If a transfer cannot complete, the escrow is refunded after guardians attest the cancellation, never on a timer.
      </p>
    </section>
  );
}

const REVERT_TEXT: Record<string, string> = {
  AmountTooSmall: "the amount after the fee is below the bridge minimum.",
  DepositsPaused: "deposits are paused right now.",
  LocksPaused: "locks are paused right now.",
  MaxSingleTransferExceeded: "the amount is above the per-transfer maximum.",
  DailyTransferCapExceeded: "today's transfer cap is used up; try again tomorrow.",
  InvalidRecipient: "the recipient address is empty.",
  InvalidDeadline: "the deadline is already in the past; check your device clock.",
  TransferFailed: "the token transfer failed; check the allowance and balance.",
  ERC20InsufficientAllowance: "the approved allowance is below the amount; approve again.",
  ERC20InsufficientBalance: "the wallet holds less MRV than the amount.",
};

/** A one-line reason for a simulated or mined revert, from the contract's custom error when there is one. */
function explainRevert(error: unknown, prefix: string): string {
  if (error instanceof BaseError) {
    const revert = error.walk((e) => e instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    const name = revert?.data?.errorName ?? revert?.reason;
    if (name) return `${prefix}: ${REVERT_TEXT[name] ?? `${name}.`}`;
    return `${prefix}: ${shortError(error.shortMessage || error.message)}`;
  }
  return `${prefix}: ${error instanceof Error ? shortError(error.message) : "unknown reason"}.`;
}

function shortError(text: string): string {
  const firstLine = text.split("\n")[0];
  return firstLine.length > 180 ? `${firstLine.slice(0, 177)}…` : firstLine;
}
