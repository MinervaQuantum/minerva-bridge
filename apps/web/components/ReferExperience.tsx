"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { getAddress } from "viem";
import { useAccount } from "wagmi";
import { ConnectButton } from "@rainbow-me/rainbowkit";
import { TopNav } from "@/components/TopNav";
import { HealthRow } from "@/components/HealthRow";
import { LIVE_REMOTE, REFERRAL_SHARE } from "@/lib/deployments";
import { isEvmAddress, toMrv } from "@/lib/format";
import { referralSuffix } from "@/lib/referral";
import { shortDate, useRewards, type ReferrerStats } from "@/lib/rewards";

const remote = LIVE_REMOTE;

export function ReferExperience() {
  const { address: connected } = useAccount();
  const [typed, setTyped] = useState("");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (connected && !typed) setTyped(connected);
  }, [connected, typed]);

  const valid = isEvmAddress(typed.trim());
  const address = valid ? getAddress(typed.trim()) : null;
  const { data: me, error } = useRewards<ReferrerStats>(address && REFERRAL_SHARE ? `referrals/${address}` : null);
  const link = address ? `${REFERRAL_SHARE?.linkBase ?? ""}?ref=${address}` : "";
  const pct = REFERRAL_SHARE ? REFERRAL_SHARE.bps / 100 : 10;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="br-page has-tabbar">
      <TopNav />
      <main className="br-wrap br-main">
        <div className="br-intro">
          <p className="br-eyebrow">Referrals</p>
          <h1 className="br-h1">Share the bridge, earn part of the fee</h1>
          <p className="br-lede">
            Get {pct}% of the fee on every transfer made through your link, paid weekly in MRV. It costs them nothing extra.
          </p>
        </div>

        {!REFERRAL_SHARE ? <p className="br-note warn">Referrals are mainnet only.</p> : null}

        <div className="lq-grid">
          <section className="bx-card lq-card" aria-labelledby="rf-link">
            <h2 id="rf-link" className="lq-h">Your link</h2>
            <p>We pay this address on {remote.name}, so use one you control there, like your MetaMask address. Minerva addresses won&apos;t work.</p>
            <label className="rf-label" htmlFor="rf-address">
              Your {remote.name} address
            </label>
            <input
              id="rf-address"
              className="rf-input mono"
              placeholder="0x…"
              spellCheck={false}
              autoComplete="off"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
            />
            {typed && !valid ? <p className="br-note warn">That doesn&apos;t look like an address.</p> : null}
            {!connected ? (
              <ConnectButton.Custom>
                {({ openConnectModal }) => (
                  <button type="button" className="br-link" onClick={openConnectModal}>
                    Or connect your wallet
                  </button>
                )}
              </ConnectButton.Custom>
            ) : null}
            {address ? (
              <div className="rf-linkbox">
                <span className="mono rf-linktext">{link}</span>
                <button type="button" className="bx-primary" onClick={copy}>
                  {copied ? "Copied" : "Copy link"}
                </button>
              </div>
            ) : null}
          </section>

          <section className="bx-card lq-card" aria-labelledby="rf-earned">
            <h2 id="rf-earned" className="lq-h">Your referrals</h2>
            {!address ? (
              <p className="dim">Add your address to see what you&apos;ve earned.</p>
            ) : me ? (
              <>
                <dl className="lq-rows">
                  <dt>Referred transfers</dt>
                  <dd className="mono">{me.referredTransfers}</dd>
                  <dt>MRV bridged</dt>
                  <dd className="mono">{toMrv(me.volumeWei, 2)} MRV</dd>
                  <dt>Paid to you</dt>
                  <dd className="mono">{toMrv(me.paidWei, 4)} MRV</dd>
                  <dt>Next payout</dt>
                  <dd className="mono">{toMrv(me.owedWei, 4)} MRV</dd>
                </dl>
                {me.payouts.length ? (
                  <ul className="lq-requests" aria-label="Your referral payouts">
                    {me.payouts.map((p) => (
                      <li key={`${p.periodEnd}-${p.tx ?? p.status}`}>
                        <span className="mono">{toMrv(p.amountWei, 4)} MRV</span>
                        {p.tx ? (
                          <a className="mono" href={`${remote.explorerUrl}/tx/${p.tx}`} target="_blank" rel="noreferrer noopener">
                            {shortDate(p.periodEnd)}
                          </a>
                        ) : (
                          <span>{shortDate(p.periodEnd)}</span>
                        )}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </>
            ) : error ? (
              <p className="br-note warn">Can&apos;t load your earnings right now. Try again in a minute.</p>
            ) : (
              <p className="dim">Loading…</p>
            )}
          </section>
        </div>

        <section className="bx-card lq-card" aria-labelledby="rf-how">
          <h2 id="rf-how" className="lq-h">How it works</h2>
          <ul className="rf-list">
            <li>Someone opens your link. It stays active in their browser for 60 days.</li>
            <li>When they bridge, your address is added to their transaction, so the referral is on-chain. They can see it and remove it.</li>
            <li>
              Every Thursday you get {pct}% of the fees from their transfers. Under {REFERRAL_SHARE ? toMrv(REFERRAL_SHARE.minPayoutWei, 2) : "0.1"} MRV rolls over to
              the next week.
            </li>
            <li>Your own transfers don&apos;t count.</li>
            <li>
              There&apos;s no fixed rate. You earn more when the people you refer bridge more. Totals are on the <Link href="/stats">stats page</Link>.
            </li>
          </ul>
        </section>

        <section className="bx-card lq-card" aria-labelledby="rf-dev">
          <h2 id="rf-dev" className="lq-h">For wallets and apps</h2>
          <p>
            Building your own bridge flow? Append your 20-byte address and the tag <span className="mono">6d727672</span> to the call data of{" "}
            <span className="mono">bridgeToMinerva</span> or <span className="mono">lockNativeMRVTo</span>. The contracts ignore the extra bytes, and the payout
            service reads them.
          </p>
          {address ? <p className="mono rf-linktext">{referralSuffix(address)}</p> : null}
        </section>

        <HealthRow />
      </main>
    </div>
  );
}
