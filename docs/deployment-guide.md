# Deployment Guide

## Remote chains

One remote chain is deployed at a time with the generic scripts, keyed by `BRIDGE_REMOTE_CHAIN`
(`sepolia`, `robinhood-testnet`, `robinhood`, `ethereum`). Both scripts refuse to run unless the RPC
reports the chain id the profile expects.

```sh
BRIDGE_REMOTE_CHAIN=robinhood-testnet pnpm deploy:remote                      # dry run
BRIDGE_REMOTE_CHAIN=robinhood-testnet pnpm deploy:remote -- --broadcast       # vault, registry, guardians, fees, rewards
BRIDGE_REMOTE_CHAIN=robinhood-testnet pnpm deploy:remote-adapter -- --broadcast
```

Inputs come from `.env.testnet.local` under the `BRIDGE_ROBINHOOD_TESTNET_*` prefix (RPC URL, MRV token,
and after the first run the deployed addresses); the deployer key is `ETHEREUM_DEPLOYER_PRIVATE_KEY`
funded with the chain's gas token (Sepolia ETH on the Robinhood testnet, ETH on mainnet). The deposit
adapter is `MRVBridgeDepositAdapter` and emits `MRVBridgeDeposit`. Deployment records are written to
`deployments/<key>.json`.

### Robinhood Chain

Robinhood Chain is an Arbitrum Orbit rollup. Testnet: chain id 46630, RPC
`https://rpc.testnet.chain.robinhood.com`, explorer `https://explorer.testnet.chain.robinhood.com`,
parent Sepolia. Mainnet: chain id 4663, RPC `https://rpc.mainnet.chain.robinhood.com`, explorer
`https://robinhoodchain.blockscout.com`, parent Ethereum. Both were checked on 2026-11-26 (Nitro
v3.13, finalized tag served).

What exists for Robinhood Chain today is the configuration, the contracts and the relayer path; no
contract has been deployed there and no MRV ERC-20 exists on it. The order of work:

1. Deploy or designate the MRV ERC-20 on the target Robinhood network. On the testnet
   `BRIDGE_DEPLOY_TEST_MRV=1 pnpm deploy:robinhood-testnet -- --broadcast` deploys `MockMRV`;
   on mainnet the canonical token is a deliberate, separate decision (supply, minter, bridge
   accounting) and must be set as `BRIDGE_ROBINHOOD_MRV_TOKEN` before the vault is deployed.
2. `pnpm deploy:robinhood-testnet -- --broadcast`, then `pnpm deploy:robinhood-testnet-adapter -- --broadcast`.
3. Register the chain on Minerva: at genesis through `MINERVA_BRIDGE_REMOTE_CHAINS=46630:<mrv>,...`
   for the installer, or on a running vault with `setRemoteChain(46630, <mrv>)` from the vault owner.
4. Enable it for the services: `BRIDGE_REMOTE_CHAINS=sepolia,robinhood-testnet`, a relayer key in
   `BRIDGE_ROBINHOOD_TESTNET_RELAYER_PRIVATE_KEY` holding Sepolia ETH, guardian keys in
   `BRIDGE_ROBINHOOD_TESTNET_GUARDIAN_PRIVATE_KEYS`.
5. Rotate the guardian manager from the single deployer guardian to the real guardian set and move
   ownership to the multisig before any liquidity is seeded.

The relayer treats a Robinhood deposit as final only when the node's `finalized` tag covers it
(about 20 minutes). Public RPCs cap `eth_getLogs` spans; the relayer scans in
`BRIDGE_ROBINHOOD_TESTNET_MAX_LOG_RANGE_BLOCKS` chunks (50,000 accepted on 2026-11-26).

#### Exercising the testnet end to end

The live Minerva testnet has no vault code yet, so the Robinhood Chain Testnet path is exercised
against a local Minerva devnet whose genesis carries the bridge. Keys stay outside the repo:
the scripts read `~/.minerva/bridge-deployer.env` (or `MINERVA_BRIDGE_SECRETS_FILE`) for
`ETHEREUM_DEPLOYER_PRIVATE_KEY`, `ETHEREUM_DEPLOYER_ADDRESS` and any `BRIDGE_<KEY>_*` key the env
file leaves unset. The deployer needs testnet ETH on Robinhood Chain Testnet; the official faucet
(`https://faucet.testnet.chain.robinhood.com`, 0.01 ETH per address per day) runs behind a browser
check, so claim it by hand.

```sh
# .env.testnet.local: MINERVA_CHAIN_ID=77137, MINERVA_RPC_URL=http://127.0.0.1:8545,
# BRIDGE_REMOTE_CHAINS=robinhood-testnet, MINERVA_RELAYER_PQ_SEED=<devnet PQ seed>
BRIDGE_DEPLOY_TEST_MRV=1 pnpm deploy:robinhood-testnet                 # dry run
BRIDGE_DEPLOY_TEST_MRV=1 pnpm deploy:robinhood-testnet -- --broadcast  # MockMRV + bridge contracts
pnpm deploy:robinhood-testnet-adapter -- --broadcast
BRIDGE_SEED_MINT_TEST_MRV=1 pnpm seed:robinhood-testnet-liquidity      # ERC-20 side liquidity
# MINERVA_BRIDGE_REMOTE_CHAINS=46630:<BRIDGE_ROBINHOOD_TESTNET_MRV_TOKEN> in .env.testnet.local
pnpm devnet:bridge                                                     # devnet with the vault at genesis
pnpm bridge:e2e:testnet                                                # dry run against both chains
BRIDGE_E2E_EXECUTE=1 BRIDGE_E2E_MINT_TEST_MRV=1 pnpm bridge:e2e:testnet
pnpm devnet:bridge:stop
```

