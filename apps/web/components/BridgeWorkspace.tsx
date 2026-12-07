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
  { section: "transfers", href: "/stats", label: "Stats" },
  { section: "transfers", href: "/refer", label: "Refer" },
  { section: "status", href: "/status", label: "Status" },
];

const secondaryItems: Array<{ section: Section; href: string; label: string }> = [
  { section: "history", href: "/history", label: "How a transfer completes" },
  { section: "admin", href: "/admin", label: "Admin" },
];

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
    meaning: `The payout missed its deadline by more than ${DEFAULT_EXPIRY_MARGIN_SECONDS / 60} minutes. Your MRV stays locked until the guardians cancel the transfer.`,
  },
  {
    status: "Cancelled",
    meaning: "The guardians confirmed the transfer will never complete. You can now get your MRV back.",
  },
  { status: "Refundable", meaning: "The cancellation is recorded. The sender can claim the refund." },
  { status: "Refunded", meaning: "The MRV is back with the sender." },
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
          
          <div className="row"><span className="risk">Insufficient liquidity</span><strong>The payout waits. After the deadline the guardians cancel it and the sender is refunded</strong></div>
          <div className="row"><span>Native asset ID</span><strong className="mono">{NATIVE_MRV_ASSET_ID.slice(0, 10)}...</strong></div>
        </div>
      </section>
    </div>
  );
}

function HistoryView() {
  return (
    <section className="card">
      <h2>Steps</h2>
      <div className="rows">
        {bridgeTimeline.map((status, index) => (
          <div className="row" key={status}>
            <span><span className="status-dot" /> Step {index + 1}</span>
            <strong>{status}</strong>
          </div>
        ))}
      </div>
      <h2>If it doesn&apos;t complete</h2>
      <div className="rows">
        {bridgeFailureStates.map((state) => (
          <div className="row" key={state.status}>
            <span className="risk">{state.status}</span>
            <strong>{state.meaning}</strong>
          </div>
        ))}
        <div className="row"><span className="muted">No timer refunds</span><strong>Refunds only happen after a guardian-attested cancellation, so a refund can never race a payout.</strong></div>
      </div>
    </section>
  );
}

function StatusView() {
  return (
    <div className="split">
      <section className="card">
        <h2>Status</h2>
        <div className="rows">
          <div className="row"><span>Bridge</span><strong>Live on {LIVE_MINERVA.name} and {LIVE_REMOTE.name}{LIVE_REMOTE.testnet ? " (test tokens)" : ""}</strong></div>
          <div className="row"><span>Relayer</span><strong>Shown live on the <Link href="/">bridge page</Link></strong></div>
          <div className="row"><span>Guardians</span><strong>{LIVE_MINERVA.threshold} of {LIVE_MINERVA.guardians} sign every payout, on both chains</strong></div>
          <div className="row"><span>Paused</span><strong>Nothing</strong></div>
          <div className="row"><span>Reorgs</span><strong>Payouts wait for final blocks</strong></div>
          <div className="row"><span>Deadline</span><strong>Marked Expired after +{DEFAULT_EXPIRY_MARGIN_SECONDS / 60} min, then refunded</strong></div>
          <div className="row"><span>Refunds</span><strong>After the guardians cancel a transfer</strong></div>
        </div>
        <p className="muted" style={{ marginTop: 16 }}>
          <Link href="/history">How a transfer completes</Link>
        </p>
      </section>
      <section className="card">
        <h2>For developers</h2>
        <div className="rows">
          <div className="row"><span>Guardian signatures</span><strong>ML-DSA-65 on {LIVE_MINERVA.name}, secp256k1 on {LIVE_REMOTE.name}</strong></div>
          <div className="row"><span>Cancellation domain</span><strong className="mono">MINERVA_BRIDGE_CANCEL_V1</strong></div>
          <div className="row"><span>Settlement</span><strong>An attested executed hash moves the escrow into the vault inventories</strong></div>
          <div className="row"><span>Chain IDs</span><strong className="mono">{LIVE_MINERVA.chainId} · {LIVE_REMOTE.chainId}</strong></div>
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
          <p className="br-eyebrow">{active === "admin" ? "Admin" : "Status"}</p>
          <h1 className="br-h1">{TITLES[active]}</h1>
          <p className="br-lede">
            The bridge waits until each block is final, and {LIVE_MINERVA.threshold} of {LIVE_MINERVA.guardians} guardians sign every payout and every refund.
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
  history: "How a transfer completes",
  status: "Bridge status",
  admin: "Admin controls",
};
