#!/usr/bin/env bash
# Deploys MRVBridgeDepositAdapter on one remote chain (the user entry point for
# ERC-20 MRV -> native MRV) and wires it to that chain's guardian manager and vault.
#
#   BRIDGE_REMOTE_CHAIN=robinhood-testnet pnpm deploy:remote-adapter            # dry run
#   BRIDGE_REMOTE_CHAIN=robinhood-testnet pnpm deploy:remote-adapter -- --broadcast
#
# Reads the addresses deploy-remote-chain.sh wrote (BRIDGE_<KEY>_MRV_TOKEN, _LIQUIDITY_VAULT,
# _GUARDIAN_MANAGER) and writes BRIDGE_<KEY>_DEPOSIT_ADAPTER back to the env file.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ENV_FILE="${MINERVA_BRIDGE_ENV_FILE:-$ROOT_DIR/.env.testnet.local}"
CHAIN_KEY="${BRIDGE_REMOTE_CHAIN:-sepolia}"
DEPLOYMENTS_FILE="${MINERVA_BRIDGE_DEPLOYMENTS_FILE:-$ROOT_DIR/deployments/$CHAIN_KEY.json}"
BROADCAST=0

for arg in "$@"; do
  case "$arg" in
    --) ;;
    --broadcast) BROADCAST=1 ;;
    --dry-run) BROADCAST=0 ;;
    *) echo "[minerva-remote-adapter] unknown argument: $arg" >&2; exit 2 ;;
  esac
done

fail() {
  echo "[minerva-remote-adapter] $*" >&2
  exit 1
}

case "$CHAIN_KEY" in
  sepolia) EXPECTED_CHAIN_ID=11155111; CHAIN_NAME="Ethereum Sepolia" ;;
  robinhood-testnet) EXPECTED_CHAIN_ID=46630; CHAIN_NAME="Robinhood Chain Testnet" ;;
  robinhood) EXPECTED_CHAIN_ID=4663; CHAIN_NAME="Robinhood Chain" ;;
  ethereum) EXPECTED_CHAIN_ID=1; CHAIN_NAME="Ethereum" ;;
  *) fail "unknown BRIDGE_REMOTE_CHAIN=$CHAIN_KEY" ;;
esac
PREFIX="BRIDGE_$(printf '%s' "$CHAIN_KEY" | tr '[:lower:]-' '[:upper:]_')"

require_command() {
  command -v "$1" >/dev/null 2>&1 || fail "$1 is required"
}

