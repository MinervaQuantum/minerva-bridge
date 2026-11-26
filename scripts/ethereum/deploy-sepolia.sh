#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ENV_FILE="${MINERVA_BRIDGE_ENV_FILE:-$ROOT_DIR/.env.testnet.local}"
DEPLOYMENTS_DIR="$ROOT_DIR/deployments"
DEPLOYMENTS_FILE="${MINERVA_BRIDGE_DEPLOYMENTS_FILE:-$DEPLOYMENTS_DIR/sepolia.json}"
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

require_command() {
  command -v "$1" >/dev/null 2>&1 || fail "$1 is required"
}

require_env() {
  local name="$1"
  [[ -n "${!name:-}" ]] || fail "$name is required in $ENV_FILE"
}

mask_address() {
  local value="$1"
  printf '%s...%s' "${value:0:8}" "${value: -6}"
}

is_address() {
  [[ "${1:-}" =~ ^0x[0-9a-fA-F]{40}$ ]]
}

has_code() {
  local value="$1"
  [[ "$(cast code "$value" --rpc-url "$ETHEREUM_RPC_URL")" != "0x" ]]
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
  local args=(forge create --root "$ROOT_DIR/contracts" --rpc-url "$ETHEREUM_RPC_URL" --private-key "$ETHEREUM_DEPLOYER_PRIVATE_KEY" --json)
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
  cast send "$target" "$@" --rpc-url "$ETHEREUM_RPC_URL" --private-key "$ETHEREUM_DEPLOYER_PRIVATE_KEY" >/dev/null
}

require_command forge
require_command cast
require_command node

[[ -f "$ENV_FILE" ]] || fail "missing env file: $ENV_FILE"
set -a
source "$ENV_FILE"
set +a

require_env ETHEREUM_RPC_URL
require_env ETHEREUM_CHAIN_ID
require_env ETHEREUM_DEPLOYER_ADDRESS
require_env ETHEREUM_DEPLOYER_PRIVATE_KEY
require_env ETHEREUM_MRV_ADDRESS
require_env WITHDRAWAL_COOLDOWN_SECONDS
require_env EPOCH_LENGTH_SECONDS
require_env MAX_SINGLE_RELEASE_MRV_WEI
require_env DAILY_RELEASE_CAP_MRV_WEI

[[ "$ETHEREUM_CHAIN_ID" == "11155111" ]] || fail "ETHEREUM_CHAIN_ID must be 11155111 for Sepolia"
[[ "$ETHEREUM_MRV_ADDRESS" =~ ^0x[0-9a-fA-F]{40}$ ]] || fail "ETHEREUM_MRV_ADDRESS must be a 0x address"
[[ "$ETHEREUM_DEPLOYER_ADDRESS" =~ ^0x[0-9a-fA-F]{40}$ ]] || fail "ETHEREUM_DEPLOYER_ADDRESS must be a 0x address"
[[ "$ETHEREUM_DEPLOYER_PRIVATE_KEY" =~ ^0x[0-9a-fA-F]{64}$ ]] || fail "ETHEREUM_DEPLOYER_PRIVATE_KEY must be a 32-byte 0x private key"

DERIVED_DEPLOYER="$(cast wallet address --private-key "$ETHEREUM_DEPLOYER_PRIVATE_KEY")"
[[ "${DERIVED_DEPLOYER,,}" == "${ETHEREUM_DEPLOYER_ADDRESS,,}" ]] || fail "private key does not match ETHEREUM_DEPLOYER_ADDRESS"

CHAIN_ID="$(cast chain-id --rpc-url "$ETHEREUM_RPC_URL")"
[[ "$CHAIN_ID" == "11155111" ]] || fail "RPC chain ID is $CHAIN_ID, expected Sepolia 11155111"

MRV_CODE="$(cast code "$ETHEREUM_MRV_ADDRESS" --rpc-url "$ETHEREUM_RPC_URL")"
[[ "$MRV_CODE" != "0x" ]] || fail "ETHEREUM_MRV_ADDRESS has no code on Sepolia"

BALANCE_WEI="$(cast balance "$ETHEREUM_DEPLOYER_ADDRESS" --rpc-url "$ETHEREUM_RPC_URL")"
echo "[minerva-bridge-deploy] Sepolia deployer $(mask_address "$ETHEREUM_DEPLOYER_ADDRESS") balance ${BALANCE_WEI} wei"
echo "[minerva-bridge-deploy] MRV token $(mask_address "$ETHEREUM_MRV_ADDRESS") has contract code"

forge build --root "$ROOT_DIR/contracts" >/dev/null

if [[ "$BROADCAST" != "1" ]]; then
  echo "[minerva-bridge-deploy] dry-run ok. Re-run with: pnpm deploy:sepolia -- --broadcast"
  exit 0
fi

mkdir -p "$DEPLOYMENTS_DIR"

