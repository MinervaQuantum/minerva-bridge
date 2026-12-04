/**
 * Which pairing this build of the bridge UI serves. Fixed at build time by NEXT_PUBLIC_BRIDGE_NETWORK
 * (or BRIDGE_NETWORK, passed through by next.config.ts): "mainnet" for Minerva 77139 <-> Robinhood
 * Chain 4663, anything else for the testnet pairing 77138 <-> 46630. The relayer and indexer the UI
 * talks to must serve the same pairing.
 */
export type BridgeNetwork = "mainnet" | "testnet";

export const BRIDGE_NETWORK: BridgeNetwork =
  (process.env.NEXT_PUBLIC_BRIDGE_NETWORK?.trim().toLowerCase() || "testnet") === "mainnet" ? "mainnet" : "testnet";

export const IS_MAINNET = BRIDGE_NETWORK === "mainnet";
