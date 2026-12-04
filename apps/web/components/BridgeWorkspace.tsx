import React from "react";
import Link from "next/link";
import { ArrowRightLeft, Banknote, Clock3, Gauge, PauseCircle, ShieldCheck, WalletCards } from "lucide-react";
import {
  DEFAULT_EPOCH_LENGTH_SECONDS,
  DEFAULT_EXPIRY_MARGIN_SECONDS,
  DEFAULT_WITHDRAWAL_COOLDOWN_SECONDS,
  NATIVE_MRV_ASSET_ID,
  defaultBridgeConfig,
  feeBpsForUtilization,
} from "@minerva-bridge/bridge-config";
import { LIVE_MINERVA, LIVE_REMOTE } from "@/lib/deployments";

export type Section = "bridge" | "liquidity" | "rewards" | "history" | "status" | "admin";

const navItems: Array<{ section: Section | "transfers"; href: string; label: string }> = [
  { section: "bridge", href: "/", label: "Bridge" },
  { section: "transfers", href: "/transfers", label: "Transfers" },
  { section: "liquidity", href: "/liquidity", label: "Liquidity" },
  { section: "status", href: "/status", label: "Status" },
];

const secondaryItems: Array<{ section: Section; href: string; label: string }> = [
  { section: "rewards", href: "/rewards", label: "Rewards" },
  { section: "history", href: "/history", label: "How a transfer completes" },
  { section: "admin", href: "/admin", label: "Admin" },
];

const bars = [34, 44, 36, 58, 61, 48, 69, 72, 52, 47, 63, 81, 76, 66, 54, 49, 42, 38];
const utilizationBps = 2500;
const bridgeTimeline = [
  "Created",
  "Source transaction submitted",
  "Waiting for confirmations",
  "Observed by relayer",
  "Attested",
  "Submitted to destination",
  "Executed",
  "Completed",
];

/** Terminal states that are not a success. None of them is reached by a timer alone. */
const bridgeFailureStates: Array<{ status: string; meaning: string }> = [
  {
    status: "Expired",
    meaning: `Destination refused the release after the deadline plus the ${DEFAULT_EXPIRY_MARGIN_SECONDS / 60}-minute margin; the source lock stays until guardians attest a cancellation.`,
  },
  {
    status: "Cancelled",
    meaning: "Guardians attested that the message will never execute; the refund is now available on the source chain.",
  },
  { status: "Refundable", meaning: "Cancellation recorded on the source vault; the sender can claim the refund." },
  { status: "Refunded", meaning: "Refund paid from the source vault's escrow." },
];

const days = (seconds: number) => `${Math.round(seconds / 86400)} days`;

function Header({ active }: { active: Section }) {
  return (
    <header className="ws-nav">
      <div className="br-wrap ws-nav-row">
        <Link href="/" className="br-wordmark" aria-label="Minerva Bridge home">
          <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true">
            <circle cx="11" cy="11" r="9.5" fill="none" stroke="var(--accent)" strokeWidth="1.5" />
            <path d="M6 15 L11 6 L16 15" fill="none" stroke="var(--ink)" strokeWidth="1.5" />
          </svg>
          Minerva Bridge
        </Link>
        <nav className="br-navlinks" aria-label="Bridge sections">
          {navItems.map((item) => (
            <Link key={item.href} href={item.href} data-active={item.section === active || undefined}>
              {item.label}
            </Link>
          ))}
        </nav>
        <nav className="br-navlinks" aria-label="More" style={{ marginLeft: "auto" }}>
          {secondaryItems.map((item) => (
            <Link key={item.href} href={item.href} data-active={item.section === active || undefined}>
              {item.label}
            </Link>
          ))}
        </nav>
      </div>
    </header>
  );
}

