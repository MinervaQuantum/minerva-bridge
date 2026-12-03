import { remoteChainProfiles, type RemoteChainKey } from "@minerva-bridge/bridge-config";
import minervaTestnet from "../../../deployments/minerva-testnet.json";
import robinhoodTestnet from "../../../deployments/robinhood-testnet.json";

type Hex = `0x${string}`;

/**
 * The live testnet pairing, read from the deployment records in `bridge/deployments/`.
 * The indexer's `/bridge/config` overrides these when it is reachable; without it the app
 * still talks to the right contracts.
 */
export const LIVE_MINERVA = {
  chainId: minervaTestnet.chainId,
  name: "Minerva testnet",
  rpcUrl: process.env.NEXT_PUBLIC_MINERVA_RPC_URL?.trim() || "https://testnet.minervachain.org/rpc",
  explorerUrl: process.env.NEXT_PUBLIC_MINERVA_EXPLORER_URL?.trim() || "https://testnet.minervachain.org/explorer",
  nativeBridgeVault: minervaTestnet.contracts.nativeBridgeVault as Hex,
  messageRegistry: minervaTestnet.contracts.messageRegistry as Hex,
  guardianVerifier: minervaTestnet.contracts.guardianVerifier as Hex,
  confirmations: Number(process.env.NEXT_PUBLIC_MINERVA_CONFIRMATIONS ?? 6),
  blockTimeSeconds: 11,
  guardians: minervaTestnet.guardians.length,
  threshold: minervaTestnet.threshold,
  minBridgeAmountWei: minervaTestnet.config.minBridgeAmountWei,
  maxSingleTransferWei: minervaTestnet.config.maxSingleTransferWei,
  dailyTransferCapWei: minervaTestnet.config.dailyTransferCapWei,
  bridgeFeeBps: minervaTestnet.config.bridgeFeeBps,
} as const;

const robinhoodProfile = remoteChainProfiles["robinhood-testnet"];

export const LIVE_REMOTE = {
  key: "robinhood-testnet" as RemoteChainKey,
  name: robinhoodTestnet.chainName,
  chainId: robinhoodTestnet.chainId,
  testnet: true,
  rollup: true,
  explorerUrl: robinhoodProfile.explorerUrl,
  finalityDescription: "node finalized tag, at least 64 blocks behind the head",
  expectedFinalitySeconds: robinhoodProfile.expectedFinalitySeconds,
  blockTimeSeconds: robinhoodProfile.blockTimeSeconds,
  mrvToken: robinhoodTestnet.mrvToken as Hex,
  depositAdapter: robinhoodTestnet.contracts.depositAdapter as Hex,
  liquidityVault: robinhoodTestnet.contracts.vault as Hex,
  messageRegistry: robinhoodTestnet.contracts.messageRegistry as Hex,
  guardianManager: robinhoodTestnet.contracts.guardianManager as Hex,
  deployed: true,
} as const;

/**
 * The relayer's fast lane as deployed, for when the indexer is unreachable. Releases up to
 * `maxAmountWei` go out on block inclusion (sequencer confirmation on Robinhood, one Minerva
 * block) instead of waiting for full finality. The indexer's `/bridge/config` overrides this.
 */
export const LIVE_FAST_LANE = {
  maxAmountWei: (process.env.NEXT_PUBLIC_BRIDGE_FAST_LANE_MAX_MRV_WEI ?? "0").trim() || "0",
  minervaConfirmations: Number(process.env.NEXT_PUBLIC_BRIDGE_FAST_LANE_MINERVA_CONFIRMATIONS ?? 1),
  remoteConfirmations: Number(process.env.NEXT_PUBLIC_BRIDGE_FAST_LANE_REMOTE_CONFIRMATIONS ?? 1),
  /** Seconds from the source block to the release, either direction; the services report the live figure. */
  estimateSeconds: 15,
} as const;

/** The MRV token everyone else means: the ERC-20 on Robinhood Chain mainnet. Not bridgeable yet. */
export const MAINNET_MRV = {
  chainName: "Robinhood Chain",
  address: "0xBCc08d83dEFafd003ec20dBAB1De2bf9E9E5E880" as Hex,
  tokenPage: "https://minervachain.org/token/",
} as const;
