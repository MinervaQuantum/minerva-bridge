import { remoteChainProfiles, type RemoteChainKey } from "@minerva-bridge/bridge-config";
import minervaTestnet from "../../../deployments/minerva-testnet.json";
import minervaMainnet from "../../../deployments/minerva-mainnet.json";
import robinhoodTestnet from "../../../deployments/robinhood-testnet.json";
import robinhoodMainnet from "../../../deployments/robinhood.json";
import { IS_MAINNET } from "@/lib/network";

type Hex = `0x${string}`;

/**
 * The live pairing this build serves (see lib/network.ts), read from the deployment records in
 * `bridge/deployments/`: Minerva mainnet 77139 <-> Robinhood Chain 4663, or Minerva testnet 77138 <->
 * Robinhood Chain Testnet 46630. The indexer's `/bridge/config` overrides these when it is reachable;
 * without it the app still talks to the right contracts.
 */
const minervaRecord = IS_MAINNET ? minervaMainnet : minervaTestnet;
const remoteRecord = IS_MAINNET ? robinhoodMainnet : robinhoodTestnet;
const remoteKey: RemoteChainKey = IS_MAINNET ? "robinhood" : "robinhood-testnet";
const robinhoodProfile = remoteChainProfiles[remoteKey];
const minervaHost = IS_MAINNET ? "https://mainnet.minervachain.org" : "https://testnet.minervachain.org";

export const LIVE_MINERVA = {
  chainId: minervaRecord.chainId,
  name: IS_MAINNET ? "Minerva" : "Minerva testnet",
  rpcUrl: process.env.NEXT_PUBLIC_MINERVA_RPC_URL?.trim() || `${minervaHost}/rpc`,
  explorerUrl: process.env.NEXT_PUBLIC_MINERVA_EXPLORER_URL?.trim() || `${minervaHost}/explorer`,
  nativeBridgeVault: minervaRecord.contracts.nativeBridgeVault as Hex,
  messageRegistry: ("messageRegistry" in minervaRecord.contracts ? minervaRecord.contracts.messageRegistry : minervaRecord.contracts.registry) as Hex,
  guardianVerifier: minervaRecord.contracts.guardianVerifier as Hex,
  confirmations: Number(process.env.NEXT_PUBLIC_MINERVA_CONFIRMATIONS ?? (IS_MAINNET ? 360 : 6)),
  blockTimeSeconds: 11,
  guardians: minervaRecord.guardians.length,
  threshold: minervaRecord.threshold,
  minBridgeAmountWei: minervaRecord.config.minBridgeAmountWei,
  maxSingleTransferWei: minervaRecord.config.maxSingleTransferWei,
  dailyTransferCapWei: minervaRecord.config.dailyTransferCapWei,
  bridgeFeeBps: minervaRecord.config.bridgeFeeBps,
} as const;

export const LIVE_REMOTE = {
  key: remoteKey,
  name: remoteRecord.chainName,
  chainId: remoteRecord.chainId,
  testnet: !IS_MAINNET,
  rollup: true,
  explorerUrl: robinhoodProfile.explorerUrl,
  finalityDescription: "node finalized tag, at least 64 blocks behind the head",
  expectedFinalitySeconds: robinhoodProfile.expectedFinalitySeconds,
  blockTimeSeconds: robinhoodProfile.blockTimeSeconds,
  mrvToken: remoteRecord.mrvToken as Hex,
  depositAdapter: remoteRecord.contracts.depositAdapter as Hex,
  liquidityVault: remoteRecord.contracts.vault as Hex,
  messageRegistry: remoteRecord.contracts.messageRegistry as Hex,
  guardianManager: remoteRecord.contracts.guardianManager as Hex,
  deployed: true,
} as const;

/**
 * The relayer's fast lane as deployed, for when the indexer is unreachable. Releases up to
 * `maxAmountWei` go out on block inclusion (sequencer confirmation on Robinhood, one Minerva
 * block) instead of waiting for full finality. Off on mainnet. The indexer's `/bridge/config`
 * overrides this.
 */
export const LIVE_FAST_LANE = {
  maxAmountWei: (process.env.NEXT_PUBLIC_BRIDGE_FAST_LANE_MAX_MRV_WEI ?? "0").trim() || "0",
  minervaConfirmations: Number(process.env.NEXT_PUBLIC_BRIDGE_FAST_LANE_MINERVA_CONFIRMATIONS ?? 1),
  remoteConfirmations: Number(process.env.NEXT_PUBLIC_BRIDGE_FAST_LANE_REMOTE_CONFIRMATIONS ?? 1),
  /** Seconds from the source block to the release, either direction; the services report the live figure. */
  estimateSeconds: 15,
} as const;

type LpFeeShareRecord = { bps: number; payer: string; intervalSeconds: number; countsTransfersFrom: string; logsFromBlock: number; live: boolean };

/**
 * The LP fee share as recorded in the deployment record (`lpFeeShare`): the part of every bridge fee
 * paid to liquidity providers, by whom and how often. Null where the pairing has no fee share.
 */
export const LP_FEE_SHARE = (() => {
  const r = (remoteRecord as { lpFeeShare?: LpFeeShareRecord }).lpFeeShare;
  if (!r) return null;
  return {
    bps: r.bps,
    payer: r.payer as Hex,
    intervalSeconds: r.intervalSeconds,
    countsFrom: r.countsTransfersFrom,
    logsFromBlock: BigInt(r.logsFromBlock),
    live: r.live,
  };
})();

type ReferralShareRecord = { bps: number; tag: string; countsTransfersFrom: string; minPayoutWei: string; linkBase: string };

/**
 * The referral share (`referralShare` in the deployment record): referrers earn `bps` of the fee on
 * transfers sent through their link, paid weekly on Robinhood Chain. Null where there is none.
 */
export const REFERRAL_SHARE = (() => {
  const r = (remoteRecord as { referralShare?: ReferralShareRecord }).referralShare;
  if (!r) return null;
  return { bps: r.bps, tag: r.tag, countsFrom: r.countsTransfersFrom, minPayoutWei: BigInt(r.minPayoutWei), linkBase: r.linkBase };
})();

/** The MRV token everyone else means: the ERC-20 on Robinhood Chain mainnet. Bridged by the mainnet pairing. */
export const MAINNET_MRV = {
  chainName: "Robinhood Chain",
  address: "0xBCc08d83dEFafd003ec20dBAB1De2bf9E9E5E880" as Hex,
  tokenPage: "https://minervachain.org/token/",
} as const;