`pnpm devnet:bridge` works on copies under `artifacts/minerva-devnet-bridge/`, never on the tracked
devnet genesis. The executing run deposits ERC-20 MRV on Robinhood Chain Testnet, waits for the
real `finalized` tag (expect 20 to 30 minutes; `BRIDGE_E2E_FINALITY_TIMEOUT_SECONDS` caps it),
releases native MRV on the devnet, then locks native MRV with `lockNativeMRVTo(46630, ...)` and
releases ERC-20 MRV back on Robinhood. Contracts deployed this way are bound to Minerva chain id
77137; pairing with the live testnet (77138) later means running the two deploy commands again
with `MINERVA_CHAIN_ID=77138`.

## Ethereum Sepolia

The Sepolia liquidity contracts are already deployed:

- MRV token: `0x5987384F96b17B00571696141192Bdc91CcDAA84`
- Liquidity vault: `0x3d6431d798C5A655a3c96C922421b8BBBdD370bc`
- Message registry: `0x09ddCdd8EaE818a2bC546B532Fa76bd7263D9c23`
- Guardian manager: `0x8d335Caae901295B8b72C6E7013EB18B362c77b8`
- Fee collector: `0x7E4D20E049ffA1c3116aee230286a18bE494E6c4`
- Reward distributor: `0x5520e65eC4357D11682f938389E7D36076e4b25D`
- Sepolia deposit adapter: `0x0bBEF7baBc1b7692a1191Bf6daBFF3D662a6327a`

These predate the generic adapter and emit `SepoliaMRVBridgeDeposit`; the relayer reads that name for the `sepolia` profile. A redeployed Sepolia adapter emits `MRVBridgeDeposit` and the adapter script records that in `BRIDGE_SEPOLIA_DEPOSIT_EVENT`. If the adapter has to be redeployed on a fresh testnet, use:

```sh
pnpm deploy:sepolia-adapter
pnpm deploy:sepolia-adapter -- --broadcast
```

Deploy or verify the Sepolia Safe admin, then transfer adapter ownership away from the deployer EOA:

```sh
pnpm admin:sepolia-safe:deploy
pnpm admin:sepolia-adapter:transfer
pnpm admin:sepolia:verify
```

The testnet helper can generate local 2-of-3 Safe owner keys in `.env.testnet.local`. Mainnet must replace those with independent owner addresses and a production threshold before any real funds are at risk.

## Minerva Devnet/Testnet

Install the Minerva native bridge as genesis system contracts:

```sh
MINERVA_EOA_TXS=0 pnpm deploy:minerva-native:genesis
```

This writes `MinervaBridgeMessageRegistry`, `MinervaBridgeGuardianVerifier`, and `MinervaNativeBridgeVault` directly into the Minerva genesis alloc at:

- Registry: `0x0000000000000000000000000000000000000301`
- Guardian verifier: `0x0000000000000000000000000000000000000302`
- Native vault: `0x0000000000000000000000000000000000000303`

When `MINERVA_EOA_TXS=0`, no legacy EOA deployment transaction is used. The installer derives or requires a Minerva PQ/control admin and writes that admin into contract storage from genesis. A running testnet must be reset/re-initialized from the updated genesis before these contracts exist on-chain.

The Minerva testnet genesis must also seed the PQ bridge guardian with enough native MRV to pay for release transactions:

```sh
MINERVA_BRIDGE_GUARDIAN_GAS_BALANCE_WEI=1000000000000000000000
```

Relayers must wait `MINERVA_CONFIRMATIONS` before constructing remote release messages. The installer registers the remote chains from `MINERVA_BRIDGE_REMOTE_CHAINS` (`<chainId>:<mrv address>`, comma separated, first = default); without it, the Sepolia pair from `SEPOLIA_CHAIN_ID`/`SEPOLIA_MRV_TOKEN` is used.

## Services

Copy `.env.testnet.example` to `.env.testnet.local`, fill RPC URLs and any deployment-specific overrides, then start:

```sh
docker compose -f infra/docker-compose.yml up
```

The local API binds service ports to `127.0.0.1` by default.

## Relayer Execution

Dry-run mode scans both chains, reconstructs canonical bridge messages, and classifies readiness without submitting destination transactions:

```sh
RELAYER_MODE=dry-run pnpm relayer:scan:testnet
pnpm bridge:e2e:testnet
```

Execution mode requires a relayer key per active remote chain (`BRIDGE_<KEY>_RELAYER_PRIVATE_KEY`, or one shared `BRIDGE_REMOTE_RELAYER_PRIVATE_KEY`; Sepolia also reads `SEPOLIA_RELAYER_PRIVATE_KEY`) and Minerva PQ guardian material. The Minerva side submits native releases with `MinervaPQTxV1`; each remote chain uses its own relayer key for that chain's liquidity vault role. `/bridge/status` on the relayer lists every remote chain with its finality rule and last observed heads.

```sh
RELAYER_MODE=execute RELAYER_WATCHERS_ENABLED=1 pnpm relayer:dev
BRIDGE_E2E_EXECUTE=1 pnpm bridge:e2e:testnet
```

`BRIDGE_E2E_EXECUTE=1` performs both live directions with a small amount:

- Sepolia MRV deposit adapter emits `SepoliaMRVBridgeDeposit`.
- Relayer releases native MRV from the Minerva vault through the PQ guardian.
- Minerva native vault emits `NativeMRVLocked`.
- Relayer releases Sepolia MRV from the liquidity vault.
