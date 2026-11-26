"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowDownUp } from "lucide-react";
import { encodeFunctionData } from "viem";
import {
  useAccount,
  useChainId,
  useReadContract,
  useSwitchChain,
  useWaitForTransactionReceipt,
  useWriteContract,
} from "wagmi";
import { ConnectButton } from "@rainbow-me/rainbowkit";
import {
  defaultBridgeConfig as CFG,
  inboundDirection,
  outboundDirection,
  remoteChainProfiles,
  type BridgeDirection,
  type RemoteChainKey,
} from "@minerva-bridge/bridge-config";
import { erc20Abi, depositAdapterAbi, nativeBridgeVaultAbi } from "@/lib/abis";
import {
  fetchBridgeConfig,
  fetchLiquidity,
  fetchQuote,
  type PublicBridgeConfig,
  type PublicRemoteChain,
  type Quote,
} from "@/lib/api";
import { parseMrv, toMrv, truncate, isEvmAddress } from "@/lib/format";

const REFRESH_SECONDS = 20;

type MinervaProvider = {
  isMinerva?: boolean;
  selectedAddress?: string | null;
  request: (args: { method: string; params?: unknown[] | Record<string, unknown> }) => Promise<unknown>;
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown;
};

type Eip6963AnnounceEvent = CustomEvent<{
  info?: { name?: string; rdns?: string };
  provider?: unknown;
}>;

declare global {
  interface Window {
    minerva?: MinervaProvider;
  }
}

type WindowWithWallets = Window & {
  ethereum?: unknown;
};

/** The subset of a remote chain the card needs; built from the indexer or the built-in profiles. */
type RemoteView = {
  key: RemoteChainKey;
  name: string;
  chainId: number;
  mrvToken: `0x${string}`;
  depositAdapter: `0x${string}`;
  deployed: boolean;
  rollup: boolean;
  finalityDescription: string;
  expectedFinalitySeconds: number;
};

function remoteViewFromProfile(key: RemoteChainKey): RemoteView {
  const profile = remoteChainProfiles[key];
  return {
    key,
    name: profile.name,
    chainId: profile.chainId,
    mrvToken: profile.mrvToken,
    depositAdapter: profile.depositAdapter,
    deployed: profile.deployed,
    rollup: Boolean(profile.rollup),
    finalityDescription:
      profile.finality.kind === "confirmations"
        ? `${profile.finality.confirmations} confirmations`
        : "node finalized tag (batch posted to the parent chain)",
    expectedFinalitySeconds: profile.expectedFinalitySeconds,
  };
}

function remoteViewFromPublic(chain: PublicRemoteChain): RemoteView {
  return {
    key: chain.key,
    name: chain.name,
    chainId: chain.chainId,
    mrvToken: chain.contracts.mrvToken,
    depositAdapter: chain.contracts.depositAdapter,
    deployed: chain.deployed,
    rollup: chain.rollup !== null,
    finalityDescription: chain.finality.description,
    expectedFinalitySeconds: chain.finality.expectedSeconds,
  };
}

function isMinervaProvider(provider: unknown): provider is MinervaProvider {
  if (!provider || typeof provider !== "object") return false;
  const candidate = provider as Partial<MinervaProvider>;
  return typeof candidate.request === "function" && candidate.isMinerva === true;
}

function findMinervaProvider(): MinervaProvider | null {
  if (typeof window === "undefined") return null;
  const wallets = window as WindowWithWallets;
  if (isMinervaProvider(window.minerva)) return window.minerva;
  if (isMinervaProvider(wallets.ethereum)) return wallets.ethereum;
  const providers = (wallets.ethereum as { providers?: unknown[] } | undefined)?.providers;
  return providers?.find(isMinervaProvider) ?? null;
}

function normalizeAccounts(result: unknown): string[] {
  if (!Array.isArray(result)) return [];
  return result.filter((item): item is string => typeof item === "string" && isEvmAddress(item));
}