function BridgeView() {
  return (
    <div className="split">
      <section className="card">
        <h2>Bridge MRV</h2>
        <form className="form">
          <div className="segmented">
            <button type="button">Remote MRV to native MRV</button>
            <button type="button">Native MRV to remote MRV</button>
          </div>
          <div className="field">
            <label htmlFor="amount">Amount</label>
            <input className="control" id="amount" placeholder="10000.00 MRV" />
          </div>
          <div className="field">
            <label htmlFor="recipient">Recipient</label>
            <input className="control" id="recipient" placeholder="0x..." />
          </div>
          <div className="row">
            <span className="muted">Estimated fee</span>
            <strong>{feeBpsForUtilization(utilizationBps) / 100}%</strong>
          </div>
          <div className="row">
            <span className="muted">Estimated finality</span>
            <strong>{defaultBridgeConfig.confirmationsSepolia} Sepolia confirmations, the finalized tag on Robinhood Chain, {defaultBridgeConfig.confirmationsMinerva} Minerva confirmations</strong>
          </div>
          <div className="row">
            <span className="muted">Estimated receive</span>
            <strong>Amount minus bridge fee</strong>
          </div>
          <button className="button primary" type="button">
            <ArrowRightLeft size={18} />
            Prepare transfer
          </button>
        </form>
      </section>
      <section className="card">
        <h2>Liquidity-Backed Route</h2>
        <p className="muted">Minerva uses real ERC-20 MRV liquidity supplied by MRV holders on each remote chain (Robinhood Chain, Sepolia); there is no wrapped MRV token.</p>
        <div className="timeline">
          <div className="row"><span>Remote MRV available</span><strong>read from the vault on the bridge page</strong></div>
          <div className="row"><span>Reserved for in-flight messages</span><strong>read from the vault ledger</strong></div>
          
          <div className="row"><span className="risk">Insufficient liquidity</span><strong>Release waits; after the deadline it expires and guardians attest a cancellation before any refund</strong></div>
          <div className="row"><span>Native asset ID</span><strong className="mono">{NATIVE_MRV_ASSET_ID.slice(0, 10)}...</strong></div>
        </div>
      </section>
    </div>
  );
}

function LiquidityView() {
  return (
    <div className="split">
      <section className="card">
        <h2>Liquidity Vault</h2>
        <form className="form">
          <div className="field">
            <label htmlFor="deposit">Deposit ERC-20 MRV</label>
            <input className="control" id="deposit" placeholder="25000 MRV" />
          </div>
          <div className="button-row">
            <button className="button primary" type="button"><WalletCards size={18} />Deposit</button>
            <button className="button" type="button"><Clock3 size={18} />Request withdrawal</button>
            <button className="button" type="button">Complete</button>
            <button className="button" type="button">Cancel</button>
          </div>
          <p className="muted">
            A withdrawal burns your shares when you request it and locks the MRV amount at that moment, so later losses or
            gains do not change it. It completes after the {days(DEFAULT_WITHDRAWAL_COOLDOWN_SECONDS)} cooldown once
            uncommitted inventory covers it; cancelling restores the shares.
          </p>
        </form>
      </section>
      <section className="card">
        <h2>LP Position</h2>
        <div className="rows">
          <div className="row"><span>Deposited MRV</span><strong>0</strong></div>
          <div className="row"><span>Active shares</span><strong>0</strong></div>
          <div className="row"><span>Pending withdrawal</span><strong>0</strong></div>
          <div className="row"><span>Available withdrawal liquidity</span><strong>—</strong></div>
        </div>
        <h2>Vault Ledger</h2>
        <p className="muted">Vault balance always equals LP inventory + protocol inventory + queued withdrawals; releases draw protocol inventory first.</p>
        <div className="rows">
          <div className="row"><span>LP inventory</span><strong>—</strong></div>
          <div className="row"><span>Protocol inventory</span><strong>—</strong></div>
          <div className="row"><span>Queued withdrawals</span><strong>—</strong></div>
          <div className="row"><span>Reserved for in-flight messages</span><strong>—</strong></div>
        </div>
      </section>
    </div>
  );
}

function RewardsView() {
  return (
    <div className="split">
      <section className="card">
        <h2>ETH Epoch Rewards</h2>
        <p className="muted">
          ETH rewards are split per {days(DEFAULT_EPOCH_LENGTH_SECONDS)} epoch by time-weighted share: what you held, for
          how long. Joining late earns less, leaving early earns less, and an epoch with no depositors rolls its ETH into
          the next one. The preview is exactly what claim pays.
        </p>
        <div className="bars">
          {bars.map((height, index) => <span key={index} style={{ height: `${height}%` }} />)}
        </div>
      </section>
      <section className="card">
        <h2>Claim</h2>
        <div className="rows">
          <div className="row"><span>Current epoch</span><strong>#1</strong></div>
          <div className="row"><span>Distributable this epoch</span><strong>0 ETH</strong></div>
          <div className="row"><span>Your share-seconds</span><strong>0</strong></div>
          <div className="row"><span>Claimable (preview = claim)</span><strong>0 ETH</strong></div>
        </div>
        <button className="button primary" type="button"><Banknote size={18} />Claim ETH</button>
      </section>
    </div>
  );
}

function HistoryView() {
  return (
    <section className="card">
      <h2>Status Timeline</h2>
      <div className="rows">
        {bridgeTimeline.map((status, index) => (
          <div className="row" key={status}>
            <span><span className="status-dot" /> Step {index + 1}</span>
            <strong>{status}</strong>
          </div>
        ))}
      </div>
      <h2>If It Does Not Complete</h2>
      <div className="rows">
        {bridgeFailureStates.map((state) => (
          <div className="row" key={state.status}>
            <span className="risk">{state.status}</span>
            <strong>{state.meaning}</strong>
          </div>
        ))}
        <div className="row"><span className="muted">No timer refunds</span><strong>A refund never races a release: the source vault refunds only after a guardian-attested cancellation.</strong></div>
      </div>
    </section>
  );
}

