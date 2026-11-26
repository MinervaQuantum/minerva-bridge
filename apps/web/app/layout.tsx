import type { Metadata, Viewport } from "next";
import { Space_Grotesk, Inter, JetBrains_Mono } from "next/font/google";
import "./globals.css";
import { Providers } from "@/components/Providers";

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

const SITE_URL =
  process.env.NEXT_PUBLIC_SITE_URL?.trim() || "https://bridge.minervachain.org";

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: "Minerva Bridge — MRV across Robinhood Chain, Sepolia and Minerva",
  description:
    "Minerva Bridge is the liquidity-backed bridge for MRV between Minerva and its remote chains: Robinhood Chain (Arbitrum Orbit) and Ethereum Sepolia. No wrapped MRV.",
  applicationName: "Minerva Bridge",
  openGraph: {
    type: "website",
    siteName: "Minerva Bridge",
    title: "Minerva Bridge — MRV across Robinhood Chain, Sepolia and Minerva",
    description:
      "Liquidity-backed MRV bridge: ERC-20 MRV on Robinhood Chain or Sepolia ↔ Minerva native MRV. No wrapped MRV.",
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
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