function toHexQuantity(value: bigint): `0x${string}` {
  return `0x${value.toString(16)}` as `0x${string}`;
}

function formatDuration(seconds: number): string {
  if (seconds < 90) return `${Math.round(seconds)} s`;
  return `~${Math.round(seconds / 60)} min`;
}

export function BridgeCard() {
  const { address, isConnected } = useAccount();
  const chainId = useChainId();
  const { switchChain } = useSwitchChain();

  const [remoteKey, setRemoteKey] = useState<RemoteChainKey>(CFG.defaultRemoteChainKey);
  const [toMinerva, setToMinerva] = useState(true);
  const [amount, setAmount] = useState("");
  const [recipient, setRecipient] = useState("");
  const [quote, setQuote] = useState<Quote | null>(null);
  const [bridgeConfig, setBridgeConfig] = useState<PublicBridgeConfig | null>(null);
  const [liquidityWei, setLiquidityWei] = useState("0");
  const [secs, setSecs] = useState(REFRESH_SECONDS);
  const [minervaProvider, setMinervaProvider] = useState<MinervaProvider | null>(null);
  const [minervaAddress, setMinervaAddress] = useState<`0x${string}` | null>(null);
  const [minervaMessage, setMinervaMessage] = useState<string | null>(null);
  const [minervaConnecting, setMinervaConnecting] = useState(false);
  const [minervaSubmitting, setMinervaSubmitting] = useState(false);
  const [minervaSourceTxHash, setMinervaSourceTxHash] = useState<`0x${string}` | undefined>();

  // Remote chains: from the indexer when it lists them, else the built-in profiles for the default chain.
  const remotes = useMemo<RemoteView[]>(() => {
    const published = bridgeConfig?.remoteChains?.map(remoteViewFromPublic) ?? [];
    if (published.length > 0) return published;
    return [remoteViewFromProfile(CFG.defaultRemoteChainKey)];
  }, [bridgeConfig]);
  const remote = remotes.find((chain) => chain.key === remoteKey) ?? remotes[0];
  useEffect(() => {
    if (!remotes.some((chain) => chain.key === remoteKey)) setRemoteKey(remotes[0].key);
  }, [remotes, remoteKey]);

  const direction: BridgeDirection = toMinerva ? inboundDirection(remote) : outboundDirection(remote);
  const amountWei = parseMrv(amount);
  const remoteChainId = remote.chainId;
  const minervaChainId = bridgeConfig?.chainIds.minerva ?? CFG.minervaChainId;
  const adapter = remote.depositAdapter;
  const mrv = remote.mrvToken;
  const nativeBridgeVault =
    bridgeConfig?.minerva.nativeBridgeVault ?? (CFG.minervaNativeBridgeVault as `0x${string}`);
  const minBridgeAmountWei = bridgeConfig?.fees.minBridgeAmountWei ?? CFG.minBridgeAmountWei;
  const bridgeFeeBps = bridgeConfig?.fees.bridgeFeeBps ?? CFG.bridgeFeeBps;

  useEffect(() => {
    if (address && !recipient) setRecipient(address);
  }, [address, recipient]);

  useEffect(() => {
    if (typeof window === "undefined") return;

    let mounted = true;
    let provider = findMinervaProvider();

    const hydrateAccounts = async (nextProvider: MinervaProvider) => {
      try {
        const accounts = normalizeAccounts(await nextProvider.request({ method: "eth_accounts" }));
        if (!mounted) return;
        setMinervaAddress((accounts[0] as `0x${string}` | undefined) ?? null);
      } catch {
        if (mounted) setMinervaAddress(null);
      }
    };

    const setProvider = (nextProvider: MinervaProvider) => {
      provider = nextProvider;
      setMinervaProvider(nextProvider);
      void hydrateAccounts(nextProvider);
    };

    const onAnnounce = (event: Event) => {
      const detail = (event as Eip6963AnnounceEvent).detail;
      if (isMinervaProvider(detail?.provider)) setProvider(detail.provider);
    };

    const onAccountsChanged = (...args: unknown[]) => {
      const accounts = normalizeAccounts(args[0]);
      setMinervaAddress((accounts[0] as `0x${string}` | undefined) ?? null);
    };

    window.addEventListener("eip6963:announceProvider", onAnnounce);
    if (provider) {
      setProvider(provider);
      provider.on?.("accountsChanged", onAccountsChanged);
    }
    window.dispatchEvent(new Event("eip6963:requestProvider"));

    const retry = window.setTimeout(() => {
      const lateProvider = findMinervaProvider();
      if (mounted && lateProvider && lateProvider !== provider) setProvider(lateProvider);
    }, 500);

    return () => {
      mounted = false;
      window.clearTimeout(retry);
      window.removeEventListener("eip6963:announceProvider", onAnnounce);
      provider?.removeListener?.("accountsChanged", onAccountsChanged);
    };
  }, []);

  useEffect(() => {
    let alive = true;
    const ac = new AbortController();
    fetchBridgeConfig(ac.signal).then((config) => {
      if (alive && config) {
        setBridgeConfig(config);
        if (config.defaultRemoteChain) setRemoteKey(config.defaultRemoteChain);
      }
    });
    return () => {
      alive = false;
      ac.abort();
    };
  }, []);

  // liquidity (for quote bounds + countdown refresh)
  useEffect(() => {
    let alive = true;
    const ac = new AbortController();
    async function load() {
      const liq = await fetchLiquidity(ac.signal);
      if (alive && liq) setLiquidityWei(liq.remoteMRVAvailable?.[remote.key] ?? liq.sepoliaMRVAvailable);
    }
    load();
    return () => {
      alive = false;
      ac.abort();
    };
  }, [secs === REFRESH_SECONDS, remote.key]);

  // quote whenever amount/direction change
  useEffect(() => {
    let alive = true;
    const ac = new AbortController();
    if (amountWei <= 0n) {
      setQuote(null);
      return;
    }
    fetchQuote(direction, amountWei, liquidityWei, ac.signal).then((q) => {
      if (alive) setQuote(q);
    });
    return () => {
      alive = false;
      ac.abort();
    };
  }, [amount, direction, liquidityWei]);

  // countdown
  useEffect(() => {
    const t = setInterval(() => setSecs((s) => (s <= 1 ? REFRESH_SECONDS : s - 1)), 1000);
    return () => clearInterval(t);
  }, []);

  // allowance (remote -> Minerva direction only)
  const { data: allowance, refetch: refetchAllowance } = useReadContract({
    address: mrv,
    abi: erc20Abi,
    functionName: "allowance",
    args: address ? [address, adapter] : undefined,
    chainId: remoteChainId,
    query: { enabled: !!address && toMinerva && remote.deployed },
  });

  const { data: balance } = useReadContract({
    address: mrv,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: address ? [address] : undefined,
    chainId: remoteChainId,
    query: { enabled: !!address && toMinerva && remote.deployed },
  });

  const { writeContractAsync, isPending } = useWriteContract();
  const [txHash, setTxHash] = useState<`0x${string}` | undefined>();
  const { isLoading: txMining, isSuccess: txDone } = useWaitForTransactionReceipt({
    hash: txHash,
    chainId: remoteChainId,
  });

  const needsApproval = toMinerva && amountWei > 0n && (allowance ?? 0n) < amountWei;

  const sendChain = toMinerva ? remote.name : "Minerva";
  const recvChain = toMinerva ? "Minerva" : remote.name;

  const validation = useMemo(() => {
    if (!remote.deployed) return { ok: false, msg: `The bridge contracts are not deployed on ${remote.name} yet` };
    if (amountWei <= 0n) return { ok: false, msg: "" };
    if (amountWei < BigInt(minBridgeAmountWei))
      return { ok: false, msg: `Minimum is ${toMrv(minBridgeAmountWei)} MRV` };
    if (amountWei > BigInt(CFG.maxSingleReleaseMrvWei))
      return { ok: false, msg: `Max single transfer is ${toMrv(CFG.maxSingleReleaseMrvWei)} MRV` };
    if (toMinerva && balance !== undefined && amountWei > (balance as bigint))
      return { ok: false, msg: "Insufficient MRV balance" };
    if (!recipient) return { ok: false, msg: `Enter a ${recvChain} recipient address` };
    if (!isEvmAddress(recipient))
      return { ok: false, msg: "Invalid recipient address" };
    if (quote && !quote.canBridge)
      return { ok: false, msg: "Amount exceeds available liquidity" };
    return { ok: true, msg: "" };
  }, [remote, amountWei, minBridgeAmountWei, toMinerva, balance, recipient, quote, recvChain]);

  const onBridgeFromRemote = useCallback(async () => {
    if (!isConnected || !isEvmAddress(recipient)) return;
    if (chainId !== remoteChainId) {
      switchChain?.({ chainId: remoteChainId });
      return;
    }
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
    try {
      if (needsApproval) {
        const h = await writeContractAsync({
          address: mrv,
          abi: erc20Abi,
          functionName: "approve",
          args: [adapter, amountWei],
          chainId: remoteChainId,
        });
        setTxHash(h);
        await refetchAllowance();
        return; // user clicks again to bridge once approval confirms
      }
      const h = await writeContractAsync({
        address: adapter,
        abi: depositAdapterAbi,
        functionName: "bridgeToMinerva",
        args: [recipient as `0x${string}`, amountWei, deadline],
        chainId: remoteChainId,
      });
      setTxHash(h);
    } catch {
      /* user rejected / revert — surfaced via wallet */
    }
  }, [isConnected, recipient, chainId, remoteChainId, needsApproval, amountWei, switchChain, writeContractAsync, mrv, adapter, refetchAllowance]);

  const connectMinerva = useCallback(async () => {
    const provider = minervaProvider ?? findMinervaProvider();
    if (!provider) {
      window.open("https://testnet.minervachain.org/downloads/", "_blank");
      return;
    }
    setMinervaProvider(provider);
    setMinervaConnecting(true);
    setMinervaMessage(null);
    try {
      const accounts = normalizeAccounts(await provider.request({ method: "eth_requestAccounts" }));
      const account = accounts[0] as `0x${string}` | undefined;
      if (!account) throw new Error("Minerva Wallet did not return an account.");
      setMinervaAddress(account);
      setMinervaMessage("Minerva Wallet connected.");
    } catch (error) {
      setMinervaMessage(error instanceof Error ? error.message : "Could not connect Minerva Wallet.");
    } finally {
      setMinervaConnecting(false);
    }
  }, [minervaProvider]);

  const onBridgeMinerva = useCallback(async () => {
    const provider = minervaProvider ?? findMinervaProvider();
    if (!provider) {
      window.open("https://testnet.minervachain.org/downloads/", "_blank");
      return;
    }
    if (!minervaAddress) {
      await connectMinerva();
      return;
    }
    if (!validation.ok || !isEvmAddress(recipient)) return;

    setMinervaSubmitting(true);
    setMinervaMessage(null);
    try {
      const expectedChainId = `0x${minervaChainId.toString(16)}`;
      const currentChainId = await provider.request({ method: "eth_chainId" });
      if (typeof currentChainId === "string" && currentChainId.toLowerCase() !== expectedChainId.toLowerCase()) {
        await provider.request({
          method: "wallet_switchEthereumChain",
          params: [{ chainId: expectedChainId }],
        });
      }

      const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
      // The destination chain is part of the lock, so the vault binds the release to this remote chain.
      const data = encodeFunctionData({
        abi: nativeBridgeVaultAbi,
        functionName: "lockNativeMRVTo",
        args: [BigInt(remoteChainId), recipient as `0x${string}`, deadline],
      });
      const result = await provider.request({
        method: "eth_sendTransaction",
        params: [
          {
            from: minervaAddress,
            to: nativeBridgeVault,
            value: toHexQuantity(amountWei),
            data,
          },
        ],
      });
      if (typeof result === "string" && result.startsWith("0x")) {
        setMinervaSourceTxHash(result as `0x${string}`);
        setMinervaMessage(`Minerva lock submitted. The relayer will release MRV on ${remote.name} after finality.`);
      } else {
        setMinervaMessage("Minerva Wallet returned without a transaction hash.");
      }
    } catch (error) {
      setMinervaMessage(error instanceof Error ? error.message : "Could not submit the Minerva bridge lock.");
    } finally {
      setMinervaSubmitting(false);
    }
  }, [
    amountWei,
    connectMinerva,
    nativeBridgeVault,
    minervaAddress,
    minervaProvider,
    minervaChainId,
    recipient,
    remote.name,
    remoteChainId,
    validation.ok,
  ]);

  const amountOut = quote ? toMrv(quote.amountOut) : "0.00";

  return (
    <div className="mv-card">
      <div className="mv-card-head">
        <strong>Bridge</strong>
        <div className="mv-seg" role="tablist" aria-label="Direction">
          <button type="button" data-active={toMinerva || undefined} onClick={() => setToMinerva(true)}>
            {remote.name} → Minerva
          </button>
          <button type="button" data-active={!toMinerva || undefined} onClick={() => setToMinerva(false)}>
            Minerva → {remote.name}
          </button>
        </div>
      </div>

      {remotes.length > 1 ? (
        <div className="mv-meta">
          <label htmlFor="mv-remote-chain">Remote chain</label>
          <select
            id="mv-remote-chain"
            className="mv-input"
            value={remote.key}
            onChange={(event) => setRemoteKey(event.target.value as RemoteChainKey)}
            aria-label="Remote chain"
          >
            {remotes.map((chain) => (
              <option key={chain.key} value={chain.key}>
                {chain.name}
                {chain.deployed ? "" : " (not deployed)"}
              </option>
            ))}
          </select>
        </div>
      ) : null}

      {/* YOU SEND */}
      <div className="mv-panel">
        <span className="mv-panel-label">You send</span>
        <div className="mv-panel-row">
          <input
            className="mv-amount"
            inputMode="decimal"
            placeholder="0.00"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            aria-label="Amount to send"
          />
          <span className="mv-chip">
            <span className="dot">Q</span> MRV
          </span>
        </div>
        <div className="mv-panel-row">
          <span className="mv-sub">
            {toMinerva && balance !== undefined
              ? `Balance ${toMrv(balance as bigint)} MRV`
              : " "}
          </span>
          <span className="mv-chain">● {sendChain}</span>
        </div>
      </div>

      <div className="mv-swap">
        <button type="button" aria-label="Flip direction" onClick={() => setToMinerva((value) => !value)}>
          <ArrowDownUp size={16} />
        </button>
      </div>

      {/* YOU RECEIVE */}
      <div className="mv-panel">
        <span className="mv-panel-label">You receive (est.)</span>
        <div className="mv-panel-row">
          <div className="mv-amount" aria-live="polite">
            ≈ {amountOut}
          </div>
          <span className="mv-chip">
            <span className="dot">Q</span> MRV
          </span>
        </div>
        <div className="mv-panel-row">
          <span className="mv-sub">
            Fee {quote ? toMrv(quote.fee) : "0"} MRV ·{" "}
            {(bridgeFeeBps / 100).toFixed(2)}%
          </span>
          <span className="mv-chain">
            <span className="mv-bars" aria-hidden>
              {[10, 16, 12, 20, 14].map((h, i) => (
                <i key={i} style={{ height: h }} />
              ))}
            </span>
            {recvChain}
          </span>
        </div>
      </div>

      <div className="mv-meta">
        <span>
          Recipient on {recvChain}
          {!toMinerva ? ` (your ${remote.name} address)` : " (your Minerva account)"}
        </span>
        <span>Rates update in 00:{String(secs).padStart(2, "0")}</span>
      </div>
      <input
        className="mv-input"
        placeholder={`0x… recipient on ${recvChain}`}
        value={recipient}
        onChange={(e) => setRecipient(e.target.value)}
        aria-label="Recipient address"
        style={{ marginBottom: 12 }}
      />

      <div className="mv-note info">
        Finality on {sendChain}:{" "}
        {toMinerva ? remote.finalityDescription : `${CFG.confirmationsMinerva} Minerva confirmations`}
        {quote ? ` · about ${formatDuration(quote.estimatedTimeSeconds)}` : ""}
        {toMinerva && remote.rollup
          ? ". Sequencer confirmations are not trusted; the release waits for the batch to be posted to the parent chain."
          : ""}
      </div>

      {validation.msg ? <div className="mv-note warn">{validation.msg}</div> : null}
      {txDone ? (
        <div className="mv-note ok">
          Submitted · {truncate(txHash, 10, 8)} — track in Status.
        </div>
      ) : null}
      {minervaSourceTxHash ? (
        <div className="mv-note ok">
          Minerva lock · {truncate(minervaSourceTxHash, 10, 8)} — track in Status.
        </div>
      ) : null}

      {/* ACTION */}
      {!toMinerva ? (
        <>
          <div className="mv-note info">
            {minervaAddress ? (
              <>
                Minerva Wallet connected as{" "}
                <strong>{truncate(minervaAddress, 6, 4)}</strong>. MRV on {remote.name} will be released to{" "}
                <strong>{recipient ? truncate(recipient, 6, 4) : "your recipient"}</strong>.
              </>
            ) : isConnected ? (
              <>
                Receiving to your connected wallet{" "}
                <strong>{truncate(address, 6, 4)}</strong> on {remote.name}. Locking
                native MRV on Minerva uses a post-quantum signature, so it&apos;s
                signed in <strong>Minerva Wallet</strong> — not your browser wallet.
              </>
            ) : (
              <>
                Signed in <strong>Minerva Wallet</strong> — Minerva uses
                post-quantum signatures. Connect a wallet above to auto-fill your{" "}
                {remote.name} receiving address.
              </>
            )}
          </div>
          {minervaMessage ? <div className="mv-note info">{minervaMessage}</div> : null}
          <button
            className="mv-action"
            type="button"
            disabled={Boolean(minervaAddress) && (!validation.ok || minervaSubmitting)}
            onClick={minervaAddress ? onBridgeMinerva : connectMinerva}
          >
            {!minervaProvider
              ? "Install Minerva Wallet"
              : minervaConnecting
                ? "Connecting…"
                : minervaSubmitting
                  ? "Waiting for Minerva…"
                  : minervaAddress
                    ? "Lock MRV with Minerva"
                    : "Connect Minerva Wallet"}
          </button>
        </>
      ) : (
        <ConnectButton.Custom>
          {({ account, chain, openConnectModal, mounted }) => {
            const ready = mounted;
            if (!ready || !account || !chain) {
              return (
                <button className="mv-action" type="button" onClick={openConnectModal}>
                  Connect wallet
                </button>
              );
            }
            if (chainId !== remoteChainId) {
              return (
                <button
                  className="mv-action"
                  type="button"
                  onClick={() => switchChain?.({ chainId: remoteChainId })}
                >
                  Switch to {remote.name}
                </button>
              );
            }
            return (
              <button
                className="mv-action"
                type="button"
                disabled={!validation.ok || isPending || txMining}
                onClick={onBridgeFromRemote}
              >
                {isPending || txMining
                  ? "Confirming…"
                  : needsApproval
                    ? "Approve MRV"
                    : "Bridge →"}
              </button>
            );
          }}
        </ConnectButton.Custom>
      )}
    </div>
  );
}
