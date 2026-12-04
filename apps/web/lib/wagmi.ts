"use client";

import { getDefaultConfig } from "@rainbow-me/rainbowkit";
import { sepolia } from "wagmi/chains";
import { http } from "wagmi";
import { defineChain, type Chain } from "viem";
import { remoteChainProfiles, type RemoteChainKey } from "@minerva-bridge/bridge-config";
import { IS_MAINNET } from "@/lib/network";

const SEPOLIA_RPC =
  process.env.NEXT_PUBLIC_SEPOLIA_RPC_URL?.trim() || "https://rpc.sepolia.org";
const ROBINHOOD_TESTNET_RPC =
  process.env.NEXT_PUBLIC_ROBINHOOD_TESTNET_RPC_URL?.trim() || remoteChainProfiles["robinhood-testnet"].rpcUrl;
const ROBINHOOD_RPC = process.env.NEXT_PUBLIC_ROBINHOOD_RPC_URL?.trim() || remoteChainProfiles.robinhood.rpcUrl;
const MINERVA_RPC =
  process.env.NEXT_PUBLIC_MINERVA_RPC_URL?.trim() || (IS_MAINNET ? "https://mainnet.minervachain.org/rpc" : "https://testnet.minervachain.org/rpc");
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

/** Minerva mainnet (chain 77139), the same RPC/explorer variables point here when the build is mainnet. */
export const minervaMainnet = defineChain({
  id: 77139,
  name: "Minerva",
  nativeCurrency: { decimals: 18, name: "Minerva", symbol: "MRV" },
  rpcUrls: { default: { http: [MINERVA_RPC] }, public: { http: [MINERVA_RPC] } },
  blockExplorers: MINERVA_EXPLORER ? { default: { name: "Minerva Explorer", url: MINERVA_EXPLORER } } : undefined,
});

/** The Minerva chain this build serves. */
export const minervaChain: Chain = IS_MAINNET ? minervaMainnet : minervaTestnet;

/** Robinhood Chain Testnet: Arbitrum Orbit rollup settling to Sepolia, gas in Sepolia ETH. */
export const robinhoodTestnet = defineChain({
  id: remoteChainProfiles["robinhood-testnet"].chainId,
  name: remoteChainProfiles["robinhood-testnet"].name,
  nativeCurrency: { decimals: 18, name: "Sepolia Ether", symbol: "ETH" },
  rpcUrls: { default: { http: [ROBINHOOD_TESTNET_RPC] }, public: { http: [ROBINHOOD_TESTNET_RPC] } },
  blockExplorers: { default: { name: "Blockscout", url: remoteChainProfiles["robinhood-testnet"].explorerUrl } },
  testnet: true,
});

/** Robinhood Chain: Arbitrum Orbit rollup settling to Ethereum, gas in ETH. */
export const robinhoodChain = defineChain({
  id: remoteChainProfiles.robinhood.chainId,
  name: remoteChainProfiles.robinhood.name,
  nativeCurrency: { decimals: 18, name: "Ether", symbol: "ETH" },
  rpcUrls: { default: { http: [ROBINHOOD_RPC] }, public: { http: [ROBINHOOD_RPC] } },
  blockExplorers: { default: { name: "Blockscout", url: remoteChainProfiles.robinhood.explorerUrl } },
});

/** wagmi chain definitions for the remote chains the bridge knows about. */
export const remoteWagmiChains: Record<RemoteChainKey, Chain> = {
  sepolia,
  "robinhood-testnet": robinhoodTestnet,
  robinhood: robinhoodChain,
  ethereum: { ...sepolia, id: 1, name: "Ethereum", testnet: false } as Chain,
};

// WalletConnect projectId enables the WalletConnect option; injected wallets
// (MetaMask, Rabby, …) work regardless. Set NEXT_PUBLIC_WC_PROJECT_ID to a real
// id from cloud.walletconnect.com for WalletConnect/mobile support.
const WC_PROJECT_ID =
  process.env.NEXT_PUBLIC_WC_PROJECT_ID?.trim() || "minerva-bridge-dev";

export const wagmiConfig = getDefaultConfig({
  appName: "Minerva Bridge",
  projectId: WC_PROJECT_ID,
  chains: IS_MAINNET ? [robinhoodChain, minervaMainnet, sepolia, robinhoodTestnet] : [sepolia, robinhoodTestnet, robinhoodChain, minervaTestnet],
  transports: {
    [sepolia.id]: http(SEPOLIA_RPC),
    [robinhoodTestnet.id]: http(ROBINHOOD_TESTNET_RPC),
    [robinhoodChain.id]: http(ROBINHOOD_RPC),
    [minervaTestnet.id]: http(MINERVA_RPC),
    [minervaMainnet.id]: http(MINERVA_RPC),
  },
  ssr: true,
});
