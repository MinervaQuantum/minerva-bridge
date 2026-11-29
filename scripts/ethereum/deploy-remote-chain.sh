#!/usr/bin/env bash
# Deploys the remote-chain side of the bridge (reward distributor, liquidity vault, message
# registry, guardian manager, fee collector) on one remote chain and wires the roles.
#
#   BRIDGE_REMOTE_CHAIN=robinhood-testnet pnpm deploy:remote            # dry run
#   BRIDGE_REMOTE_CHAIN=robinhood-testnet pnpm deploy:remote -- --broadcast
#
# Known chains: sepolia (11155111), robinhood-testnet (46630), robinhood (4663), ethereum (1).
# The RPC must report the chain id the profile expects; nothing is sent otherwise.
#
# Required in the env file: <PREFIX>_RPC_URL (or ETHEREUM_RPC_URL for Sepolia),
# ETHEREUM_DEPLOYER_ADDRESS, ETHEREUM_DEPLOYER_PRIVATE_KEY, and the MRV ERC-20 address as
# <PREFIX>_MRV_TOKEN (or ETHEREUM_MRV_ADDRESS for Sepolia), where PREFIX is
# BRIDGE_<KEY> with the key upper-cased and dashes as underscores, e.g. BRIDGE_ROBINHOOD_TESTNET.
# On a testnet, BRIDGE_DEPLOY_TEST_MRV=1 deploys the MockMRV test token when no MRV address is set.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ENV_FILE="${MINERVA_BRIDGE_ENV_FILE:-$ROOT_DIR/.env.testnet.local}"
DEPLOYMENTS_DIR="$ROOT_DIR/deployments"
CHAIN_KEY="${BRIDGE_REMOTE_CHAIN:-sepolia}"
BROADCAST=0

for arg in "$@"; do
  case "$arg" in
    --) ;;
    --broadcast) BROADCAST=1 ;;
    --dry-run) BROADCAST=0 ;;
    *) echo "[minerva-bridge-deploy] unknown argument: $arg" >&2; exit 2 ;;
  esac
done

fail() {
  echo "[minerva-bridge-deploy] $*" >&2
  exit 1
}

case "$CHAIN_KEY" in
  sepolia) EXPECTED_CHAIN_ID=11155111; CHAIN_NAME="Ethereum Sepolia"; TESTNET=1 ;;
  robinhood-testnet) EXPECTED_CHAIN_ID=46630; CHAIN_NAME="Robinhood Chain Testnet"; TESTNET=1 ;;
  robinhood) EXPECTED_CHAIN_ID=4663; CHAIN_NAME="Robinhood Chain"; TESTNET=0 ;;
  ethereum) EXPECTED_CHAIN_ID=1; CHAIN_NAME="Ethereum"; TESTNET=0 ;;
  *) fail "unknown BRIDGE_REMOTE_CHAIN=$CHAIN_KEY (sepolia, robinhood-testnet, robinhood, ethereum)" ;;
esac
PREFIX="BRIDGE_$(printf '%s' "$CHAIN_KEY" | tr '[:lower:]-' '[:upper:]_')"
DEPLOYMENTS_FILE="${MINERVA_BRIDGE_DEPLOYMENTS_FILE:-$DEPLOYMENTS_DIR/$CHAIN_KEY.json}"

require_command() {
  command -v "$1" >/dev/null 2>&1 || fail "$1 is required"
}

env_or() {
  # env_or NAME FALLBACK_NAME... -> first non-empty value
  local name
  for name in "$@"; do
    if [[ -n "${!name:-}" ]]; then printf '%s' "${!name}"; return 0; fi
  done
  return 1
}

mask_address() {
  local value="$1"
  printf '%s...%s' "${value:0:8}" "${value: -6}"
}

is_address() {
  [[ "${1:-}" =~ ^0x[0-9a-fA-F]{40}$ ]]
}

has_code() {
  [[ "$(cast code "$1" --rpc-url "$RPC_URL")" != "0x" ]]
}

