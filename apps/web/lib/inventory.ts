"use client";

import { useEffect, useState } from "react";
import { createPublicClient, http } from "viem";
import { useReadContract } from "wagmi";
import { guardianSetAbi, liquidityVaultAbi, nativeBridgeVaultAbi } from "@/lib/abis";
import { LIVE_MINERVA } from "@/lib/deployments";

export const minervaClient = createPublicClient({ transport: http(LIVE_MINERVA.rpcUrl) });

export type MinervaLedger = {
  lp: bigint;
  protocol: bigint;
  escrow: bigint;
  balance: bigint;
  dailyReleased: bigint;
  dailyCap: bigint;
  threshold: bigint;
  guardians: bigint;
  minBridgeAmount: bigint;
  maxSingleTransfer: bigint;
  bridgeFeeBps: bigint;
};

/** The Minerva vault's ledger and limits, read straight from the chain every 30 s. */
export function useMinervaLedger(vault: `0x${string}`, verifier: `0x${string}`): MinervaLedger | null {
  const [ledger, setLedger] = useState<MinervaLedger | null>(null);
  useEffect(() => {
    let alive = true;
    const read = <T,>(functionName: Parameters<typeof minervaClient.readContract>[0]["functionName"], address: `0x${string}`, abi: typeof nativeBridgeVaultAbi | typeof guardianSetAbi) =>
      minervaClient.readContract({ address, abi, functionName } as never) as Promise<T>;
    const load = async () => {
      try {
        const [l, dailyReleased, dailyCap, minBridgeAmount, maxSingleTransfer, bridgeFeeBps, threshold, guardians] = await Promise.all([
          read<readonly [bigint, bigint, bigint, bigint]>("ledger", vault, nativeBridgeVaultAbi),
          read<bigint>("dailyReleased", vault, nativeBridgeVaultAbi),
          read<bigint>("dailyTransferCap", vault, nativeBridgeVaultAbi),
          read<bigint>("minBridgeAmount", vault, nativeBridgeVaultAbi),
          read<bigint>("maxSingleTransfer", vault, nativeBridgeVaultAbi),
          read<bigint>("bridgeFeeBps", vault, nativeBridgeVaultAbi),
          read<bigint>("threshold", verifier, guardianSetAbi),
          read<bigint>("guardianCount", verifier, guardianSetAbi),
        ]);
        if (!alive) return;
        const [lp, protocol, escrow, balance] = l;
        setLedger({ lp, protocol, escrow, balance, dailyReleased, dailyCap, minBridgeAmount, maxSingleTransfer, bridgeFeeBps, threshold, guardians });
      } catch {
        if (alive) setLedger(null);
      }
    };
    void load();
    const timer = window.setInterval(load, 30_000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [vault, verifier]);
  return ledger;
}

export type RemoteLedger = {
  lp: bigint;
  protocol: bigint;
  queuedWithdrawals: bigint;
  reserved: bigint;
  balance: bigint;
  dailyReleased: bigint | null;
  dailyCap: bigint | null;
  threshold: bigint | null;
  guardians: bigint | null;
};

/** The remote liquidity vault's ledger via wagmi (the user's wallet RPC or the configured transport). */
export function useRemoteLedger(remote: { chainId: number; liquidityVault: `0x${string}`; guardianManager: `0x${string}` }): RemoteLedger | null {
  const opts = { chainId: remote.chainId, query: { refetchInterval: 30_000 } } as const;
  const ledger = useReadContract({ address: remote.liquidityVault, abi: liquidityVaultAbi, functionName: "ledger", ...opts });
  const dailyReleased = useReadContract({ address: remote.liquidityVault, abi: liquidityVaultAbi, functionName: "dailyReleased", ...opts });
  const dailyCap = useReadContract({ address: remote.liquidityVault, abi: liquidityVaultAbi, functionName: "dailyReleaseCap", chainId: remote.chainId });
  const threshold = useReadContract({ address: remote.guardianManager, abi: guardianSetAbi, functionName: "threshold", chainId: remote.chainId });
  const guardians = useReadContract({ address: remote.guardianManager, abi: guardianSetAbi, functionName: "guardianCount", chainId: remote.chainId });
  const l = ledger.data as readonly [bigint, bigint, bigint, bigint, bigint] | undefined;
  if (!l) return null;
  return {
    lp: l[0],
    protocol: l[1],
    queuedWithdrawals: l[2],
    reserved: l[3],
    balance: l[4],
    dailyReleased: (dailyReleased.data as bigint | undefined) ?? null,
    dailyCap: (dailyCap.data as bigint | undefined) ?? null,
    threshold: (threshold.data as bigint | undefined) ?? null,
    guardians: (guardians.data as bigint | undefined) ?? null,
  };
}
