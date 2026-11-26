"use client";

import { getDefaultConfig } from "@rainbow-me/rainbowkit";
import { sepolia } from "wagmi/chains";
import { http } from "wagmi";
import { defineChain } from "viem";

const SEPOLIA_RPC =
  process.env.NEXT_PUBLIC_SEPOLIA_RPC_URL?.trim() || "https://rpc.sepolia.org";
const MINERVA_RPC =
  process.env.NEXT_PUBLIC_MINERVA_RPC_URL?.trim() || "https://testnet.minervachain.org/rpc";
const MINERVA_EXPLORER = process.env.NEXT_PUBLIC_MINERVA_EXPLORER_URL?.trim() || "";

export const minervaTestnet = defineChain({
  id: 77138,
  name: "Minerva Testnet",
  nativeCurrency: {
    decimals: 18,
    name: "Minerva",
    symbol: "MRV",
  },
  rpcUrls: {
    default: {
      http: [MINERVA_RPC],
    },
    public: {
      http: [MINERVA_RPC],
    },
  },
  blockExplorers: MINERVA_EXPLORER
    ? {
        default: {
          name: "Minerva Explorer",
          url: MINERVA_EXPLORER,
        },
      }
    : undefined,
  testnet: true,
});

// WalletConnect projectId enables the WalletConnect option; injected wallets
// (MetaMask, Rabby, …) work regardless. Set NEXT_PUBLIC_WC_PROJECT_ID to a real
// id from cloud.walletconnect.com for WalletConnect/mobile support.
const WC_PROJECT_ID =
  process.env.NEXT_PUBLIC_WC_PROJECT_ID?.trim() || "minerva-bridge-dev";

export const wagmiConfig = getDefaultConfig({
  appName: "Minerva Bridge",
  projectId: WC_PROJECT_ID,
  chains: [sepolia, minervaTestnet],
  transports: {
    [sepolia.id]: http(SEPOLIA_RPC),
    [minervaTestnet.id]: http(MINERVA_RPC),
  },
  ssr: true,
});
