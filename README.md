# Minerva Bridge

Minerva Bridge is the liquidity-backed bridge system for Ethereum MRV and native MRV on Minerva.

This repository intentionally does **not** introduce wMRV. Ethereum-side MRV is the existing fixed-supply ERC-20. Liquidity providers deposit that real MRV into the bridge vault, and ETH rewards are distributed in epochs based on active MRV liquidity.

## Checkout

The genesis installer and the Minerva-side tooling read the node sources from a sibling
`network/` directory (the [minerva-network](https://github.com/MinervaQuantum/minerva-network)
repository), so clone the two side by side:

```sh
git clone https://github.com/MinervaQuantum/minerva-network network
git clone https://github.com/MinervaQuantum/minerva-bridge bridge
```

## Packages

- `contracts`: Foundry contracts for the Sepolia MRV liquidity vault, ETH rewards, message registry, guardians, fee collection, Minerva native bridge vault, and Sepolia bridge deposit adapter.
- `packages/bridge-config`: shared chain, fee, epoch, confirmation, and deployment configuration.
- `services/bridge-relayer`: relayer shell for cross-chain message execution.
- `services/bridge-indexer`: status/API shell for bridge, vault, reward, and epoch data.
- `services/bridge-monitor`: monitoring/alerting shell.
- `services/epoch-finalizer`: keeper shell for reward epoch finalization.
- `apps/web`: fresh bridge, liquidity, rewards, history, status, and admin UI.
- `infra`: local Docker Compose for Postgres, Redis, and services.

## Commands

```sh
pnpm install
pnpm build
pnpm typecheck
pnpm test
pnpm deploy:sepolia-adapter
MINERVA_EOA_TXS=0 pnpm deploy:minerva-native:genesis
pnpm bridge:e2e:testnet
BRIDGE_E2E_EXECUTE=1 pnpm bridge:e2e:testnet
pnpm web:dev
```

## Security Boundary

V1 uses a pure liquidity pool model. LP principal supplies real bridge liquidity and may become unavailable while one-sided bridge demand drains Ethereum MRV. Caps, cooldowns, pause controls, finality waits, and ETH rewards are the initial risk controls.

Minerva-side bridge admin and guardian are installed from genesis to a Minerva PQ/control address. The testnet genesis also seeds a small native MRV gas balance for that PQ guardian so Minerva-side releases can be submitted with `MinervaPQTxV1`, not a legacy EOA transaction. Production admin must use Minerva Smart Accounts, Control Keys, and PQ-ready governance, with multisig/timelock-style controls where applicable; it must not rely on a single EOA.
