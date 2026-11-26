"use client";

import Image from "next/image";
import { ConnectButton } from "@rainbow-me/rainbowkit";

const LINKS = [
  { href: "/", label: "Bridge", active: true },
  { href: "/liquidity", label: "Liquidity" },
  { href: "/status", label: "Status" },
  { href: "/history", label: "History" },
];

export function TopNav() {
  return (
    <header className="mv-nav">
      <a href="/" className="mv-logo" aria-label="Minerva Bridge — home">
        <Image
          src="/brand/mark.png"
          alt=""
          width={28}
          height={28}
          className="mv-logo-mark"
          priority
        />
        0x<span className="mv-logo-q">Q</span>
        <small>BRIDGE</small>
      </a>
      <nav className="mv-navlinks" aria-label="Primary">
        {LINKS.map((l) => (
          <a key={l.href} href={l.href} data-active={l.active || undefined}>
            {l.label}
          </a>
        ))}
      </nav>
      <ConnectButton
        accountStatus="address"
        chainStatus="icon"
        showBalance={false}
      />
    </header>
  );
}
