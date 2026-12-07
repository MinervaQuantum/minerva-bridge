"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { ConnectButton } from "@rainbow-me/rainbowkit";
import { useMinervaWallet } from "@/lib/minerva-wallet";
import { truncate } from "@/lib/format";
import { LIVE_MINERVA } from "@/lib/deployments";
import { IS_MAINNET } from "@/lib/network";

const LINKS = [
  { href: "/", label: "Bridge" },
  { href: "/transfers", label: "Transfers" },
  { href: "/liquidity", label: "Liquidity" },
  { href: "/stats", label: "Stats" },
  { href: "/refer", label: "Refer" },
  { href: "/status", label: "Status" },
];

function Dot({ tone }: { tone: "ok" | "warn" | "muted" }) {
  const fill = tone === "ok" ? "var(--ok)" : tone === "warn" ? "var(--warn)" : "var(--ink-3)";
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
      <circle cx="5" cy="5" r="5" fill={fill} />
    </svg>
  );
}

export function Wordmark() {
  return (
    <Link href="/" className="br-wordmark" aria-label="Minerva Bridge home">
      <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true">
        <circle cx="11" cy="11" r="9.5" fill="none" stroke="var(--accent)" strokeWidth="1.5" />
        <path d="M6 15 L11 6 L16 15" fill="none" stroke="var(--ink)" strokeWidth="1.5" />
      </svg>
      Minerva Bridge
    </Link>
  );
}

export function NavLinks({ active, className = "br-navlinks", label = "Bridge sections" }: { active?: string; className?: string; label?: string }) {
  const pathname = usePathname();
  const current = active ?? pathname ?? "/";
  return (
    <nav aria-label={label} className={className}>
      {LINKS.map((link) => {
        const isActive = link.href === "/" ? current === "/" || current === "/bridge" : current.startsWith(link.href);
        return (
          <Link key={link.href} href={link.href} data-active={isActive || undefined}>
            {link.label}
          </Link>
        );
      })}
    </nav>
  );
}

function WalletMenu() {
  const minerva = useMinervaWallet();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <ConnectButton.Custom>
      {({ account, chain, openConnectModal, openAccountModal, openChainModal, mounted }) => {
        const evmConnected = mounted && Boolean(account) && Boolean(chain);
        const connectedCount = (evmConnected ? 1 : 0) + (minerva.address ? 1 : 0);
        const label =
          connectedCount === 0
            ? "Connect wallet"
            : connectedCount === 2
              ? "Both wallets connected"
              : evmConnected
                ? `${chain?.unsupported ? "Wrong network" : chain?.name ?? "Wallet"} · ${truncate(account?.address, 6, 4)}`
                : `Minerva Wallet · ${truncate(minerva.address ?? undefined, 6, 4)}`;
        const tone = connectedCount === 0 ? "muted" : chain?.unsupported ? "warn" : "ok";
        return (
          <div className="br-menu" ref={ref}>
            <button type="button" className="br-walletchip" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
              <Dot tone={tone} />
              <span>{label}</span>
              <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                <path d="M2.5 4.5 L6 8 L9.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
            {open ? (
              <div className="br-menu-panel" role="menu" aria-label="Wallets">
                <div className="br-menu-row">
                  <div>
                    <span className="br-menu-title">Robinhood Chain wallet</span>
                    <span className="br-step-detail">{evmConnected ? `${chain?.unsupported ? "Wrong network" : chain?.name} · ${truncate(account?.address, 6, 4)}` : "MetaMask, Rabby or any EVM wallet. Pays and receives ERC-20 MRV."}</span>
                  </div>
                  {evmConnected ? (
                    <button type="button" className="br-btn ghost" role="menuitem" onClick={() => { setOpen(false); (chain?.unsupported ? openChainModal : openAccountModal)(); }}>
                      {chain?.unsupported ? "Switch" : "Manage"}
                    </button>
                  ) : (
                    <button type="button" className="br-btn" role="menuitem" onClick={() => { setOpen(false); openConnectModal(); }}>
                      Connect
                    </button>
                  )}
                </div>
                <div className="br-menu-row">
                  <div>
                    <span className="br-menu-title">Minerva Wallet</span>
                    <span className="br-step-detail">{minerva.address ? `${LIVE_MINERVA.name} · ${truncate(minerva.address, 6, 4)}` : minerva.installed ? "Signs the Minerva side with a post-quantum key." : "Browser extension for the Minerva side. Not installed."}</span>
                  </div>
                  {minerva.address ? (
                    <span className="br-pill ok">Connected</span>
                  ) : (
                    <button type="button" className="br-btn" role="menuitem" disabled={minerva.connecting} onClick={() => { setOpen(false); void minerva.connect(); }}>
                      {minerva.installed ? (minerva.connecting ? "Connecting…" : "Connect") : "Install"}
                    </button>
                  )}
                </div>
              </div>
            ) : null}
          </div>
        );
      }}
    </ConnectButton.Custom>
  );
}

/** Optional history control: the clock button in the nav that opens the transfers drawer. */
export type HistoryControl = { open: boolean; onToggle: () => void; active: number };

export function TopNav({ history }: { history?: HistoryControl }) {
  return (
    <>
      <header className="br-nav">
        <div className="br-wrap br-nav-row">
          <Wordmark />
          <NavLinks />
          <div className="br-nav-right">
            {IS_MAINNET ? (
              <span className="br-pill ok" title={`Minerva mainnet, chain ${LIVE_MINERVA.chainId}`}>
                <Dot tone="ok" />
                Mainnet
              </span>
            ) : (
              <span className="br-pill warn">
                <Dot tone="warn" />
                Testnet · test tokens only
              </span>
            )}
            <WalletMenu />
            {history ? (
              <button type="button" className="bx-iconbtn" aria-label="Your transfers" aria-expanded={history.open} onClick={history.onToggle}>
                <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                  <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
                  <path d="M8 4.5 V8 L10.5 9.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                </svg>
                {history.active > 0 ? <span className="bx-badge" aria-label={`${history.active} recent`}>{history.active}</span> : null}
              </button>
            ) : null}
          </div>
        </div>
      </header>
      <NavLinks className="bx-tabbar" label="Bridge sections (phone)" />
    </>
  );
}
