"use client";

import Link from "next/link";
import { TopNav } from "@/components/TopNav";
import { HealthRow } from "@/components/HealthRow";
import { LIVE_REMOTE } from "@/lib/deployments";
import { toMrv, truncate } from "@/lib/format";
import { shortDate, useRewards, type RewardStats } from "@/lib/rewards";

const remote = LIVE_REMOTE;

function Stat({ k, v }: { k: string; v: string }) {
  return (
    <div className="lq-stat">
      <span className="lq-k">{k}</span>
      <span className="lq-v">{v}</span>
    </div>
  );
}

const mrv = (wei: string | undefined, digits = 2) => (wei !== undefined ? `${toMrv(wei, digits)} MRV` : "—");

/** Weekly bars, scaled to the largest week. Pure HTML so it needs no chart library. */
function WeekBars({ weeks, pick, label }: { weeks: RewardStats["weeks"]; pick: (w: RewardStats["weeks"][number]) => bigint; label: string }) {
  const values = weeks.map(pick);
  const max = values.reduce((a, b) => (b > a ? b : a), 0n);
  return (
    <figure className="st-chart" aria-label={label}>
      <div className="st-bars">
        {weeks.map((w, i) => {
          const pctHeight = max > 0n ? Number((values[i] * 1000n) / max) / 10 : 0;
          return (
            <div key={w.end} className="st-bar" title={`Week to ${shortDate(w.end)}: ${toMrv(values[i], 2)} MRV, ${w.count} transfers`}>
              <span className="st-fill" style={{ height: `${Math.max(pctHeight, values[i] > 0n ? 3 : 0)}%` }} />
            </div>
          );
        })}
      </div>
      <figcaption className="st-axis">
        <span>{weeks.length ? shortDate(weeks[0].start) : ""}</span>
        <span>{label}</span>
        <span>{weeks.length ? shortDate(weeks[weeks.length - 1].end) : ""}</span>
      </figcaption>
    </figure>
  );
}

