#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ENV_FILE="${MINERVA_BRIDGE_ENV_FILE:-$ROOT_DIR/.env.testnet.local}"
OUT_FILE="${MINERVA_NATIVE_BRIDGE_MANIFEST:-$ROOT_DIR/artifacts/minerva-native-bridge-manifest.json}"

fail() {
  echo "[minerva-native-bridge] $*" >&2
  exit 1
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || fail "$1 is required"
}

require_command forge
require_command node

[[ -f "$ENV_FILE" ]] || fail "missing env file: $ENV_FILE"
set -a
source "$ENV_FILE"
set +a
source "$ROOT_DIR/scripts/lib/load-secrets.sh"
load_bridge_secrets

: "${MINERVA_CHAIN_ID:=77137}"
: "${SEPOLIA_CHAIN_ID:=11155111}"
: "${SEPOLIA_MRV_TOKEN:=${ETHEREUM_MRV_ADDRESS:?ETHEREUM_MRV_ADDRESS or SEPOLIA_MRV_TOKEN is required}}"
# Remote chains as <chainId>:<mrv address> pairs, first = default (Robinhood Chain testnet 46630, mainnet 4663).
: "${MINERVA_BRIDGE_REMOTE_CHAINS:=$SEPOLIA_CHAIN_ID:$SEPOLIA_MRV_TOKEN}"
: "${MIN_BRIDGE_AMOUNT_WEI:=1000000000000000000}"
: "${MAX_SINGLE_RELEASE_MRV_WEI:=100000000000000000000000}"
: "${DAILY_RELEASE_CAP_MRV_WEI:=500000000000000000000000}"
: "${BRIDGE_FEE_BPS:=30}"
: "${BRIDGE_EXPIRY_MARGIN_SECONDS:=900}"
: "${GUARDIAN_MODE:=devnet_single}"
: "${MINERVA_BRIDGE_ADMIN_ADDRESS:=0x0000000000000000000000000000000000000000}"
: "${MINERVA_BRIDGE_GUARDIAN_ADDRESS:=$MINERVA_BRIDGE_ADMIN_ADDRESS}"

export MINERVA_CHAIN_ID
export SEPOLIA_CHAIN_ID
export SEPOLIA_MRV_TOKEN
export MINERVA_BRIDGE_REMOTE_CHAINS
export MIN_BRIDGE_AMOUNT_WEI
export MAX_SINGLE_RELEASE_MRV_WEI
export DAILY_RELEASE_CAP_MRV_WEI
export BRIDGE_FEE_BPS
export BRIDGE_EXPIRY_MARGIN_SECONDS
export GUARDIAN_MODE
export MINERVA_BRIDGE_ADMIN_ADDRESS
export MINERVA_BRIDGE_GUARDIAN_ADDRESS

forge build --root "$ROOT_DIR/contracts" >/dev/null
mkdir -p "$(dirname "$OUT_FILE")"

node - "$ROOT_DIR" "$OUT_FILE" <<'NODE'
const fs = require("fs");
const path = require("path");

const root = process.argv[2];
const outFile = process.argv[3];

function artifact(name) {
  const file = path.join(root, "contracts", "out", `${name}.sol`, `${name}.json`);
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  return {
    contractName: name,
    abi: data.abi,
    bytecode: data.bytecode?.object ?? data.bytecode,
  };
}

const manifest = {
  network: "minerva",
  chainId: Number(process.env.MINERVA_CHAIN_ID),
  mode: process.env.MINERVA_EOA_TXS === "0" ? "pq-native-or-genesis-required" : "local-compat-deploy-allowed",
  noPermanentEOAAdmin: true,
  finalAdmin: process.env.MINERVA_BRIDGE_ADMIN_ADDRESS,
  guardianMode: process.env.GUARDIAN_MODE,
  constructorConfig: {
    minervaChainId: process.env.MINERVA_CHAIN_ID,
    remoteChains: process.env.MINERVA_BRIDGE_REMOTE_CHAINS.split(",").map((entry) => {
      const [chainId, asset] = entry.trim().split(":");
      return { chainId, asset };
    }),
    minBridgeAmountWei: process.env.MIN_BRIDGE_AMOUNT_WEI,
    maxSingleTransferWei: process.env.MAX_SINGLE_RELEASE_MRV_WEI,
    dailyTransferCapWei: process.env.DAILY_RELEASE_CAP_MRV_WEI,
    bridgeFeeBps: process.env.BRIDGE_FEE_BPS,
    expiryMarginSeconds: process.env.BRIDGE_EXPIRY_MARGIN_SECONDS,
    guardian: process.env.MINERVA_BRIDGE_GUARDIAN_ADDRESS,
  },
  deploymentOrder: [
    "MinervaBridgeMessageRegistry",
    "MinervaBridgeGuardianVerifier",
    "MinervaNativeBridgeVault",
  ],
  artifacts: {
    registry: artifact("MinervaBridgeMessageRegistry"),
    guardianVerifier: artifact("MinervaBridgeGuardianVerifier"),
    nativeBridgeVault: artifact("MinervaNativeBridgeVault"),
  },
  postDeployRoleWiring: [
    "grant registry VAULT_ROLE to MinervaNativeBridgeVault",
    "grant registry RELAYER_ROLE to configured guardian/relayer",
    "grant vault RELAYER_ROLE, PAUSER_ROLE, and CAP_MANAGER_ROLE to the PQ/control admin",
    "transfer all ownership to MINERVA_BRIDGE_ADMIN_ADDRESS",
  ],
};

fs.writeFileSync(outFile, `${JSON.stringify(manifest, null, 2)}\n`);
NODE

if [[ "${MINERVA_EOA_TXS:-0}" == "0" ]]; then
  echo "[minerva-native-bridge] prefer pnpm deploy:minerva-native:genesis for no-EOA Minerva testnets"
  echo "[minerva-native-bridge] MINERVA_EOA_TXS=0: wrote no-EOA PQ/genesis deployment manifest"
  echo "[minerva-native-bridge] $OUT_FILE"
  exit 0
fi

echo "[minerva-native-bridge] local compatibility deployment is allowed only for devnet bootstrap."
echo "[minerva-native-bridge] final owner/admin must be MINERVA_BRIDGE_ADMIN_ADDRESS=$MINERVA_BRIDGE_ADMIN_ADDRESS"
echo "[minerva-native-bridge] manifest: $OUT_FILE"
