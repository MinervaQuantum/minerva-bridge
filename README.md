# Minerva Bridge

Minerva Bridge is the liquidity-backed bridge system between ERC-20 MRV on remote EVM chains and native MRV on Minerva. The launch target is Robinhood Chain (an Arbitrum Orbit rollup, chain id 4663, testnet 46630); Ethereum Sepolia carries the original testnet deployment. See `docs/architecture.md` for the remote-chain model and finality rules.

This repository intentionally does **not** introduce wMRV. Remote-side MRV is a fixed-supply ERC-20 on that chain. Liquidity providers deposit that real MRV into the bridge vault, and ETH rewards are distributed in epochs based on active MRV liquidity.

## Checkout

The genesis installer and the Minerva-side tooling read the node sources from a sibling
`network/` directory (the [minerva-network](https://github.com/MinervaQuantum/minerva-network)
repository), so clone the two side by side:

```sh
git clone https://github.com/MinervaQuantum/minerva-network network
git clone https://github.com/MinervaQuantum/minerva-bridge bridge
```

## Packages

- `contracts`: Foundry contracts for the remote-chain MRV liquidity vault, ETH rewards, message registry, guardians, fee collection, the generic `MRVBridgeDepositAdapter`, and the Minerva native bridge vault with its remote-chain registry.
- `packages/bridge-config`: remote chain profiles (Sepolia, Robinhood Chain testnet and mainnet, Ethereum), finality rules, fees, epochs and deployment addresses.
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
BRIDGE_REMOTE_CHAIN=robinhood-testnet pnpm deploy:remote -- --broadcast
BRIDGE_REMOTE_CHAIN=robinhood-testnet pnpm deploy:remote-adapter -- --broadcast
BRIDGE_REMOTE_CHAIN=robinhood-testnet pnpm seed:remote-liquidity
MINERVA_BRIDGE_REMOTE_CHAINS=46630:<mrv>,11155111:<mrv> MINERVA_EOA_TXS=0 pnpm deploy:minerva-native:genesis
pnpm devnet:bridge          # local Minerva devnet with the vault at genesis (../network checkout)
pnpm bridge:e2e:testnet
BRIDGE_E2E_EXECUTE=1 pnpm bridge:e2e:testnet
pnpm web:dev
```

Deployer and relayer keys are read from `~/.minerva/bridge-deployer.env` (or
`MINERVA_BRIDGE_SECRETS_FILE`), never from the env file in the repo. `docs/deployment-guide.md`
walks through the Robinhood Chain Testnet exercise step by step.

## Security Boundary

V1 uses a pure liquidity pool model. LP principal supplies real bridge liquidity and may become unavailable while one-sided bridge demand drains Ethereum MRV. Caps, cooldowns, pause controls, finality waits, and ETH rewards are the initial risk controls.

Minerva-side bridge admin and guardian are installed from genesis to a Minerva PQ/control address. The testnet genesis also seeds a small native MRV gas balance for that PQ guardian so Minerva-side releases can be submitted with `MinervaPQTxV1`, not a legacy EOA transaction. Production admin must use Minerva Smart Accounts, Control Keys, and PQ-ready governance, with multisig/timelock-style controls where applicable; it must not rely on a single EOA.
