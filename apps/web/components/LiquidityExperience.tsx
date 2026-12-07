"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { ConnectButton } from "@rainbow-me/rainbowkit";
import { useAccount, useChainId, usePublicClient, useReadContracts, useSwitchChain, useWriteContract } from "wagmi";
import { TopNav } from "@/components/TopNav";
import { HealthRow } from "@/components/HealthRow";
import { erc20Abi, lpVaultAbi } from "@/lib/abis";
import { LIVE_REMOTE, LP_FEE_SHARE } from "@/lib/deployments";
import { parseMrv, toMrv, truncate } from "@/lib/format";

type Hex = `0x${string}`;
const MAX_LOG_SPAN = 9_900_000n;

type Request = {
  id: bigint;
  shares: bigint;
  mrvAmount: bigint;
  unlockTime: bigint;
  completed: boolean;
  cancelled: boolean;
};

type Payout = { block: bigint; tx: Hex; amount: bigint };

function useNow(intervalMs = 1000) {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const id = window.setInterval(() => setNow(Math.floor(Date.now() / 1000)), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  return now;
}

function countdown(seconds: number): string {
  if (seconds <= 0) return "unlocked";
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return h > 0 ? `${d} d ${h} h` : `${d} day${d === 1 ? "" : "s"}`;
  return h > 0 ? `${h} h ${m} min` : `${Math.max(1, m)} min`;
}

const pct = (bps: number) => `${(bps / 100).toLocaleString("en-US")} %`;

/** Reads logs from `from` to the head in spans the public RPC accepts. */
async function chunkedLogs<T>(fetchSpan: (from: bigint, to: bigint) => Promise<T[]>, from: bigint, head: bigint): Promise<T[]> {
  const out: T[] = [];
  for (let start = from; start <= head; start += MAX_LOG_SPAN) {
    const end = start + MAX_LOG_SPAN - 1n > head ? head : start + MAX_LOG_SPAN - 1n;
    out.push(...(await fetchSpan(start, end)));
  }
  return out;
}

export function LiquidityExperience() {
  const remote = LIVE_REMOTE;
  const vault = remote.liquidityVault;
  const { address, isConnected } = useAccount();
  const connectedChainId = useChainId();
  const { switchChain } = useSwitchChain();
  const client = usePublicClient({ chainId: remote.chainId });
  const { writeContractAsync } = useWriteContract();
  const now = useNow();

  const read = { address: vault, abi: lpVaultAbi, chainId: remote.chainId } as const;
  const vaultState = useReadContracts({
    contracts: [
      { ...read, functionName: "ledger" },
      { ...read, functionName: "availableLiquidity" },
      { ...read, functionName: "totalShares" },
      { ...read, functionName: "minDepositAmount" },
      { ...read, functionName: "withdrawalCooldown" },
      { ...read, functionName: "depositsPaused" },
      { ...read, functionName: "withdrawalsPaused" },
    ],
    query: { refetchInterval: 20_000 },
  });
  const [ledgerR, availableR, totalSharesR, minDepositR, cooldownR, depositsPausedR, withdrawalsPausedR] = vaultState.data ?? [];
  const ledger = ledgerR?.result as readonly [bigint, bigint, bigint, bigint, bigint] | undefined;
  const lpInventory = ledger?.[0];
  const protocolInventory = ledger?.[1];
  const queued = ledger?.[2];
  const reserved = ledger?.[3];
  const available = availableR?.result as bigint | undefined;
  const totalShares = totalSharesR?.result as bigint | undefined;
  const minDeposit = (minDepositR?.result as bigint | undefined) ?? 0n;
  const cooldown = Number((cooldownR?.result as bigint | undefined) ?? 604800n);
  const depositsPaused = Boolean(depositsPausedR?.result);
  const withdrawalsPaused = Boolean(withdrawalsPausedR?.result);

  const user = (address ?? "0x0000000000000000000000000000000000000000") as Hex;
  const userState = useReadContracts({
    contracts: [
      { ...read, functionName: "sharesOf", args: [user] },
      { ...read, functionName: "pendingWithdrawalSharesOf", args: [user] },
      { address: remote.mrvToken, abi: erc20Abi, chainId: remote.chainId, functionName: "balanceOf", args: [user] },
      { address: remote.mrvToken, abi: erc20Abi, chainId: remote.chainId, functionName: "allowance", args: [user, vault] },
    ],
    query: { enabled: Boolean(address), refetchInterval: 20_000 },
  });
  const [sharesR, pendingSharesR, balanceR, allowanceR] = userState.data ?? [];
  const shares = (sharesR?.result as bigint | undefined) ?? 0n;
  const pendingShares = (pendingSharesR?.result as bigint | undefined) ?? 0n;
  const balance = (balanceR?.result as bigint | undefined) ?? 0n;
  const allowance = (allowanceR?.result as bigint | undefined) ?? 0n;

  /** MRV one share is worth, scaled by 1e18. One share starts at one MRV. */
  const sharePrice = lpInventory !== undefined && totalShares ? (lpInventory * 10n ** 18n) / totalShares : 10n ** 18n;
  const positionValue = totalShares && lpInventory !== undefined ? (shares * lpInventory) / totalShares : 0n;

  // Withdrawal requests and fee-share payouts come from the vault's events.
  const [requests, setRequests] = useState<Request[]>([]);
  const [payouts, setPayouts] = useState<Payout[] | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const refresh = useCallback(() => {
    setRefreshKey((k) => k + 1);
    void vaultState.refetch();
    void userState.refetch();
  }, [vaultState, userState]);

  useEffect(() => {
    const share = LP_FEE_SHARE;
    if (!client || !share) return;
    let alive = true;
    const fromBlock = share.logsFromBlock;
    (async () => {
      try {
        const head = await client.getBlockNumber();
        const replenished = await chunkedLogs(
          (from, to) =>
            client.getContractEvents({ address: vault, abi: lpVaultAbi, eventName: "InventoryReplenished", args: { from: share.payer }, fromBlock: from, toBlock: to }),
          fromBlock,
          head,
        );
        if (alive) setPayouts(replenished.map((l) => ({ block: l.blockNumber ?? 0n, tx: l.transactionHash as Hex, amount: (l.args.lpAmount as bigint) ?? 0n })).reverse());
        if (!address) {
          if (alive) setRequests([]);
          return;
        }
        const requested = await chunkedLogs(
          (from, to) => client.getContractEvents({ address: vault, abi: lpVaultAbi, eventName: "WithdrawalRequested", args: { user: address }, fromBlock: from, toBlock: to }),
          fromBlock,
          head,
        );
        const ids = requested.map((l) => l.args.requestId as bigint);
        const states = await Promise.all(ids.map((id) => client.readContract({ address: vault, abi: lpVaultAbi, functionName: "withdrawalRequests", args: [id] })));
        if (!alive) return;
        setRequests(
          states
            .map((s, i) => ({ id: ids[i], shares: s[1], mrvAmount: s[2], unlockTime: s[4], completed: s[5], cancelled: s[6] }))
            .sort((a, b) => Number(b.id - a.id)),
        );
      } catch {
        if (alive) setPayouts((p) => p ?? []);
      }
    })();
    return () => {
      alive = false;
    };
  }, [client, vault, address, refreshKey]);

  const paidToLps = payouts?.reduce((sum, p) => sum + p.amount, 0n) ?? null;

  // Actions.
  const [depositInput, setDepositInput] = useState("");
  const [withdrawInput, setWithdrawInput] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ tone: "ok" | "warn" | "bad"; text: string } | null>(null);

  const depositWei = parseMrv(depositInput);
  const depositShares = totalShares && lpInventory ? (depositWei * totalShares) / lpInventory : depositWei;
  const depositProblem = useMemo(() => {
    if (depositsPaused) return "Deposits are paused on the vault.";
    if (!depositInput) return null;
    if (depositWei === 0n) return "Enter an amount of MRV.";
    if (depositWei < minDeposit) return `The minimum deposit is ${toMrv(minDeposit)} MRV.`;
    if (address && depositWei > balance) return `Your wallet holds ${toMrv(balance)} MRV on ${remote.name}.`;
    return null;
  }, [depositsPaused, depositInput, depositWei, minDeposit, address, balance, remote.name]);

  const withdrawWei = parseMrv(withdrawInput);
  const withdrawShares = useMemo(() => {
    if (!totalShares || !lpInventory) return 0n;
    if (withdrawWei >= positionValue) return shares;
    return (withdrawWei * totalShares) / lpInventory;
  }, [withdrawWei, positionValue, shares, totalShares, lpInventory]);
  const lpUncommitted = lpInventory !== undefined && available !== undefined ? (available < lpInventory ? available : lpInventory) : undefined;
  const withdrawProblem = useMemo(() => {
    if (withdrawalsPaused) return "Withdrawals are paused on the vault.";
    if (!withdrawInput) return null;
    if (withdrawWei === 0n || withdrawShares === 0n) return "Enter an amount of MRV.";
    if (withdrawWei > positionValue + 1n) return `Your position is worth ${toMrv(positionValue)} MRV.`;
    if (lpUncommitted !== undefined && withdrawWei > lpUncommitted) return `Only ${toMrv(lpUncommitted)} MRV of LP money is free right now; the rest is paying transfers in progress.`;
    return null;
  }, [withdrawalsPaused, withdrawInput, withdrawWei, withdrawShares, positionValue, lpUncommitted]);

  const run = useCallback(
    async (label: string, steps: Array<() => Promise<Hex>>, done: string) => {
      if (!client) return;
      setBusy(label);
      setNote(null);
      try {
        for (const step of steps) {
          const hash = await step();
          const receipt = await client.waitForTransactionReceipt({ hash });
          if (receipt.status !== "success") throw new Error(`transaction ${truncate(hash, 10, 6)} reverted`);
        }
        setNote({ tone: "ok", text: done });
        refresh();
        return true;
      } catch (error) {
        const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
        setNote({ tone: /rejected|denied/i.test(message) ? "warn" : "bad", text: /rejected|denied/i.test(message) ? "You declined the transaction in your wallet." : message });
        return false;
      } finally {
        setBusy(null);
      }
    },
    [client, refresh],
  );

  const deposit = () => {
    const steps: Array<() => Promise<Hex>> = [];
    if (allowance < depositWei) {
      steps.push(() => writeContractAsync({ address: remote.mrvToken, abi: erc20Abi, functionName: "approve", args: [vault, depositWei], chainId: remote.chainId }));
    }
    steps.push(() => writeContractAsync({ address: vault, abi: lpVaultAbi, functionName: "deposit", args: [depositWei], chainId: remote.chainId }));
    void run("deposit", steps, `Deposited ${toMrv(depositWei)} MRV.`).then((ok) => ok && setDepositInput(""));
  };
  const requestWithdraw = () => {
    void run(
      "withdraw",
      [() => writeContractAsync({ address: vault, abi: lpVaultAbi, functionName: "requestWithdraw", args: [withdrawShares], chainId: remote.chainId })],
      `Withdrawal requested. You can collect it in ${countdown(cooldown)}.`,
    ).then((ok) => ok && setWithdrawInput(""));
  };
  const complete = (id: bigint) =>
    void run("complete", [() => writeContractAsync({ address: vault, abi: lpVaultAbi, functionName: "completeWithdraw", args: [id], chainId: remote.chainId })], "Withdrawal collected.");
  const cancel = (id: bigint) =>
    void run("cancel", [() => writeContractAsync({ address: vault, abi: lpVaultAbi, functionName: "cancelWithdraw", args: [id], chainId: remote.chainId })], "Withdrawal cancelled; the MRV is back in the vault at today's share value.");

  const walletGate = (ready: React.ReactNode) => (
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
        return ready;
      }}
    </ConnectButton.Custom>
  );

  const explorer = remote.explorerUrl;
  const openRequests = requests.filter((r) => !r.completed && !r.cancelled);

  return (
    <div className="br-page has-tabbar">
      <TopNav />
      <main className="br-wrap br-main">
        <div className="br-intro">
          <p className="br-eyebrow">Liquidity · {remote.name}</p>
          <h1 className="br-h1">Provide liquidity to the bridge</h1>
          <p className="br-lede">
            Deposit ERC-20 MRV into the bridge vault on {remote.name}. Transfers from Minerva are paid out of this vault
            {LP_FEE_SHARE ? <>, and {pct(LP_FEE_SHARE.bps)} of every bridge fee is added to it for the people who supply it</> : null}.
          </p>
        </div>

        <section className="lq-stats" aria-label="Vault, read from the chain">
          <div className="lq-stat">
            <span className="lq-k">LP money in the vault</span>
            <span className="lq-v">{lpInventory !== undefined ? `${toMrv(lpInventory, 2)} MRV` : "—"}</span>
          </div>
          <div className="lq-stat">
            <span className="lq-k">Value of one share</span>
            <span className="lq-v">{toMrv(sharePrice, 6)} MRV</span>
          </div>
          <div className="lq-stat">
            <span className="lq-k">Fees paid to LPs</span>
            <span className="lq-v">{paidToLps !== null ? `${toMrv(paidToLps, 4)} MRV` : "—"}</span>
          </div>
          <div className="lq-stat">
            <span className="lq-k">Free to pay transfers</span>
            <span className="lq-v">{available !== undefined ? `${toMrv(available, 2)} MRV` : "—"}</span>
          </div>
        </section>

        <div className="lq-grid">
          <section className="bx-card lq-card" aria-labelledby="lq-deposit">
            <h2 id="lq-deposit" className="lq-h">Deposit</h2>
            <div className="bx-block">
              <div className="bx-block-row">
                <span className="dim">Amount</span>
                {address ? (
                  <button type="button" className="bx-max" onClick={() => setDepositInput(toMrv(balance, 18).replace(/,/g, ""))}>
                    Max {toMrv(balance, 2)}
                  </button>
                ) : null}
              </div>
              <div className="bx-block-main">
                <input
                  className={`mono bx-amount${depositInput ? "" : " empty"}`}
                  inputMode="decimal"
                  placeholder="0"
                  aria-label="MRV to deposit"
                  value={depositInput}
                  onChange={(e) => setDepositInput(e.target.value)}
                />
                <span className="lq-unit">MRV</span>
              </div>
            </div>
            <dl className="lq-rows">
              <dt>You receive</dt>
              <dd className="mono">{depositWei > 0n ? `${toMrv(depositShares, 4)} shares` : "—"}</dd>
              <dt>Minimum</dt>
              <dd className="mono">{toMrv(minDeposit)} MRV</dd>
              <dt>To leave</dt>
              <dd>Request, then collect after {countdown(cooldown)}</dd>
            </dl>
            {depositProblem ? <p className="br-note warn">{depositProblem}</p> : null}
            {walletGate(
              <button type="button" className="bx-primary" disabled={!depositWei || Boolean(depositProblem) || busy !== null} onClick={deposit}>
                {busy === "deposit" ? "Confirm in your wallet…" : allowance < depositWei ? "Approve and deposit" : "Deposit"}
              </button>,
            )}
            {depositWei > 0n && address ? <p className="bx-hint">{allowance < depositWei ? "Two confirmations: approve, then deposit." : "One confirmation."}</p> : null}
          </section>

          <section className="bx-card lq-card" aria-labelledby="lq-position">
            <h2 id="lq-position" className="lq-h">Your position</h2>
            {!address ? (
              <p className="dim">Connect the wallet you deposit from to see its shares and withdrawals.</p>
            ) : (
              <>
                <dl className="lq-rows">
                  <dt>Shares</dt>
                  <dd className="mono">{toMrv(shares, 4)}</dd>
                  <dt>Worth now</dt>
                  <dd className="mono">{toMrv(positionValue, 4)} MRV</dd>
                  <dt>Waiting to be collected</dt>
                  <dd className="mono">{openRequests.length ? `${toMrv(openRequests.reduce((s, r) => s + r.mrvAmount, 0n), 4)} MRV` : pendingShares ? "…" : "none"}</dd>
                </dl>
                {shares > 0n ? (
                  <div className="bx-block">
                    <div className="bx-block-row">
                      <span className="dim">Withdraw</span>
                      <button type="button" className="bx-max" onClick={() => setWithdrawInput(toMrv(positionValue, 18).replace(/,/g, ""))}>
                        All
                      </button>
                    </div>
                    <div className="bx-block-main">
                      <input
                        className={`mono bx-amount${withdrawInput ? "" : " empty"}`}
                        inputMode="decimal"
                        placeholder="0"
                        aria-label="MRV to withdraw"
                        value={withdrawInput}
                        onChange={(e) => setWithdrawInput(e.target.value)}
                      />
                      <span className="lq-unit">MRV</span>
                    </div>
                  </div>
                ) : null}
                {withdrawProblem ? <p className="br-note warn">{withdrawProblem}</p> : null}
                {shares > 0n
                  ? walletGate(
                      <button type="button" className="bx-primary lq-secondary" disabled={!withdrawShares || Boolean(withdrawProblem) || busy !== null} onClick={requestWithdraw}>
                        {busy === "withdraw" ? "Confirm in your wallet…" : "Request withdrawal"}
                      </button>,
                    )
                  : null}
                {requests.length ? (
                  <ul className="lq-requests" aria-label="Your withdrawal requests">
                    {requests.map((r) => {
                      const left = Number(r.unlockTime) - now;
                      const state = r.completed ? "Collected" : r.cancelled ? "Cancelled" : left > 0 ? `Unlocks in ${countdown(left)}` : "Ready to collect";
                      return (
                        <li key={r.id.toString()}>
                          <span>
                            <span className="mono">{toMrv(r.mrvAmount, 4)} MRV</span>
                            <span className="dim"> · #{r.id.toString()} · {state}</span>
                          </span>
                          {!r.completed && !r.cancelled ? (
                            <span className="lq-actions">
                              <button type="button" className="lq-mini" disabled={left > 0 || busy !== null || withdrawalsPaused} onClick={() => complete(r.id)}>
                                Collect
                              </button>
                              <button type="button" className="lq-mini" disabled={busy !== null} onClick={() => cancel(r.id)}>
                                Cancel
                              </button>
                            </span>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </>
            )}
            {note ? <p className={`br-note ${note.tone}`}>{note.text}</p> : null}
          </section>
        </div>

        {LP_FEE_SHARE ? (
          <section className="bx-card lq-card" aria-labelledby="lq-fees">
            <h2 id="lq-fees" className="lq-h">How LPs are paid</h2>
            <p>
              {pct(LP_FEE_SHARE.bps)} of every bridge fee, in both directions, goes to liquidity providers. Once a week the payer{" "}
              <a className="mono" href={`${explorer}/address/${LP_FEE_SHARE.payer}`} target="_blank" rel="noreferrer noopener">
                {truncate(LP_FEE_SHARE.payer, 6, 4)}
              </a>{" "}
              adds that MRV to the vault&apos;s LP money with <span className="mono">replenish</span>. No new shares are created, so every
              share is worth more. Fees count from transfers started since{" "}
              {new Date(LP_FEE_SHARE.countsFrom).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })}. A week
              with no LPs in the vault rolls its share into the next week. There is no promised rate: what LPs earn is what users pay in fees.
            </p>
            {!LP_FEE_SHARE.live ? (
              <p className="br-note warn">The weekly payout is not running yet. Fees from the date above are counted and are paid out with the first payout.</p>
            ) : null}
            {payouts && payouts.length ? (
              <ul className="lq-requests" aria-label="Fee payouts to LPs">
                {payouts.map((p) => (
                  <li key={p.tx}>
                    <span className="mono">{toMrv(p.amount, 4)} MRV</span>
                    <a className="mono" href={`${explorer}/tx/${p.tx}`} target="_blank" rel="noreferrer noopener">
                      block {p.block.toLocaleString("en-US")}
                    </a>
                  </li>
                ))}
              </ul>
            ) : payouts ? (
              <p className="dim">No payouts yet.</p>
            ) : null}
          </section>
        ) : null}

        <section className="bx-card lq-card lq-risk" aria-labelledby="lq-risk">
          <h2 id="lq-risk" className="lq-h">Vault</h2>
          <dl className="lq-rows">
            <dt>Vault</dt>
            <dd>
              <a className="mono" href={`${explorer}/address/${vault}`} target="_blank" rel="noreferrer noopener">
                {truncate(vault, 8, 6)}
              </a>
            </dd>
            <dt>Protocol money in the vault</dt>
            <dd className="mono">{protocolInventory !== undefined ? `${toMrv(protocolInventory, 2)} MRV` : "—"}</dd>
            <dt>Reserved for transfers in progress</dt>
            <dd className="mono">{reserved !== undefined ? `${toMrv(reserved, 2)} MRV` : "—"}</dd>
            <dt>Queued withdrawals</dt>
            <dd className="mono">{queued !== undefined ? `${toMrv(queued, 2)} MRV` : "—"}</dd>
          </dl>
        </section>

        <HealthRow />
      </main>
    </div>
  );
}