env_or() {
  local name
  for name in "$@"; do
    if [[ -n "${!name:-}" ]]; then printf '%s' "${!name}"; return 0; fi
  done
  return 1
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
source "$ROOT_DIR/scripts/lib/load-secrets.sh"
load_bridge_secrets

if [[ "$CHAIN_KEY" == "sepolia" ]]; then
  RPC_URL="$(env_or "${PREFIX}_RPC_URL" SEPOLIA_RPC_URL ETHEREUM_RPC_URL)" || fail "SEPOLIA_RPC_URL is required"
  MRV_TOKEN="$(env_or "${PREFIX}_MRV_TOKEN" SEPOLIA_MRV_TOKEN ETHEREUM_MRV_ADDRESS)" || fail "SEPOLIA_MRV_TOKEN is required"
  LIQUIDITY_VAULT="$(env_or "${PREFIX}_LIQUIDITY_VAULT" SEPOLIA_LIQUIDITY_VAULT ETHEREUM_VAULT_ADDRESS)" || fail "SEPOLIA_LIQUIDITY_VAULT is required"
  GUARDIAN_MANAGER="$(env_or "${PREFIX}_GUARDIAN_MANAGER" SEPOLIA_GUARDIAN_MANAGER BRIDGE_GUARDIAN_MANAGER_ADDRESS || true)"
  ADMIN_ADDRESS="$(env_or "${PREFIX}_BRIDGE_ADMIN_ADDRESS" SEPOLIA_BRIDGE_ADMIN_ADDRESS ETHEREUM_DEPLOYER_ADDRESS)"
  RELAYER_ADDRESS="$(env_or "${PREFIX}_RELAYER_ADDRESS" SEPOLIA_RELAYER_ADDRESS ETHEREUM_DEPLOYER_ADDRESS)"
else
  RPC_URL="$(env_or "${PREFIX}_RPC_URL")" || fail "${PREFIX}_RPC_URL is required"
  MRV_TOKEN="$(env_or "${PREFIX}_MRV_TOKEN")" || fail "${PREFIX}_MRV_TOKEN is required (run deploy:remote first)"
  LIQUIDITY_VAULT="$(env_or "${PREFIX}_LIQUIDITY_VAULT")" || fail "${PREFIX}_LIQUIDITY_VAULT is required (run deploy:remote first)"
  GUARDIAN_MANAGER="$(env_or "${PREFIX}_GUARDIAN_MANAGER" || true)"
  ADMIN_ADDRESS="$(env_or "${PREFIX}_BRIDGE_ADMIN_ADDRESS" ETHEREUM_DEPLOYER_ADDRESS)"
  RELAYER_ADDRESS="$(env_or "${PREFIX}_RELAYER_ADDRESS" ETHEREUM_DEPLOYER_ADDRESS)"
fi
: "${ETHEREUM_DEPLOYER_PRIVATE_KEY:?ETHEREUM_DEPLOYER_PRIVATE_KEY is required}"
: "${ETHEREUM_DEPLOYER_ADDRESS:?ETHEREUM_DEPLOYER_ADDRESS is required}"
: "${MINERVA_CHAIN_ID:=77138}"
: "${MIN_BRIDGE_AMOUNT_WEI:=1000000000000000000}"
: "${MAX_SINGLE_RELEASE_MRV_WEI:=100000000000000000000000}"
: "${DAILY_RELEASE_CAP_MRV_WEI:=500000000000000000000000}"
: "${BRIDGE_FEE_BPS:=30}"

CHAIN_ID="$(cast chain-id --rpc-url "$RPC_URL")"
[[ "$CHAIN_ID" == "$EXPECTED_CHAIN_ID" ]] || fail "RPC chain id is $CHAIN_ID, expected $EXPECTED_CHAIN_ID for $CHAIN_NAME"
DERIVED_DEPLOYER="$(cast wallet address --private-key "$ETHEREUM_DEPLOYER_PRIVATE_KEY")"
[[ "${DERIVED_DEPLOYER,,}" == "${ETHEREUM_DEPLOYER_ADDRESS,,}" ]] || fail "private key does not match ETHEREUM_DEPLOYER_ADDRESS"
[[ "$(cast code "$MRV_TOKEN" --rpc-url "$RPC_URL")" != "0x" ]] || fail "MRV token has no code on $CHAIN_NAME"
[[ "$(cast code "$LIQUIDITY_VAULT" --rpc-url "$RPC_URL")" != "0x" ]] || fail "liquidity vault has no code on $CHAIN_NAME"

forge build --root "$ROOT_DIR/contracts" >/dev/null

if [[ "$BROADCAST" != "1" ]]; then
  echo "[minerva-remote-adapter] dry-run ok on $CHAIN_NAME. Re-run with: BRIDGE_REMOTE_CHAIN=$CHAIN_KEY pnpm deploy:remote-adapter -- --broadcast"
  exit 0
fi

echo "[minerva-remote-adapter] deploying MRVBridgeDepositAdapter for MRV $(mask_address "$MRV_TOKEN") on $CHAIN_NAME"
ADAPTER_JSON="$(
  forge create \
    --root "$ROOT_DIR/contracts" \
    --rpc-url "$RPC_URL" \
    --private-key "$ETHEREUM_DEPLOYER_PRIVATE_KEY" \
    --broadcast \
    --json \
    "src/MRVBridgeDepositAdapter.sol:MRVBridgeDepositAdapter" \
    --constructor-args \
    "$ADMIN_ADDRESS" \
    "$MRV_TOKEN" \
    "$CHAIN_ID" \
    "$MINERVA_CHAIN_ID" \
    "$LIQUIDITY_VAULT" \
    "$MIN_BRIDGE_AMOUNT_WEI" \
    "$MAX_SINGLE_RELEASE_MRV_WEI" \
    "$DAILY_RELEASE_CAP_MRV_WEI" \
    "$BRIDGE_FEE_BPS"
)"
DEPOSIT_ADAPTER="$(printf '%s' "$ADAPTER_JSON" | json_field deployedTo)"