if is_address "${REWARD_DISTRIBUTOR_ADDRESS:-}" && has_code "$REWARD_DISTRIBUTOR_ADDRESS"; then
  echo "[minerva-bridge-deploy] using existing TimeWeightedETHRewardDistributor $(mask_address "$REWARD_DISTRIBUTOR_ADDRESS")"
else
  echo "[minerva-bridge-deploy] deploying TimeWeightedETHRewardDistributor"
  REWARDS_JSON="$(forge_create "src/TimeWeightedETHRewardDistributor.sol:TimeWeightedETHRewardDistributor" "$ETHEREUM_DEPLOYER_ADDRESS" "$EPOCH_LENGTH_SECONDS" 0)"
  REWARD_DISTRIBUTOR_ADDRESS="$(printf '%s' "$REWARDS_JSON" | json_field deployedTo)"
fi

if is_address "${ETHEREUM_VAULT_ADDRESS:-}" && has_code "$ETHEREUM_VAULT_ADDRESS"; then
  echo "[minerva-bridge-deploy] using existing MRVBridgeLiquidityVault $(mask_address "$ETHEREUM_VAULT_ADDRESS")"
else
  echo "[minerva-bridge-deploy] deploying MRVBridgeLiquidityVault"
  VAULT_JSON="$(forge_create "src/MRVBridgeLiquidityVault.sol:MRVBridgeLiquidityVault" "$ETHEREUM_DEPLOYER_ADDRESS" "$ETHEREUM_MRV_ADDRESS" 1000000000000000000 "$WITHDRAWAL_COOLDOWN_SECONDS" "$MAX_SINGLE_RELEASE_MRV_WEI" "$DAILY_RELEASE_CAP_MRV_WEI")"
  ETHEREUM_VAULT_ADDRESS="$(printf '%s' "$VAULT_JSON" | json_field deployedTo)"
fi

if is_address "${BRIDGE_MESSAGE_REGISTRY_ADDRESS:-}" && has_code "$BRIDGE_MESSAGE_REGISTRY_ADDRESS"; then
  echo "[minerva-bridge-deploy] using existing BridgeMessageRegistry $(mask_address "$BRIDGE_MESSAGE_REGISTRY_ADDRESS")"
else
  echo "[minerva-bridge-deploy] deploying BridgeMessageRegistry"
  REGISTRY_JSON="$(forge_create "src/BridgeMessageRegistry.sol:BridgeMessageRegistry" "$ETHEREUM_DEPLOYER_ADDRESS")"
  BRIDGE_MESSAGE_REGISTRY_ADDRESS="$(printf '%s' "$REGISTRY_JSON" | json_field deployedTo)"
fi

if is_address "${BRIDGE_GUARDIAN_MANAGER_ADDRESS:-}" && has_code "$BRIDGE_GUARDIAN_MANAGER_ADDRESS"; then
  echo "[minerva-bridge-deploy] using existing BridgeGuardianManager $(mask_address "$BRIDGE_GUARDIAN_MANAGER_ADDRESS")"
else
  echo "[minerva-bridge-deploy] deploying BridgeGuardianManager"
  GUARDIAN_JSON="$(forge_create "src/BridgeGuardianManager.sol:BridgeGuardianManager" "$ETHEREUM_DEPLOYER_ADDRESS" "[$ETHEREUM_DEPLOYER_ADDRESS]" 1)"
  BRIDGE_GUARDIAN_MANAGER_ADDRESS="$(printf '%s' "$GUARDIAN_JSON" | json_field deployedTo)"
fi

if is_address "${BRIDGE_FEE_COLLECTOR_ADDRESS:-}" && has_code "$BRIDGE_FEE_COLLECTOR_ADDRESS"; then
  echo "[minerva-bridge-deploy] using existing BridgeFeeCollector $(mask_address "$BRIDGE_FEE_COLLECTOR_ADDRESS")"
else
  echo "[minerva-bridge-deploy] deploying BridgeFeeCollector"
  FEE_JSON="$(forge_create "src/BridgeFeeCollector.sol:BridgeFeeCollector" "$ETHEREUM_DEPLOYER_ADDRESS" "$ETHEREUM_DEPLOYER_ADDRESS" "$ETHEREUM_DEPLOYER_ADDRESS")"
  BRIDGE_FEE_COLLECTOR_ADDRESS="$(printf '%s' "$FEE_JSON" | json_field deployedTo)"
fi

RELAYER_ROLE="$(cast keccak "RELAYER_ROLE")"
PAUSER_ROLE="$(cast keccak "PAUSER_ROLE")"
CAP_MANAGER_ROLE="$(cast keccak "CAP_MANAGER_ROLE")"
GUARDIAN_MANAGER_ROLE="$(cast keccak "GUARDIAN_MANAGER_ROLE")"
FEE_MANAGER_ROLE="$(cast keccak "FEE_MANAGER_ROLE")"

