# Deployment Guide

## Ethereum Testnet

The Sepolia liquidity contracts are already deployed:

- MRV token: `0x5987384F96b17B00571696141192Bdc91CcDAA84`
- Liquidity vault: `0x3d6431d798C5A655a3c96C922421b8BBBdD370bc`
- Message registry: `0x09ddCdd8EaE818a2bC546B532Fa76bd7263D9c23`
- Guardian manager: `0x8d335Caae901295B8b72C6E7013EB18B362c77b8`
- Fee collector: `0x7E4D20E049ffA1c3116aee230286a18bE494E6c4`
- Reward distributor: `0x5520e65eC4357D11682f938389E7D36076e4b25D`
- Sepolia deposit adapter: `0x0bBEF7baBc1b7692a1191Bf6daBFF3D662a6327a`

Do not redeploy these unless a critical incompatibility is discovered. If the adapter has to be redeployed on a fresh testnet, use:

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

Relayers must wait `MINERVA_CONFIRMATIONS` before constructing Sepolia release messages.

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

Execution mode requires a Sepolia relayer key and Minerva PQ guardian material. The Minerva side submits native releases with `MinervaPQTxV1`; the Sepolia side uses the configured Sepolia relayer key for the testnet liquidity vault role.

```sh
RELAYER_MODE=execute RELAYER_WATCHERS_ENABLED=1 pnpm relayer:dev
BRIDGE_E2E_EXECUTE=1 pnpm bridge:e2e:testnet
```

`BRIDGE_E2E_EXECUTE=1` performs both live directions with a small amount:

- Sepolia MRV deposit adapter emits `SepoliaMRVBridgeDeposit`.
- Relayer releases native MRV from the Minerva vault through the PQ guardian.
- Minerva native vault emits `NativeMRVLocked`.
- Relayer releases Sepolia MRV from the liquidity vault.
