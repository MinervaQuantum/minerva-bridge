#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ENV_FILE="${MINERVA_BRIDGE_ENV_FILE:-$ROOT_DIR/.env.testnet.local}"
DEPLOYMENTS_FILE="${MINERVA_BRIDGE_DEPLOYMENTS_FILE:-$ROOT_DIR/deployments/sepolia.json}"
BROADCAST=0

for arg in "$@"; do
  case "$arg" in
    --) ;;
    --broadcast) BROADCAST=1 ;;
    --dry-run) BROADCAST=0 ;;
    *) echo "[minerva-sepolia-adapter] unknown argument: $arg" >&2; exit 2 ;;
  esac
done

fail() {
  echo "[minerva-sepolia-adapter] $*" >&2
  exit 1
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || fail "$1 is required"
}

set_env_value() {
  local name="$1"
  local value="$2"
  if grep -q "^$name=" "$ENV_FILE"; then
    perl -0pi -e "s#^$name=.*#$name=$value#m" "$ENV_FILE"
  else
    printf '%s=%s\n' "$name" "$value" >> "$ENV_FILE"
  fi
}

json_field() {
  local key="$1"
  node -e 'let d = ""; process.stdin.on("data", c => d += c); process.stdin.on("end", () => { const p = JSON.parse(d); const v = p[process.argv[1]]; if (v === undefined || v === null) process.exit(1); console.log(v); });' "$key"
}

mask_address() {
  local value="$1"
  printf '%s...%s' "${value:0:8}" "${value: -6}"
}

require_command forge
require_command cast
require_command node

[[ -f "$ENV_FILE" ]] || fail "missing env file: $ENV_FILE"
set -a
source "$ENV_FILE"
set +a

: "${ETHEREUM_RPC_URL:?ETHEREUM_RPC_URL is required}"
: "${ETHEREUM_DEPLOYER_PRIVATE_KEY:?ETHEREUM_DEPLOYER_PRIVATE_KEY is required}"
: "${ETHEREUM_DEPLOYER_ADDRESS:?ETHEREUM_DEPLOYER_ADDRESS is required}"
: "${SEPOLIA_MRV_TOKEN:=${ETHEREUM_MRV_ADDRESS:?ETHEREUM_MRV_ADDRESS is required}}"
: "${SEPOLIA_LIQUIDITY_VAULT:=${ETHEREUM_VAULT_ADDRESS:?ETHEREUM_VAULT_ADDRESS is required}}"
: "${SEPOLIA_CHAIN_ID:=11155111}"
: "${MINERVA_CHAIN_ID:=77137}"
: "${SEPOLIA_BRIDGE_ADMIN_ADDRESS:=$ETHEREUM_DEPLOYER_ADDRESS}"
: "${MIN_BRIDGE_AMOUNT_WEI:=1000000000000000000}"
: "${MAX_SINGLE_RELEASE_MRV_WEI:=100000000000000000000000}"
: "${DAILY_RELEASE_CAP_MRV_WEI:=500000000000000000000000}"
: "${BRIDGE_FEE_BPS:=30}"

[[ "$(cast chain-id --rpc-url "$ETHEREUM_RPC_URL")" == "11155111" ]] || fail "RPC is not Sepolia"
DERIVED_DEPLOYER="$(cast wallet address --private-key "$ETHEREUM_DEPLOYER_PRIVATE_KEY")"
[[ "${DERIVED_DEPLOYER,,}" == "${ETHEREUM_DEPLOYER_ADDRESS,,}" ]] || fail "private key does not match ETHEREUM_DEPLOYER_ADDRESS"
[[ "$(cast code "$SEPOLIA_MRV_TOKEN" --rpc-url "$ETHEREUM_RPC_URL")" != "0x" ]] || fail "SEPOLIA_MRV_TOKEN has no code"
[[ "$(cast code "$SEPOLIA_LIQUIDITY_VAULT" --rpc-url "$ETHEREUM_RPC_URL")" != "0x" ]] || fail "SEPOLIA_LIQUIDITY_VAULT has no code"

forge build --root "$ROOT_DIR/contracts" >/dev/null

if [[ "$BROADCAST" != "1" ]]; then
  echo "[minerva-sepolia-adapter] dry-run ok. Re-run with: pnpm deploy:sepolia-adapter -- --broadcast"
  exit 0
fi

echo "[minerva-sepolia-adapter] deploying adapter for MRV $(mask_address "$SEPOLIA_MRV_TOKEN")"
ADAPTER_JSON="$(
  forge create \
    --root "$ROOT_DIR/contracts" \
    --rpc-url "$ETHEREUM_RPC_URL" \
    --private-key "$ETHEREUM_DEPLOYER_PRIVATE_KEY" \
    --broadcast \
    --json \
    "src/SepoliaMRVBridgeDepositAdapter.sol:SepoliaMRVBridgeDepositAdapter" \
    --constructor-args \
    "$SEPOLIA_BRIDGE_ADMIN_ADDRESS" \
    "$SEPOLIA_MRV_TOKEN" \
    "$SEPOLIA_CHAIN_ID" \
    "$MINERVA_CHAIN_ID" \
    "$SEPOLIA_LIQUIDITY_VAULT" \
    "$MIN_BRIDGE_AMOUNT_WEI" \
    "$MAX_SINGLE_RELEASE_MRV_WEI" \
    "$DAILY_RELEASE_CAP_MRV_WEI" \
    "$BRIDGE_FEE_BPS"
)"
SEPOLIA_DEPOSIT_ADAPTER="$(printf '%s' "$ADAPTER_JSON" | json_field deployedTo)"

# Cancellation evidence and execution confirmation wiring.
if [[ -n "${BRIDGE_GUARDIAN_MANAGER_ADDRESS:-}" ]]; then
  cast send "$SEPOLIA_DEPOSIT_ADAPTER" "setGuardianManager(address)" "$BRIDGE_GUARDIAN_MANAGER_ADDRESS" --rpc-url "$ETHEREUM_RPC_URL" --private-key "$ETHEREUM_DEPLOYER_PRIVATE_KEY" >/dev/null
fi
cast send "$SEPOLIA_DEPOSIT_ADAPTER" "grantRole(bytes32,address)" "$(cast keccak "RELAYER_ROLE")" "${SEPOLIA_RELAYER_ADDRESS:-$ETHEREUM_DEPLOYER_ADDRESS}" --rpc-url "$ETHEREUM_RPC_URL" --private-key "$ETHEREUM_DEPLOYER_PRIVATE_KEY" >/dev/null

set_env_value SEPOLIA_DEPOSIT_ADAPTER "$SEPOLIA_DEPOSIT_ADAPTER"

if [[ -f "$DEPLOYMENTS_FILE" ]]; then
  node -e '
const fs = require("fs");
const file = process.argv[1];
const adapter = process.argv[2];
const data = JSON.parse(fs.readFileSync(file, "utf8"));
data.contracts ??= {};
data.contracts.sepoliaDepositAdapter = adapter;
fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
' "$DEPLOYMENTS_FILE" "$SEPOLIA_DEPOSIT_ADAPTER"
fi

echo "[minerva-sepolia-adapter] deployed adapter $(mask_address "$SEPOLIA_DEPOSIT_ADAPTER")"
echo "[minerva-sepolia-adapter] owner $(mask_address "$SEPOLIA_BRIDGE_ADMIN_ADDRESS")"