json_field() {
  local key="$1"
  node -e 'let d = ""; process.stdin.on("data", c => d += c); process.stdin.on("end", () => { const p = JSON.parse(d); const v = p[process.argv[1]]; if (v === undefined || v === null) process.exit(1); console.log(v); });' "$key"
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

forge_create() {
  local contract="$1"
  shift
  local args=(forge create --root "$ROOT_DIR/contracts" --rpc-url "$RPC_URL" --private-key "$ETHEREUM_DEPLOYER_PRIVATE_KEY" --json)
  if [[ "$BROADCAST" == "1" ]]; then
    args+=(--broadcast)
  fi
  args+=("$contract")
  if [[ "$#" -gt 0 ]]; then
    args+=(--constructor-args "$@")
  fi
  "${args[@]}"
}

send_tx() {
  local target="$1"
  shift
  cast send "$target" "$@" --rpc-url "$RPC_URL" --private-key "$ETHEREUM_DEPLOYER_PRIVATE_KEY" >/dev/null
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
  MRV_ADDRESS="$(env_or "${PREFIX}_MRV_TOKEN" SEPOLIA_MRV_TOKEN ETHEREUM_MRV_ADDRESS || true)"
else
  RPC_URL="$(env_or "${PREFIX}_RPC_URL")" || fail "${PREFIX}_RPC_URL is required"
  MRV_ADDRESS="$(env_or "${PREFIX}_MRV_TOKEN" || true)"
fi
: "${ETHEREUM_DEPLOYER_ADDRESS:?ETHEREUM_DEPLOYER_ADDRESS is required}"
: "${ETHEREUM_DEPLOYER_PRIVATE_KEY:?ETHEREUM_DEPLOYER_PRIVATE_KEY is required}"
: "${MINERVA_CHAIN_ID:=77138}"
: "${WITHDRAWAL_COOLDOWN_SECONDS:=604800}"
: "${EPOCH_LENGTH_SECONDS:=604800}"
: "${MAX_SINGLE_RELEASE_MRV_WEI:=100000000000000000000000}"
: "${DAILY_RELEASE_CAP_MRV_WEI:=500000000000000000000000}"
: "${BRIDGE_EXPIRY_MARGIN_SECONDS:=900}"

[[ "$ETHEREUM_DEPLOYER_ADDRESS" =~ ^0x[0-9a-fA-F]{40}$ ]] || fail "ETHEREUM_DEPLOYER_ADDRESS must be a 0x address"
[[ "$ETHEREUM_DEPLOYER_PRIVATE_KEY" =~ ^0x[0-9a-fA-F]{64}$ ]] || fail "ETHEREUM_DEPLOYER_PRIVATE_KEY must be a 32-byte 0x private key"
DERIVED_DEPLOYER="$(cast wallet address --private-key "$ETHEREUM_DEPLOYER_PRIVATE_KEY")"
[[ "${DERIVED_DEPLOYER,,}" == "${ETHEREUM_DEPLOYER_ADDRESS,,}" ]] || fail "private key does not match ETHEREUM_DEPLOYER_ADDRESS"

CHAIN_ID="$(cast chain-id --rpc-url "$RPC_URL")"
[[ "$CHAIN_ID" == "$EXPECTED_CHAIN_ID" ]] || fail "RPC chain id is $CHAIN_ID, expected $EXPECTED_CHAIN_ID for $CHAIN_NAME"

BALANCE_WEI="$(cast balance "$ETHEREUM_DEPLOYER_ADDRESS" --rpc-url "$RPC_URL")"
echo "[minerva-bridge-deploy] $CHAIN_NAME ($CHAIN_ID) deployer $(mask_address "$ETHEREUM_DEPLOYER_ADDRESS") balance ${BALANCE_WEI} wei"

forge build --root "$ROOT_DIR/contracts" >/dev/null

if is_address "$MRV_ADDRESS"; then
  has_code "$MRV_ADDRESS" || fail "MRV token $MRV_ADDRESS has no code on $CHAIN_NAME"
  echo "[minerva-bridge-deploy] MRV token $(mask_address "$MRV_ADDRESS") has contract code"
elif [[ "$TESTNET" == "1" && "${BRIDGE_DEPLOY_TEST_MRV:-0}" == "1" ]]; then
  echo "[minerva-bridge-deploy] no MRV token configured; MockMRV test token will be deployed (testnet only)"
else
  fail "${PREFIX}_MRV_TOKEN is required (set BRIDGE_DEPLOY_TEST_MRV=1 on a testnet to deploy MockMRV)"
fi

if [[ "$BROADCAST" != "1" ]]; then
  echo "[minerva-bridge-deploy] dry-run ok. Re-run with: BRIDGE_REMOTE_CHAIN=$CHAIN_KEY pnpm deploy:remote -- --broadcast"
  exit 0
fi

mkdir -p "$DEPLOYMENTS_DIR"

if ! is_address "$MRV_ADDRESS"; then
  echo "[minerva-bridge-deploy] deploying MockMRV test token"
  MRV_JSON="$(forge_create "src/MockMRV.sol:MockMRV")"
  MRV_ADDRESS="$(printf '%s' "$MRV_JSON" | json_field deployedTo)"
fi

REWARD_VAR="${PREFIX}_REWARD_DISTRIBUTOR"; VAULT_VAR="${PREFIX}_LIQUIDITY_VAULT"; REGISTRY_VAR="${PREFIX}_MESSAGE_REGISTRY"
GUARDIAN_VAR="${PREFIX}_GUARDIAN_MANAGER"; FEE_VAR="${PREFIX}_FEE_COLLECTOR"
REWARD_DISTRIBUTOR_ADDRESS="${!REWARD_VAR:-}"; VAULT_ADDRESS="${!VAULT_VAR:-}"; REGISTRY_ADDRESS="${!REGISTRY_VAR:-}"
GUARDIAN_MANAGER_ADDRESS="${!GUARDIAN_VAR:-}"; FEE_COLLECTOR_ADDRESS="${!FEE_VAR:-}"

if is_address "$REWARD_DISTRIBUTOR_ADDRESS" && has_code "$REWARD_DISTRIBUTOR_ADDRESS"; then
  echo "[minerva-bridge-deploy] using existing TimeWeightedETHRewardDistributor $(mask_address "$REWARD_DISTRIBUTOR_ADDRESS")"
else
  echo "[minerva-bridge-deploy] deploying TimeWeightedETHRewardDistributor"
  REWARD_DISTRIBUTOR_ADDRESS="$(forge_create "src/TimeWeightedETHRewardDistributor.sol:TimeWeightedETHRewardDistributor" "$ETHEREUM_DEPLOYER_ADDRESS" "$EPOCH_LENGTH_SECONDS" 0 | json_field deployedTo)"
fi

if is_address "$VAULT_ADDRESS" && has_code "$VAULT_ADDRESS"; then
  echo "[minerva-bridge-deploy] using existing MRVBridgeLiquidityVault $(mask_address "$VAULT_ADDRESS")"
else
  echo "[minerva-bridge-deploy] deploying MRVBridgeLiquidityVault"
  VAULT_ADDRESS="$(forge_create "src/MRVBridgeLiquidityVault.sol:MRVBridgeLiquidityVault" "$ETHEREUM_DEPLOYER_ADDRESS" "$MRV_ADDRESS" 1000000000000000000 "$WITHDRAWAL_COOLDOWN_SECONDS" "$MAX_SINGLE_RELEASE_MRV_WEI" "$DAILY_RELEASE_CAP_MRV_WEI" | json_field deployedTo)"
fi

if is_address "$REGISTRY_ADDRESS" && has_code "$REGISTRY_ADDRESS"; then
  echo "[minerva-bridge-deploy] using existing BridgeMessageRegistry $(mask_address "$REGISTRY_ADDRESS")"
else
  echo "[minerva-bridge-deploy] deploying BridgeMessageRegistry"
  REGISTRY_ADDRESS="$(forge_create "src/BridgeMessageRegistry.sol:BridgeMessageRegistry" "$ETHEREUM_DEPLOYER_ADDRESS" | json_field deployedTo)"
fi

if is_address "$GUARDIAN_MANAGER_ADDRESS" && has_code "$GUARDIAN_MANAGER_ADDRESS"; then
  echo "[minerva-bridge-deploy] using existing BridgeGuardianManager $(mask_address "$GUARDIAN_MANAGER_ADDRESS")"
else
  echo "[minerva-bridge-deploy] deploying BridgeGuardianManager (single deployer guardian; rotate to the real set before funds move)"
  GUARDIAN_MANAGER_ADDRESS="$(forge_create "src/BridgeGuardianManager.sol:BridgeGuardianManager" "$ETHEREUM_DEPLOYER_ADDRESS" "[$ETHEREUM_DEPLOYER_ADDRESS]" 1 | json_field deployedTo)"
fi

if is_address "$FEE_COLLECTOR_ADDRESS" && has_code "$FEE_COLLECTOR_ADDRESS"; then
  echo "[minerva-bridge-deploy] using existing BridgeFeeCollector $(mask_address "$FEE_COLLECTOR_ADDRESS")"
else
  echo "[minerva-bridge-deploy] deploying BridgeFeeCollector"
  FEE_COLLECTOR_ADDRESS="$(forge_create "src/BridgeFeeCollector.sol:BridgeFeeCollector" "$ETHEREUM_DEPLOYER_ADDRESS" "$ETHEREUM_DEPLOYER_ADDRESS" "$ETHEREUM_DEPLOYER_ADDRESS" | json_field deployedTo)"
fi

RELAYER_ROLE="$(cast keccak "RELAYER_ROLE")"
PAUSER_ROLE="$(cast keccak "PAUSER_ROLE")"
CAP_MANAGER_ROLE="$(cast keccak "CAP_MANAGER_ROLE")"
GUARDIAN_MANAGER_ROLE="$(cast keccak "GUARDIAN_MANAGER_ROLE")"
FEE_MANAGER_ROLE="$(cast keccak "FEE_MANAGER_ROLE")"
VAULT_ROLE="$(cast keccak "VAULT_ROLE")"

echo "[minerva-bridge-deploy] wiring contracts"
send_tx "$REWARD_DISTRIBUTOR_ADDRESS" "setVault(address)" "$VAULT_ADDRESS"
send_tx "$VAULT_ADDRESS" "setRewardDistributor(address)" "$REWARD_DISTRIBUTOR_ADDRESS"
send_tx "$VAULT_ADDRESS" "grantRole(bytes32,address)" "$RELAYER_ROLE" "$ETHEREUM_DEPLOYER_ADDRESS"
send_tx "$VAULT_ADDRESS" "grantRole(bytes32,address)" "$PAUSER_ROLE" "$ETHEREUM_DEPLOYER_ADDRESS"
send_tx "$VAULT_ADDRESS" "grantRole(bytes32,address)" "$CAP_MANAGER_ROLE" "$ETHEREUM_DEPLOYER_ADDRESS"
send_tx "$REGISTRY_ADDRESS" "grantRole(bytes32,address)" "$RELAYER_ROLE" "$ETHEREUM_DEPLOYER_ADDRESS"
send_tx "$GUARDIAN_MANAGER_ADDRESS" "grantRole(bytes32,address)" "$GUARDIAN_MANAGER_ROLE" "$ETHEREUM_DEPLOYER_ADDRESS"
send_tx "$FEE_COLLECTOR_ADDRESS" "grantRole(bytes32,address)" "$FEE_MANAGER_ROLE" "$ETHEREUM_DEPLOYER_ADDRESS"
send_tx "$FEE_COLLECTOR_ADDRESS" "setRewardDistributor(address)" "$REWARD_DISTRIBUTOR_ADDRESS"
# On-chain release verification: the vault needs the registry, the guardian set, both chain ids and the expiry margin.
send_tx "$VAULT_ADDRESS" "configureBridge(uint256,uint256,address,address,uint256)" "$MINERVA_CHAIN_ID" "$CHAIN_ID" "$REGISTRY_ADDRESS" "$GUARDIAN_MANAGER_ADDRESS" "$BRIDGE_EXPIRY_MARGIN_SECONDS"
send_tx "$REGISTRY_ADDRESS" "grantRole(bytes32,address)" "$VAULT_ROLE" "$VAULT_ADDRESS"

cat > "$DEPLOYMENTS_FILE" <<JSON
{
  "network": "$CHAIN_KEY",
  "chainName": "$CHAIN_NAME",
  "chainId": $CHAIN_ID,
  "minervaChainId": $MINERVA_CHAIN_ID,
  "deployedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "deployer": "$ETHEREUM_DEPLOYER_ADDRESS",
  "mrvToken": "$MRV_ADDRESS",
  "contracts": {
    "rewardDistributor": "$REWARD_DISTRIBUTOR_ADDRESS",
    "vault": "$VAULT_ADDRESS",
    "messageRegistry": "$REGISTRY_ADDRESS",
    "guardianManager": "$GUARDIAN_MANAGER_ADDRESS",
    "feeCollector": "$FEE_COLLECTOR_ADDRESS"
  },
  "safety": {
    "withdrawalCooldownSeconds": "$WITHDRAWAL_COOLDOWN_SECONDS",
    "epochLengthSeconds": "$EPOCH_LENGTH_SECONDS",
    "expiryMarginSeconds": "$BRIDGE_EXPIRY_MARGIN_SECONDS",
    "rewardModel": "time-weighted-share-seconds",
    "maxSingleReleaseMrvWei": "$MAX_SINGLE_RELEASE_MRV_WEI",
    "dailyReleaseCapMrvWei": "$DAILY_RELEASE_CAP_MRV_WEI"
  }
}
JSON

set_env_value "${PREFIX}_MRV_TOKEN" "$MRV_ADDRESS"
set_env_value "$REWARD_VAR" "$REWARD_DISTRIBUTOR_ADDRESS"
set_env_value "$VAULT_VAR" "$VAULT_ADDRESS"
set_env_value "$REGISTRY_VAR" "$REGISTRY_ADDRESS"
set_env_value "$GUARDIAN_VAR" "$GUARDIAN_MANAGER_ADDRESS"
set_env_value "$FEE_VAR" "$FEE_COLLECTOR_ADDRESS"
if [[ "$CHAIN_KEY" == "sepolia" ]]; then
  set_env_value ETHEREUM_VAULT_ADDRESS "$VAULT_ADDRESS"
  set_env_value REWARD_DISTRIBUTOR_ADDRESS "$REWARD_DISTRIBUTOR_ADDRESS"
  set_env_value BRIDGE_MESSAGE_REGISTRY_ADDRESS "$REGISTRY_ADDRESS"
  set_env_value BRIDGE_GUARDIAN_MANAGER_ADDRESS "$GUARDIAN_MANAGER_ADDRESS"
  set_env_value BRIDGE_FEE_COLLECTOR_ADDRESS "$FEE_COLLECTOR_ADDRESS"
fi

echo "[minerva-bridge-deploy] deployed vault $(mask_address "$VAULT_ADDRESS") on $CHAIN_NAME"
echo "[minerva-bridge-deploy] wrote $DEPLOYMENTS_FILE and updated $ENV_FILE"
echo "[minerva-bridge-deploy] next: BRIDGE_REMOTE_CHAIN=$CHAIN_KEY pnpm deploy:remote-adapter -- --broadcast"