# Cancellation evidence and execution confirmation wiring.
if [[ -n "$GUARDIAN_MANAGER" ]]; then
  cast send "$DEPOSIT_ADAPTER" "setGuardianManager(address)" "$GUARDIAN_MANAGER" --rpc-url "$RPC_URL" --private-key "$ETHEREUM_DEPLOYER_PRIVATE_KEY" >/dev/null
fi
cast send "$DEPOSIT_ADAPTER" "grantRole(bytes32,address)" "$(cast keccak "RELAYER_ROLE")" "$RELAYER_ADDRESS" --rpc-url "$RPC_URL" --private-key "$ETHEREUM_DEPLOYER_PRIVATE_KEY" >/dev/null

# A mainnet adapter deployed before its Minerva chain exists must not take deposits: an escrowed
# deposit would have nowhere to be released until the Minerva side is live. The owner (admin)
# passes the PAUSER_ROLE check; pnpm admin unpauses with pauseDeposits(false) at launch.
if [[ "${BRIDGE_PAUSE_DEPOSITS_ON_DEPLOY:-0}" == "1" ]]; then
  echo "[minerva-remote-adapter] pausing deposits on the new adapter (BRIDGE_PAUSE_DEPOSITS_ON_DEPLOY=1)"
  cast send "$DEPOSIT_ADAPTER" "pauseDeposits(bool)" true --rpc-url "$RPC_URL" --private-key "$ETHEREUM_DEPLOYER_PRIVATE_KEY" >/dev/null
  [[ "$(cast call "$DEPOSIT_ADAPTER" "depositsPaused()(bool)" --rpc-url "$RPC_URL")" == "true" ]] || fail "adapter reports deposits unpaused after pauseDeposits(true)"
fi

set_env_value "${PREFIX}_DEPOSIT_ADAPTER" "$DEPOSIT_ADAPTER"
if [[ "$CHAIN_KEY" == "sepolia" ]]; then
  set_env_value SEPOLIA_DEPOSIT_ADAPTER "$DEPOSIT_ADAPTER"
  # A fresh Sepolia adapter emits the generic event name.
  set_env_value "${PREFIX}_DEPOSIT_EVENT" MRVBridgeDeposit
fi

if [[ -f "$DEPLOYMENTS_FILE" ]]; then
  node -e '
const fs = require("fs");
const file = process.argv[1];
const adapter = process.argv[2];
const data = JSON.parse(fs.readFileSync(file, "utf8"));
data.contracts ??= {};
data.contracts.depositAdapter = adapter;
data.depositEvent = "MRVBridgeDeposit";
fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
' "$DEPLOYMENTS_FILE" "$DEPOSIT_ADAPTER"
fi

echo "[minerva-remote-adapter] deployed adapter $(mask_address "$DEPOSIT_ADAPTER") on $CHAIN_NAME"
echo "[minerva-remote-adapter] owner $(mask_address "$ADMIN_ADDRESS")"
echo "[minerva-remote-adapter] register it on Minerva: MINERVA_BRIDGE_REMOTE_CHAINS must include $CHAIN_ID:$MRV_TOKEN at genesis, or call setRemoteChain($CHAIN_ID, $MRV_TOKEN) on the native vault"
