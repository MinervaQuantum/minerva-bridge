import type { Metadata, Viewport } from "next";
import { Space_Grotesk, Inter, JetBrains_Mono } from "next/font/google";
import "./globals.css";
import { Providers } from "@/components/Providers";
import { ReferralCapture } from "@/lib/referral";

const display = Space_Grotesk({
  subsets: ["latin"],
  display: "swap",
  variable: "--font-display",
});
const body = Inter({
  subsets: ["latin"],
  display: "swap",
  variable: "--font-body",
});
const mono = JetBrains_Mono({
  subsets: ["latin"],
  display: "swap",
  variable: "--font-mono",
});

import { IS_MAINNET } from "@/lib/network";

const SITE_URL =
  process.env.NEXT_PUBLIC_SITE_URL?.trim() || "https://bridge.minervachain.org";

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: "Minerva Bridge",
  description:
    `Move MRV between Robinhood Chain and the Minerva chain. Liquidity-backed, guardian-attested, nothing minted.${IS_MAINNET ? "" : " Testnet with test tokens."}`,
  applicationName: "Minerva Bridge",
  openGraph: {
    type: "website",
    siteName: "Minerva Bridge",
    title: "Minerva Bridge",
    description: "Move MRV between Robinhood Chain and the Minerva chain. Liquidity-backed, guardian-attested, nothing minted.",
  },
  twitter: { card: "summary_large_image" },
};

export const viewport: Viewport = {
  themeColor: "#06071a",
  colorScheme: "dark",
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html
      lang="en"
      className={`${display.variable} ${body.variable} ${mono.variable}`}
    >
      <body>
        <ReferralCapture />
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
