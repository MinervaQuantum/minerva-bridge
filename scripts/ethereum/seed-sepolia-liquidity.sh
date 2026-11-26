#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ENV_FILE="${MINERVA_BRIDGE_ENV_FILE:-$ROOT_DIR/.env.testnet.local}"
AMOUNT_WEI="${SEPOLIA_SEED_LIQUIDITY_WEI:-10000000000000000000000}"

fail() {
  echo "[minerva-bridge-seed-liquidity] $*" >&2
  exit 1
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || fail "$1 is required"
}

require_env() {
  local name="$1"
  [[ -n "${!name:-}" ]] || fail "$name is required in $ENV_FILE"
}

require_command cast
[[ -f "$ENV_FILE" ]] || fail "missing env file: $ENV_FILE"

set -a
source "$ENV_FILE"
set +a

require_env ETHEREUM_RPC_URL
require_env ETHEREUM_DEPLOYER_ADDRESS
require_env ETHEREUM_DEPLOYER_PRIVATE_KEY
require_env ETHEREUM_MRV_ADDRESS
require_env ETHEREUM_VAULT_ADDRESS

[[ "$AMOUNT_WEI" =~ ^[0-9]+$ ]] || fail "SEPOLIA_SEED_LIQUIDITY_WEI must be an integer wei amount"
[[ "$ETHEREUM_DEPLOYER_PRIVATE_KEY" =~ ^0x[0-9a-fA-F]{64}$ ]] || fail "ETHEREUM_DEPLOYER_PRIVATE_KEY must be a 32-byte 0x private key"

DERIVED_DEPLOYER="$(cast wallet address --private-key "$ETHEREUM_DEPLOYER_PRIVATE_KEY")"
[[ "${DERIVED_DEPLOYER,,}" == "${ETHEREUM_DEPLOYER_ADDRESS,,}" ]] || fail "private key does not match ETHEREUM_DEPLOYER_ADDRESS"

MRV_BALANCE="$(cast call "$ETHEREUM_MRV_ADDRESS" "balanceOf(address)(uint256)" "$ETHEREUM_DEPLOYER_ADDRESS" --rpc-url "$ETHEREUM_RPC_URL" | awk '{print $1}')"
if (( MRV_BALANCE < AMOUNT_WEI )); then
  fail "deployer MRV balance is $MRV_BALANCE wei, need $AMOUNT_WEI wei"
fi

echo "[minerva-bridge-seed-liquidity] approving vault for $AMOUNT_WEI wei"
cast send "$ETHEREUM_MRV_ADDRESS" "approve(address,uint256)" "$ETHEREUM_VAULT_ADDRESS" "$AMOUNT_WEI" \
  --rpc-url "$ETHEREUM_RPC_URL" \
  --private-key "$ETHEREUM_DEPLOYER_PRIVATE_KEY" >/dev/null

echo "[minerva-bridge-seed-liquidity] depositing MRV liquidity"
cast send "$ETHEREUM_VAULT_ADDRESS" "deposit(uint256)" "$AMOUNT_WEI" \
  --rpc-url "$ETHEREUM_RPC_URL" \
  --private-key "$ETHEREUM_DEPLOYER_PRIVATE_KEY" >/dev/null

AVAILABLE="$(cast call "$ETHEREUM_VAULT_ADDRESS" "availableLiquidity()(uint256)" --rpc-url "$ETHEREUM_RPC_URL" | awk '{print $1}')"
echo "[minerva-bridge-seed-liquidity] available Sepolia vault liquidity: $AVAILABLE wei"