echo "[minerva-bridge-deploy] wiring contracts"
send_tx "$REWARD_DISTRIBUTOR_ADDRESS" "setVault(address)" "$ETHEREUM_VAULT_ADDRESS"
send_tx "$ETHEREUM_VAULT_ADDRESS" "setRewardDistributor(address)" "$REWARD_DISTRIBUTOR_ADDRESS"
send_tx "$ETHEREUM_VAULT_ADDRESS" "grantRole(bytes32,address)" "$RELAYER_ROLE" "$ETHEREUM_DEPLOYER_ADDRESS"
send_tx "$ETHEREUM_VAULT_ADDRESS" "grantRole(bytes32,address)" "$PAUSER_ROLE" "$ETHEREUM_DEPLOYER_ADDRESS"
send_tx "$ETHEREUM_VAULT_ADDRESS" "grantRole(bytes32,address)" "$CAP_MANAGER_ROLE" "$ETHEREUM_DEPLOYER_ADDRESS"
send_tx "$BRIDGE_MESSAGE_REGISTRY_ADDRESS" "grantRole(bytes32,address)" "$RELAYER_ROLE" "$ETHEREUM_DEPLOYER_ADDRESS"
send_tx "$BRIDGE_GUARDIAN_MANAGER_ADDRESS" "grantRole(bytes32,address)" "$GUARDIAN_MANAGER_ROLE" "$ETHEREUM_DEPLOYER_ADDRESS"
send_tx "$BRIDGE_FEE_COLLECTOR_ADDRESS" "grantRole(bytes32,address)" "$FEE_MANAGER_ROLE" "$ETHEREUM_DEPLOYER_ADDRESS"
send_tx "$BRIDGE_FEE_COLLECTOR_ADDRESS" "setRewardDistributor(address)" "$REWARD_DISTRIBUTOR_ADDRESS"
# On-chain release verification: the vault needs the registry, the guardian set, chain IDs, and the expiry margin.
VAULT_ROLE="$(cast keccak "VAULT_ROLE")"
send_tx "$ETHEREUM_VAULT_ADDRESS" "configureBridge(uint256,uint256,address,address,uint256)" "${MINERVA_CHAIN_ID:-77137}" "$ETHEREUM_CHAIN_ID" "$BRIDGE_MESSAGE_REGISTRY_ADDRESS" "$BRIDGE_GUARDIAN_MANAGER_ADDRESS" "${BRIDGE_EXPIRY_MARGIN_SECONDS:-900}"
send_tx "$BRIDGE_MESSAGE_REGISTRY_ADDRESS" "grantRole(bytes32,address)" "$VAULT_ROLE" "$ETHEREUM_VAULT_ADDRESS"

cat > "$DEPLOYMENTS_FILE" <<JSON
{
  "network": "sepolia",
  "chainId": 11155111,
  "deployedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "deployer": "$ETHEREUM_DEPLOYER_ADDRESS",
  "ethereumMRV": "$ETHEREUM_MRV_ADDRESS",
  "contracts": {
    "rewardDistributor": "$REWARD_DISTRIBUTOR_ADDRESS",
    "vault": "$ETHEREUM_VAULT_ADDRESS",
    "messageRegistry": "$BRIDGE_MESSAGE_REGISTRY_ADDRESS",
    "guardianManager": "$BRIDGE_GUARDIAN_MANAGER_ADDRESS",
    "feeCollector": "$BRIDGE_FEE_COLLECTOR_ADDRESS"
  },
  "safety": {
    "withdrawalCooldownSeconds": "$WITHDRAWAL_COOLDOWN_SECONDS",
    "epochLengthSeconds": "$EPOCH_LENGTH_SECONDS",
    "expiryMarginSeconds": "${BRIDGE_EXPIRY_MARGIN_SECONDS:-900}",
    "rewardModel": "time-weighted-share-seconds",
    "maxSingleReleaseMrvWei": "$MAX_SINGLE_RELEASE_MRV_WEI",
    "dailyReleaseCapMrvWei": "$DAILY_RELEASE_CAP_MRV_WEI"
  }
}
JSON

set_env_value ETHEREUM_VAULT_ADDRESS "$ETHEREUM_VAULT_ADDRESS"
set_env_value REWARD_DISTRIBUTOR_ADDRESS "$REWARD_DISTRIBUTOR_ADDRESS"
set_env_value BRIDGE_MESSAGE_REGISTRY_ADDRESS "$BRIDGE_MESSAGE_REGISTRY_ADDRESS"
set_env_value BRIDGE_GUARDIAN_MANAGER_ADDRESS "$BRIDGE_GUARDIAN_MANAGER_ADDRESS"
set_env_value BRIDGE_FEE_COLLECTOR_ADDRESS "$BRIDGE_FEE_COLLECTOR_ADDRESS"

echo "[minerva-bridge-deploy] deployed vault $(mask_address "$ETHEREUM_VAULT_ADDRESS")"
echo "[minerva-bridge-deploy] wrote $DEPLOYMENTS_FILE and updated $ENV_FILE"
