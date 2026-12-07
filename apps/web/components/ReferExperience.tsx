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
          <p className="br-eyebrow">Referrals · paid on {remote.name}</p>
          <h1 className="br-h1">Share the bridge, earn part of the fee</h1>
          <p className="br-lede">
            Send people your link. For every transfer they make through it, in either direction, you receive {pct} % of the bridge fee, paid weekly in MRV
            on {remote.name}. Their fee stays the same: your share comes from the bridge&apos;s own funds.
          </p>
        </div>

        {!REFERRAL_SHARE ? <p className="br-note warn">Referrals are only paid on the mainnet bridge.</p> : null}

        <div className="lq-grid">
          <section className="bx-card lq-card" aria-labelledby="rf-link">
            <h2 id="rf-link" className="lq-h">Your link</h2>
            <p>Payouts go to this address on {remote.name}. Use one you control there, such as your MetaMask address. A Minerva account address will not work.</p>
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
            {typed && !valid ? <p className="br-note warn">That is not an address: 0x followed by 40 hex characters.</p> : null}
            {!connected ? (
              <ConnectButton.Custom>
                {({ openConnectModal }) => (
                  <button type="button" className="br-link" onClick={openConnectModal}>
                    Or connect a wallet to fill it in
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
              <p className="dim">Enter your address to see what your link has earned.</p>
            ) : me ? (
              <>
                <dl className="lq-rows">
                  <dt>Referred transfers</dt>
                  <dd className="mono">{me.referredTransfers}</dd>
                  <dt>MRV they bridged</dt>
                  <dd className="mono">{toMrv(me.volumeWei, 2)} MRV</dd>
                  <dt>Paid to you</dt>
                  <dd className="mono">{toMrv(me.paidWei, 4)} MRV</dd>
                  <dt>Waiting for the next payout</dt>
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
              <p className="br-note warn">The stats service did not answer: {error}</p>
            ) : (
              <p className="dim">Loading…</p>
            )}
          </section>
        </div>

        <section className="bx-card lq-card" aria-labelledby="rf-how">
          <h2 id="rf-how" className="lq-h">How it works</h2>
          <ul className="rf-list">
            <li>Someone opens your link. Their browser remembers it for 60 days; the latest link they opened is the one that counts.</li>
            <li>When they start a transfer, the bridge page adds your address to the end of their deposit transaction, so the referral is recorded on-chain. They see it above the button and can remove it.</li>
            <li>
              Every Thursday at 00:00 UTC you are paid {pct} % of the fees of their completed transfers since the last payout. Amounts under{" "}
              {REFERRAL_SHARE ? toMrv(REFERRAL_SHARE.minPayoutWei, 2) : "0.1"} MRV wait until they add up.
            </li>
            <li>Transfers you send yourself, or send to your own address, do not count.</li>
            <li>
              There is no fixed rate: what you earn depends on how much the people you refer bridge. See the totals on the <Link href="/stats">stats page</Link>.
            </li>
          </ul>
        </section>

        <section className="bx-card lq-card" aria-labelledby="rf-dev">
          <h2 id="rf-dev" className="lq-h">For wallets and apps</h2>
          <p>
            If your app sends bridge transactions itself, append these 24 bytes to the call data of <span className="mono">bridgeToMinerva</span> or{" "}
            <span className="mono">lockNativeMRVTo</span>: your 20-byte address followed by the tag <span className="mono">6d727672</span>. The contracts ignore
            them; the payout service reads them.
          </p>
          {address ? <p className="mono rf-linktext">{referralSuffix(address)}</p> : null}
        </section>

        <HealthRow />
      </main>
    </div>
  );
}
