# Architecture

Minerva Bridge is a liquidity-backed bridge between ERC-20 MRV on one or more EVM "remote chains" and native MRV on Minerva. The system does not mint or wrap MRV.

## Remote Chains

Each remote chain carries the same contract set (liquidity vault, message registry, guardian manager, fee collector, deposit adapter) and its own finality rule. The Minerva vault keeps a registry of remote chains (`remoteAssets[chainId]`, the ERC-20 MRV address on that chain); a lock names its destination chain and the message hash binds the destination chain id and asset, so a message for one chain can never be released on another. Inbound nonces are tracked per source chain.

| Key | Chain | Chain id | Stack | Finality rule |
|---|---|---|---|---|
| `sepolia` | Ethereum Sepolia | 11155111 | L1 testnet | 32 confirmations |
| `robinhood-testnet` | Robinhood Chain Testnet | 46630 | Arbitrum Orbit on Sepolia | node `finalized` tag, floor 64 blocks |
| `robinhood` | Robinhood Chain | 4663 | Arbitrum Orbit on Ethereum | node `finalized` tag, floor 64 blocks |
| `ethereum` | Ethereum | 1 | L1 | 64 confirmations (reserved, not deployed) |

Robinhood Chain is the launch target. Its parameters were checked against the public RPCs on 2026-11-26: both networks run `nitro/v3.13`, every block carries `l1BlockNumber`, the `safe` and `finalized` tags are served, blocks arrive every 0.16 s (testnet) and 0.28 s (mainnet), and the finalized tag trailed the head by roughly 20 minutes. The profiles live in `packages/bridge-config` (`remoteChainProfiles`); `BRIDGE_REMOTE_CHAINS` selects which are active.

## V1 Model

V1 uses the pure liquidity pool model. Ethereum MRV holders deposit real MRV into `MRVBridgeLiquidityVault`. When native MRV users bridge to Ethereum, the Ethereum vault releases MRV from deposited liquidity. When users bridge Ethereum MRV to Minerva, MRV returns to the vault and native MRV is released on Minerva.

LP principal can become unavailable while bridge demand consumes Ethereum-side liquidity. ETH epoch rewards, dynamic fees, caps, finality checks, and pause controls compensate and constrain this risk.

## Components

- Remote-chain contracts (one set per chain): vault, ETH rewards, message registry, guardian manager, fee collector.
- Deposit adapter: `MRVBridgeDepositAdapter` emits `MRVBridgeDeposit` for `remote MRV -> Minerva native MRV`; its `localChainId` is written into every message. The first Sepolia adapter emits the older `SepoliaMRVBridgeDeposit` name with the same layout; existing LP deposits remain LP-only.
- Minerva side: `MinervaNativeBridgeVault`, `MinervaBridgeMessageRegistry`, and a guardian verifier behind `IMinervaBridgeGuardianVerifier` handle native MRV locks, releases, nonce tracking, replay protection, refunds, and guardian checks. `MinervaPQGuardianVerifier` verifies ML-DSA-65 guardian signatures through the node precompile (`MINERVA_GUARDIAN_SCHEME=mldsa65`); `MinervaBridgeGuardianVerifier` is the secp256k1 predecessor kept for devnets. The vault owner switches sets with `setGuardianVerifier`; the message registry is shared across vault generations so outbound nonces never repeat.
- Relayer: observes finalized events on Minerva and every active remote chain, constructs bridge messages, gathers attestations, submits executions. Each remote chain has its own RPC client, relayer key, guardian keys and log-scan chunk size.
- Indexer/API: exposes bridge liquidity, user positions, message status, reward epochs, and health.
- Monitor/finalizer: tracks bridge risk surfaces and finalizes reward epochs.
- Web app: bridge, liquidity, rewards, history, status, and admin console.

## Message Safety

Bridge messages must include source chain, destination chain, source asset, destination asset, sender, recipient, amount, fee, nonce, deadline, source transaction hash, and domain separator.

Messages execute once. Expired, wrong-chain, duplicate, or insufficient-liquidity messages must not execute.

Both vaults verify releases on-chain: full message, guardian threshold, unexpired deadline. After
`deadline + expiryMargin` anyone can record an inbound message as Expired on the destination, which
makes it unexecutable there forever. Guardians then attest the cancellation (a hash over the message
hash and destination chain ID) and the source-side lock or deposit becomes refundable by its sender.
No timer ever refunds on its own. Executed transfers are settled on the source chain by the relayer
(`confirmOutboundExecuted`, `confirmDepositExecuted`) and cannot be cancelled afterwards.

The canonical native-MRV bridge asset identifier is `0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE`. The canonical message domain is `keccak256("MINERVA_BRIDGE_MESSAGE_V1")`, matching the deployed Sepolia registry domain; every remote chain uses the same domain, and the chain ids inside the message keep them apart.

## Finality

Minerva is treated as a sovereign PoW L1. Relayers must wait `MINERVA_CONFIRMATIONS` (default 50) before executing a remote release from a Minerva lock event. Right before any release the relayer re-reads the source transaction's receipt and refuses to pay if the transaction is gone, reverted, or sits in a different block than the one it was observed in (the record is then re-observed at its new position and must satisfy finality again).

Remote chains declare one of two rules:

- `confirmations`: the event block must have N blocks on top of it (Sepolia 32, Ethereum 64).
- `finalized-tag`: for Arbitrum Orbit chains such as Robinhood Chain. The event block must be at or below the block the node reports for `eth_getBlockByNumber("finalized")`, which Nitro advances only once the batch containing the block has been posted to the parent chain and that parent block is itself finalized. Sequencer (soft) confirmations are never trusted; `minConfirmations` is only a sanity floor. In practice this is about 20 minutes behind the head. A release is never attempted before the tag covers the deposit, whatever the block count.

The relayer stores both the latest and the finalized block per chain and exposes them at `/bridge/status`; the `bridge-monitor` lists a `<chain>-finality-lag` surface for every finalized-tag chain so a stalled batch poster is visible.

### Fast lane

Waiting for the rollup's finalized tag makes a Robinhood -> Minerva transfer take about twenty minutes. The fast lane trades a bounded amount of reorg exposure for an instant release:

- A release whose amount is at most `BRIDGE_FAST_LANE_MAX_MRV_WEI` (0 disables the lane) is authorised as soon as the source transaction sits in `BRIDGE_FAST_LANE_MINERVA_CONFIRMATIONS` Minerva blocks or `BRIDGE_FAST_LANE_REMOTE_CONFIRMATIONS` remote blocks (both default 1, the event's own block). On Arbitrum Orbit chains this trusts the sequencer's ordering; the finalized tag is not awaited.
- `BRIDGE_FAST_LANE_MAX_EXPOSURE_MRV_WEI` caps the sum of fast releases whose source block is not yet fully final. Once it is spent, further transfers wait for full finality until earlier fast releases finalise. The open exposure is reported at `/bridge/status` (`fastLane.exposureWei`) and the monitor lists a `fast-lane-exposure` surface.
- Larger transfers keep the chain's full rule above. The quote (`/bridge/quote`, field `lane`) and the web app tell the sender which lane applies before they send.
- The pre-release receipt check applies to both lanes. What the fast lane cannot protect against is a source chain that drops an already-included block after the release was paid; the amount and exposure caps bound that loss, and the liquidity-pool model means it is the pool, never a user, that carries it.

With the live testnet settings (cap 1,000 MRV, exposure 5,000 MRV, poll 2 s) a transfer under the cap arrives in about 15 seconds in either direction: the source block, one relayer poll, and the destination block.
