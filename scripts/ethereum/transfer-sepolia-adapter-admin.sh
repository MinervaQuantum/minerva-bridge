#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ENV_FILE="${MINERVA_BRIDGE_ENV_FILE:-$ROOT_DIR/.env.testnet.local}"

fail() {
  echo "[minerva-sepolia-admin] $*" >&2
  exit 1
}

mask_address() {
  local value="$1"
  printf '%s...%s' "${value:0:8}" "${value: -6}"
}

command -v cast >/dev/null 2>&1 || fail "cast is required"
[[ -f "$ENV_FILE" ]] || fail "missing env file: $ENV_FILE"
set -a
source "$ENV_FILE"
set +a

: "${ETHEREUM_RPC_URL:?ETHEREUM_RPC_URL is required}"
: "${ETHEREUM_DEPLOYER_PRIVATE_KEY:?ETHEREUM_DEPLOYER_PRIVATE_KEY is required}"
: "${ETHEREUM_DEPLOYER_ADDRESS:?ETHEREUM_DEPLOYER_ADDRESS is required}"
: "${SEPOLIA_DEPOSIT_ADAPTER:?SEPOLIA_DEPOSIT_ADAPTER is required}"
: "${SEPOLIA_BRIDGE_ADMIN_ADDRESS:?SEPOLIA_BRIDGE_ADMIN_ADDRESS must be a multisig/timelock/control address}"

[[ "$SEPOLIA_BRIDGE_ADMIN_ADDRESS" =~ ^0x[0-9a-fA-F]{40}$ ]] || fail "SEPOLIA_BRIDGE_ADMIN_ADDRESS must be a 0x address"
[[ "${SEPOLIA_BRIDGE_ADMIN_ADDRESS,,}" != "${ETHEREUM_DEPLOYER_ADDRESS,,}" ]] || fail "refusing to transfer admin back to the deployer EOA"
[[ "$(cast chain-id --rpc-url "$ETHEREUM_RPC_URL")" == "11155111" ]] || fail "RPC is not Sepolia"
[[ "$(cast code "$SEPOLIA_DEPOSIT_ADAPTER" --rpc-url "$ETHEREUM_RPC_URL")" != "0x" ]] || fail "SEPOLIA_DEPOSIT_ADAPTER has no code"

CURRENT_OWNER="$(cast call "$SEPOLIA_DEPOSIT_ADAPTER" "owner()(address)" --rpc-url "$ETHEREUM_RPC_URL")"
if [[ "${CURRENT_OWNER,,}" == "${SEPOLIA_BRIDGE_ADMIN_ADDRESS,,}" ]]; then
  echo "[minerva-sepolia-admin] adapter already owned by $(mask_address "$SEPOLIA_BRIDGE_ADMIN_ADDRESS")"
  exit 0
fi
[[ "${CURRENT_OWNER,,}" == "${ETHEREUM_DEPLOYER_ADDRESS,,}" ]] || fail "current owner is not ETHEREUM_DEPLOYER_ADDRESS; refusing blind transfer"

cast send "$SEPOLIA_DEPOSIT_ADAPTER" \
  "transferOwnership(address)" \
  "$SEPOLIA_BRIDGE_ADMIN_ADDRESS" \
  --rpc-url "$ETHEREUM_RPC_URL" \
  --private-key "$ETHEREUM_DEPLOYER_PRIVATE_KEY" >/dev/null

echo "[minerva-sepolia-admin] transferred adapter owner to $(mask_address "$SEPOLIA_BRIDGE_ADMIN_ADDRESS")"