export function StatsExperience() {
  const { data: s, error } = useRewards<RewardStats>("stats");
  const explorer = remote.explorerUrl;
  const out = s?.transfers.byDirection.minerva_to_robinhood;
  const inn = s?.transfers.byDirection.robinhood_to_minerva;

  return (
    <div className="br-page has-tabbar">
      <TopNav />
      <main className="br-wrap br-main">
        <div className="br-intro">
          <p className="br-eyebrow">Stats</p>
          <h1 className="br-h1">Bridge in numbers</h1>
          <p className="br-lede">Every completed transfer, what it cost, and where the fees went. Updated every minute.</p>
        </div>

        {error && !s ? <p className="br-note warn">Stats are unavailable right now. Try again in a minute.</p> : null}

        <section className="lq-stats" aria-label="Totals">
          <Stat k="Transfers" v={s ? s.transfers.count.toLocaleString("en-US") : "—"} />
          <Stat k="MRV bridged" v={mrv(s?.transfers.volumeWei)} />
          <Stat k="Fees" v={mrv(s?.transfers.feesWei, 4)} />
          <Stat k="Paid to LPs" v={mrv(s?.lpShare.paidTotalWei, 4)} />
          <Stat k="Paid to referrers" v={s?.referral ? mrv(s.referral.paidTotalWei, 4) : "—"} />
          <Stat k="Pool size" v={mrv(s?.vault.lpInventoryWei)} />
        </section>

        <section className="bx-card lq-card" aria-labelledby="st-weeks">
          <h2 id="st-weeks" className="lq-h">The last 12 weeks</h2>
          {s ? (
            <>
              <WeekBars weeks={s.weeks} pick={(w) => BigInt(w.volumeWei)} label="MRV bridged per week" />
              <WeekBars weeks={s.weeks} pick={(w) => BigInt(w.feesWei)} label="Fees per week" />
            </>
          ) : (
            <p className="dim">Loading…</p>
          )}
          <p className="dim">Weeks end Thursday 00:00 UTC, when payouts go out.</p>
        </section>

        <div className="lq-grid">
          <section className="bx-card lq-card" aria-labelledby="st-dir">
            <h2 id="st-dir" className="lq-h">By direction</h2>
            <dl className="lq-rows">
              <dt>Minerva → {remote.name}</dt>
              <dd className="mono">{out ? `${out.count} · ${toMrv(out.volumeWei, 2)} MRV` : "—"}</dd>
              <dt>{remote.name} → Minerva</dt>
              <dd className="mono">{inn ? `${inn.count} · ${toMrv(inn.volumeWei, 2)} MRV` : "—"}</dd>
              <dt>Fees on Minerva</dt>
              <dd className="mono">{mrv(out?.feesWei, 4)}</dd>
              <dt>Fees on {remote.name}</dt>
              <dd className="mono">{mrv(inn?.feesWei, 4)}</dd>
            </dl>
          </section>

          <section className="bx-card lq-card" aria-labelledby="st-vault">
            <h2 id="st-vault" className="lq-h">Pool on {remote.name}</h2>
            <dl className="lq-rows">
              <dt>From LPs</dt>
              <dd className="mono">{mrv(s?.vault.lpInventoryWei)}</dd>
              <dt>Bridge&apos;s own</dt>
              <dd className="mono">{mrv(s?.vault.protocolInventoryWei)}</dd>
              <dt>Available now</dt>
              <dd className="mono">{mrv(s?.vault.availableWei)}</dd>
              <dt>Value of one share</dt>
              <dd className="mono">{s ? `${toMrv(s.vault.shareValueWei, 6)} MRV` : "—"}</dd>
            </dl>
          </section>
        </div>

        <div className="lq-grid">
          <section className="bx-card lq-card" aria-labelledby="st-lp">
            <h2 id="st-lp" className="lq-h">Paid to LPs</h2>
            <p>
              {s && s.lpShare.bps !== 5000 ? `${s.lpShare.bps / 100}%` : "Half"} of every fee goes to LPs. Next payout{" "}
              {s ? new Date(s.lpShare.nextPayoutAt).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }) + " UTC" : "—"}, with{" "}
              {mrv(s?.lpShare.owedWei, 4)} so far.
            </p>
            {s && s.lpShare.payouts.length ? (
              <ul className="lq-requests" aria-label="LP payouts">
                {s.lpShare.payouts.map((p) => (
                  <li key={p.periodEnd}>
                    <span className="mono">{toMrv(p.amountWei, 4)} MRV</span>
                    {p.tx ? (
                      <a className="mono" href={`${explorer}/tx/${p.tx}`} target="_blank" rel="noreferrer noopener">
                        {shortDate(p.periodEnd)}
                      </a>
                    ) : (
                      <span>{shortDate(p.periodEnd)}</span>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="dim">No payouts yet.</p>
            )}
            <Link className="br-link" href="/liquidity">
              Provide liquidity
            </Link>
          </section>

          <section className="bx-card lq-card" aria-labelledby="st-ref">
            <h2 id="st-ref" className="lq-h">Referrals</h2>
            {s?.referral ? (
              <dl className="lq-rows">
                <dt>Referrers</dt>
                <dd className="mono">{s.referral.referrers}</dd>
                <dt>Referred transfers</dt>
                <dd className="mono">{s.referral.referredTransfers}</dd>
                <dt>Share of the fee</dt>
                <dd className="mono">{s.referral.bps / 100}%</dd>
                <dt>Waiting to be paid</dt>
                <dd className="mono">{mrv(s.referral.owedWei, 4)}</dd>
              </dl>
            ) : (
              <p className="dim">{s ? "No referrals on this network." : "Loading…"}</p>
            )}
            <Link className="br-link" href="/refer">
              Get your referral link
            </Link>
          </section>
        </div>

        {s ? (
          <p className="dim">
            Payer <span className="mono">{truncate(s.lpShare.payer, 6, 4)}</span> · updated {new Date(s.updatedAt).toLocaleTimeString("en-GB")}
          </p>
        ) : null}
        <HealthRow />
      </main>
    </div>
  );
}
