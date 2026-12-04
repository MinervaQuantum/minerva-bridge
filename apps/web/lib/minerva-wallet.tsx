"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { isEvmAddress } from "@/lib/format";
import { IS_MAINNET } from "@/lib/network";

export type MinervaProvider = {
  isMinerva?: boolean;
  selectedAddress?: string | null;
  request: (args: { method: string; params?: unknown[] | Record<string, unknown> }) => Promise<unknown>;
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown;
};

type Eip6963AnnounceEvent = CustomEvent<{ info?: { name?: string; rdns?: string }; provider?: unknown }>;

declare global {
  interface Window {
    minerva?: MinervaProvider;
  }
}

export const MINERVA_WALLET_DOWNLOADS = IS_MAINNET ? "https://minervachain.org/wallet/" : "https://testnet.minervachain.org/downloads/";

function isMinervaProvider(provider: unknown): provider is MinervaProvider {
  if (!provider || typeof provider !== "object") return false;
  const candidate = provider as Partial<MinervaProvider>;
  return typeof candidate.request === "function" && candidate.isMinerva === true;
}

function findMinervaProvider(): MinervaProvider | null {
  if (typeof window === "undefined") return null;
  const wallets = window as Window & { ethereum?: unknown };
  if (isMinervaProvider(window.minerva)) return window.minerva;
  if (isMinervaProvider(wallets.ethereum)) return wallets.ethereum;
  const providers = (wallets.ethereum as { providers?: unknown[] } | undefined)?.providers;
  return providers?.find(isMinervaProvider) ?? null;
}

function normalizeAccounts(result: unknown): `0x${string}`[] {
  if (!Array.isArray(result)) return [];
  return result.filter((item): item is `0x${string}` => typeof item === "string" && isEvmAddress(item));
}

export type MinervaWallet = {
  /** The injected Minerva Wallet provider, when the extension is installed. */
  provider: MinervaProvider | null;
  installed: boolean;
  address: `0x${string}` | null;
  connecting: boolean;
  error: string | null;
  connect: () => Promise<`0x${string}` | null>;
  /** Switches the wallet to `chainId` when it reports another chain. */
  ensureChain: (chainId: number) => Promise<void>;
  sendTransaction: (tx: { to: `0x${string}`; value: bigint; data: `0x${string}` }) => Promise<`0x${string}`>;
};

const MinervaWalletContext = createContext<MinervaWallet | null>(null);

export function MinervaWalletProvider({ children }: { children: React.ReactNode }) {
  const [provider, setProvider] = useState<MinervaProvider | null>(null);
  const [address, setAddress] = useState<`0x${string}` | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    let mounted = true;
    let current = findMinervaProvider();

    const hydrate = async (next: MinervaProvider) => {
      try {
        const accounts = normalizeAccounts(await next.request({ method: "eth_accounts" }));
        if (mounted) setAddress(accounts[0] ?? null);
      } catch {
        if (mounted) setAddress(null);
      }
    };
    const onAccountsChanged = (...args: unknown[]) => setAddress(normalizeAccounts(args[0])[0] ?? null);
    const adopt = (next: MinervaProvider) => {
      current?.removeListener?.("accountsChanged", onAccountsChanged);
      current = next;
      setProvider(next);
      next.on?.("accountsChanged", onAccountsChanged);
      void hydrate(next);
    };
    const onAnnounce = (event: Event) => {
      const detail = (event as Eip6963AnnounceEvent).detail;
      if (isMinervaProvider(detail?.provider) && detail.provider !== current) adopt(detail.provider);
    };

    window.addEventListener("eip6963:announceProvider", onAnnounce);
    if (current) adopt(current);
    window.dispatchEvent(new Event("eip6963:requestProvider"));
    const retry = window.setTimeout(() => {
      const late = findMinervaProvider();
      if (mounted && late && late !== current) adopt(late);
    }, 600);

    return () => {
      mounted = false;
      window.clearTimeout(retry);
      window.removeEventListener("eip6963:announceProvider", onAnnounce);
      current?.removeListener?.("accountsChanged", onAccountsChanged);
    };
  }, []);

  const connect = useCallback(async () => {
    const target = provider ?? findMinervaProvider();
    if (!target) {
      window.open(MINERVA_WALLET_DOWNLOADS, "_blank", "noopener");
      return null;
    }
    setProvider(target);
    setConnecting(true);
    setError(null);
    try {
      const accounts = normalizeAccounts(await target.request({ method: "eth_requestAccounts" }));
      const account = accounts[0] ?? null;
      if (!account) throw new Error("Minerva Wallet did not return an account.");
      setAddress(account);
      return account;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not connect Minerva Wallet.");
      return null;
    } finally {
      setConnecting(false);
    }
  }, [provider]);

  const ensureChain = useCallback(
    async (chainId: number) => {
      const target = provider ?? findMinervaProvider();
      if (!target) throw new Error("Minerva Wallet is not installed.");
      const expected = `0x${chainId.toString(16)}`;
      const current = await target.request({ method: "eth_chainId" });
      if (typeof current === "string" && current.toLowerCase() !== expected.toLowerCase()) {
        await target.request({ method: "wallet_switchEthereumChain", params: [{ chainId: expected }] });
      }
    },
    [provider],
  );

  const sendTransaction = useCallback(
    async (tx: { to: `0x${string}`; value: bigint; data: `0x${string}` }) => {
      const target = provider ?? findMinervaProvider();
      if (!target) throw new Error("Minerva Wallet is not installed.");
      if (!address) throw new Error("Connect Minerva Wallet first.");
      const result = await target.request({
        method: "eth_sendTransaction",
        params: [{ from: address, to: tx.to, value: `0x${tx.value.toString(16)}`, data: tx.data }],
      });
      if (typeof result !== "string" || !result.startsWith("0x")) {
        throw new Error("Minerva Wallet returned without a transaction hash.");
      }
      return result as `0x${string}`;
    },
    [provider, address],
  );

  const value = useMemo<MinervaWallet>(
    () => ({ provider, installed: provider !== null, address, connecting, error, connect, ensureChain, sendTransaction }),
    [provider, address, connecting, error, connect, ensureChain, sendTransaction],
  );

  return <MinervaWalletContext.Provider value={value}>{children}</MinervaWalletContext.Provider>;
}

export function useMinervaWallet(): MinervaWallet {
  const ctx = useContext(MinervaWalletContext);
  if (!ctx) throw new Error("useMinervaWallet needs MinervaWalletProvider");
  return ctx;
}
