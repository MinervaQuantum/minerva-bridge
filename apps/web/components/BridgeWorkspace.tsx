import React from "react";
import {
  Activity,
  ArrowRightLeft,
  Banknote,
  Clock3,
  Gauge,
  History,
  LockKeyhole,
  PauseCircle,
  ShieldCheck,
  WalletCards,
} from "lucide-react";
import {
  DEFAULT_EPOCH_LENGTH_SECONDS,
  DEFAULT_EXPIRY_MARGIN_SECONDS,
  DEFAULT_WITHDRAWAL_COOLDOWN_SECONDS,
  NATIVE_MRV_ASSET_ID,
  defaultBridgeConfig,
  feeBpsForUtilization,
  sepoliaDeploymentAddresses,
} from "@minerva-bridge/bridge-config";

export type Section = "bridge" | "liquidity" | "rewards" | "history" | "status" | "admin";

const navItems: Array<{ section: Section; href: string; label: string; icon: React.ReactNode }> = [
  { section: "bridge", href: "/bridge", label: "Bridge", icon: <ArrowRightLeft size={18} /> },
  { section: "liquidity", href: "/liquidity", label: "Liquidity", icon: <WalletCards size={18} /> },
  { section: "rewards", href: "/rewards", label: "Rewards", icon: <Banknote size={18} /> },
  { section: "history", href: "/history", label: "History", icon: <History size={18} /> },
  { section: "status", href: "/status", label: "Status", icon: <Activity size={18} /> },
  { section: "admin", href: "/admin", label: "Admin", icon: <ShieldCheck size={18} /> },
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

function Sidebar({ active }: { active: Section }) {
  return (
    <aside className="sidebar">
      <div className="brand">
        <div className="brand-mark">Q</div>
        <div>
          <strong>Minerva Bridge</strong>
          <div className="muted">Remote-chain MRV / native MRV</div>
        </div>
      </div>
      <nav className="nav">
        {navItems.map((item) => (
          <a key={item.section} href={item.href} data-active={item.section === active}>
            {item.icon}
            {item.label}
          </a>
        ))}
      </nav>
    </aside>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: "risk" | "danger" }) {
  return (
    <div className="card">
      <p className="muted">{label}</p>
      <div className={`stat-value ${tone ?? ""}`}>{value}</div>
    </div>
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
          <div className="row"><span>Remote MRV available</span><strong>2,500,000 MRV</strong></div>
          <div className="row"><span>Reserved for messages</span><strong>100,000 MRV</strong></div>
          <div className="row"><span>Current utilization</span><strong>{utilizationBps / 100}%</strong></div>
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
            <label htmlFor="deposit">Deposit Ethereum MRV</label>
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
          <div className="row"><span>Available withdrawal liquidity</span><strong>2,500,000 MRV</strong></div>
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
          <div className="row"><span>Bridge</span><strong>Online</strong></div>
          <div className="row"><span>Relayer</span><strong>Healthy</strong></div>
          <div className="row"><span>Guardian mode</span><strong>Devnet single / threshold-ready</strong></div>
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
          <div className="row"><span>Minerva vault</span><strong>Pending deploy</strong></div>
          <div className="row"><span>Sepolia vault</span><strong className="mono">{sepoliaDeploymentAddresses.liquidityVault.slice(0, 10)}...</strong></div>
          <div className="row"><span>Message hash</span><strong className="mono">0x...</strong></div>
          <div className="row"><span>Guardian signatures</span><strong>0 / threshold</strong></div>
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
    <div className="shell">
      <Sidebar active={active} />
      <main className="main">
        <div className="topbar">
          <div>
            <p className="eyebrow">No wMRV / real liquidity</p>
            <h1>Remote-chain MRV and native MRV bridge flow.</h1>
            <p className="muted">Lock native MRV on Minerva or deposit real ERC-20 MRV on Robinhood Chain or Sepolia; relayers wait for finality (the finalized tag on Orbit chains) before executing the destination release.</p>
          </div>
          <a className="button" href="/status"><LockKeyhole size={18} />PQ admin roadmap</a>
        </div>
        <div className="grid">
          <Stat label="Remote MRV available" value="2.5M" />
          <Stat label="Reserved liquidity" value="100K" />
          <Stat label="Current fee" value={`${feeBpsForUtilization(utilizationBps) / 100}%`} />
          <Stat label="Minerva finality" value={`${defaultBridgeConfig.confirmationsMinerva} blocks`} tone="risk" />
        </div>
        <ActiveView active={active} />
      </main>
    </div>
  );
}