function StatusView() {
  return (
    <div className="split">
      <section className="card">
        <h2>Bridge Status</h2>
        <div className="rows">
          <div className="row"><span>Bridge</span><strong>Live on {LIVE_MINERVA.name} {LIVE_MINERVA.chainId} and {LIVE_REMOTE.name} {LIVE_REMOTE.chainId}{LIVE_REMOTE.testnet ? ", test tokens only" : ""}</strong></div>
          <div className="row"><span>Relayer</span><strong>Status read live on the bridge page</strong></div>
          <div className="row"><span>Guardian mode</span><strong>Threshold, {LIVE_MINERVA.threshold} of {LIVE_MINERVA.guardians} on both chains (ML-DSA-65 on Minerva)</strong></div>
          <div className="row"><span>Paused states</span><strong>None</strong></div>
          <div className="row"><span>Reorg safety</span><strong>Finality wait required</strong></div>
          <div className="row"><span>Release deadline</span><strong>Refused once passed; Expired after +{DEFAULT_EXPIRY_MARGIN_SECONDS / 60} min</strong></div>
          <div className="row"><span>Cancellation</span><strong>Guardian-attested (MINERVA_BRIDGE_CANCEL_V1)</strong></div>
          <div className="row"><span>Settlement</span><strong>Guardian-attested executed hash moves escrow to inventories</strong></div>
        </div>
      </section>
      <section className="card">
        <h2>Developer Diagnostics</h2>
        <div className="rows">
          <div className="row"><span>Minerva vault</span><strong className="mono">{LIVE_MINERVA.nativeBridgeVault}</strong></div>
          <div className="row"><span>{LIVE_REMOTE.name} vault</span><strong className="mono">{LIVE_REMOTE.liquidityVault}</strong></div>
          <div className="row"><span>Deposit adapter</span><strong className="mono">{LIVE_REMOTE.depositAdapter}</strong></div>
          <div className="row"><span>MRV token</span><strong className="mono">{LIVE_REMOTE.mrvToken}</strong></div>
          <div className="row"><span>Deployment records</span><strong className="mono">bridge/deployments/</strong></div>
        </div>
      </section>
    </div>
  );
}

function AdminView() {
  return (
    <div className="split">
      <section className="card">
        <h2>Admin Controls</h2>
        <div className="button-row">
          <button className="button" type="button"><PauseCircle size={18} />Pause releases</button>
          <button className="button" type="button"><Gauge size={18} />Update caps</button>
          <button className="button" type="button"><Banknote size={18} />Deposit rewards</button>
          <button className="button" type="button"><ShieldCheck size={18} />Settle epoch</button>
          <button className="button" type="button"><Clock3 size={18} />Attest cancellation</button>
        </div>
      </section>
      <section className="card">
        <h2>Production Gate</h2>
        <p className="danger">Production bridge admin must not be secured by a single EOA.</p>
        <p className="muted">Minerva-side authority should land on a Minerva PQ account/control address; remote-chain roles (Robinhood Chain, Sepolia) can start multisig/timelock and migrate toward PQ-ready governance.</p>
      </section>
    </div>
  );
}

function ActiveView({ active }: { active: Section }) {
  if (active === "liquidity") return <LiquidityView />;
  if (active === "rewards") return <RewardsView />;
  if (active === "history") return <HistoryView />;
  if (active === "status") return <StatusView />;
  if (active === "admin") return <AdminView />;
  return <BridgeView />;
}

export function BridgeWorkspace({ active = "bridge" }: { active?: Section }) {
  return (
    <div className="br-page">
      <Header active={active} />
      <main className="br-wrap ws-main">
        <div className="br-intro">
          <p className="br-eyebrow">Liquidity-backed · no wrapped MRV</p>
          <h1 className="br-h1">{TITLES[active]}</h1>
          <p className="br-lede">
            Lock native MRV on Minerva or deposit ERC-20 MRV on Robinhood Chain; the relayer waits for finality (the finalized tag on Orbit chains, {LIVE_MINERVA.confirmations} Minerva blocks) and guardians attest every release and cancellation.
          </p>
        </div>
        <ActiveView active={active} />
      </main>
    </div>
  );
}

const TITLES: Record<Section, string> = {
  bridge: "Bridge MRV",
  liquidity: "Liquidity vault",
  rewards: "Epoch rewards",
  history: "How a transfer completes, and how it fails safely",
  status: "Bridge status",
  admin: "Admin controls",
};
