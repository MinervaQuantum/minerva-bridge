#!/usr/bin/env bash
# Deposits ERC-20 MRV into one remote chain's liquidity vault so Minerva -> remote releases can
# be paid out.
#
#   BRIDGE_REMOTE_CHAIN=robinhood-testnet BRIDGE_SEED_AMOUNT_MRV=1000 pnpm seed:remote-liquidity
#   BRIDGE_REMOTE_CHAIN=robinhood-testnet BRIDGE_SEED_MINT_TEST_MRV=1 pnpm seed:remote-liquidity
#
# BRIDGE_SEED_MINT_TEST_MRV=1 first mints the amount on the MockMRV test token (testnets only);
# on a real token the deployer must already hold the MRV.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ENV_FILE="${MINERVA_BRIDGE_ENV_FILE:-$ROOT_DIR/.env.testnet.local}"
CHAIN_KEY="${BRIDGE_REMOTE_CHAIN:-sepolia}"

fail() {
  echo "[minerva-seed-liquidity] $*" >&2
  exit 1
}

case "$CHAIN_KEY" in
  sepolia) EXPECTED_CHAIN_ID=11155111; CHAIN_NAME="Ethereum Sepolia"; TESTNET=1 ;;
  robinhood-testnet) EXPECTED_CHAIN_ID=46630; CHAIN_NAME="Robinhood Chain Testnet"; TESTNET=1 ;;
  robinhood) EXPECTED_CHAIN_ID=4663; CHAIN_NAME="Robinhood Chain"; TESTNET=0 ;;
  ethereum) EXPECTED_CHAIN_ID=1; CHAIN_NAME="Ethereum"; TESTNET=0 ;;
  *) fail "unknown BRIDGE_REMOTE_CHAIN=$CHAIN_KEY" ;;
esac
PREFIX="BRIDGE_$(printf '%s' "$CHAIN_KEY" | tr '[:lower:]-' '[:upper:]_')"

env_or() {
  local name
  for name in "$@"; do
    if [[ -n "${!name:-}" ]]; then printf '%s' "${!name}"; return 0; fi
  done
  return 1
}

mask_address() {
  printf '%s...%s' "${1:0:8}" "${1: -6}"
}

command -v cast >/dev/null 2>&1 || fail "cast is required"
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
else
  RPC_URL="$(env_or "${PREFIX}_RPC_URL")" || fail "${PREFIX}_RPC_URL is required"
  MRV_TOKEN="$(env_or "${PREFIX}_MRV_TOKEN")" || fail "${PREFIX}_MRV_TOKEN is required (run deploy:remote first)"
  LIQUIDITY_VAULT="$(env_or "${PREFIX}_LIQUIDITY_VAULT")" || fail "${PREFIX}_LIQUIDITY_VAULT is required (run deploy:remote first)"
fi
: "${ETHEREUM_DEPLOYER_PRIVATE_KEY:?ETHEREUM_DEPLOYER_PRIVATE_KEY is required}"
: "${ETHEREUM_DEPLOYER_ADDRESS:?ETHEREUM_DEPLOYER_ADDRESS is required}"
AMOUNT_MRV="${BRIDGE_SEED_AMOUNT_MRV:-1000}"
AMOUNT_WEI="$(cast to-wei "$AMOUNT_MRV" ether)"

CHAIN_ID="$(cast chain-id --rpc-url "$RPC_URL")"
[[ "$CHAIN_ID" == "$EXPECTED_CHAIN_ID" ]] || fail "RPC chain id is $CHAIN_ID, expected $EXPECTED_CHAIN_ID for $CHAIN_NAME"
[[ "$(cast code "$MRV_TOKEN" --rpc-url "$RPC_URL")" != "0x" ]] || fail "MRV token has no code on $CHAIN_NAME"
[[ "$(cast code "$LIQUIDITY_VAULT" --rpc-url "$RPC_URL")" != "0x" ]] || fail "liquidity vault has no code on $CHAIN_NAME"

send() {
  cast send "$@" --rpc-url "$RPC_URL" --private-key "$ETHEREUM_DEPLOYER_PRIVATE_KEY" >/dev/null
}

balance() {
  cast call "$MRV_TOKEN" "balanceOf(address)(uint256)" "$ETHEREUM_DEPLOYER_ADDRESS" --rpc-url "$RPC_URL" | awk '{print $1}'
}

if [[ "${BRIDGE_SEED_MINT_TEST_MRV:-0}" == "1" ]]; then
  [[ "$TESTNET" == "1" ]] || fail "BRIDGE_SEED_MINT_TEST_MRV only applies to testnets"
  echo "[minerva-seed-liquidity] minting $AMOUNT_MRV test MRV to the deployer on $CHAIN_NAME"
  send "$MRV_TOKEN" "mint(address,uint256)" "$ETHEREUM_DEPLOYER_ADDRESS" "$AMOUNT_WEI"
fi

HELD="$(balance)"
if (( $(echo "$HELD < $AMOUNT_WEI" | bc) )); then
  fail "deployer holds $HELD wei of MRV, needs $AMOUNT_WEI (set BRIDGE_SEED_MINT_TEST_MRV=1 on a testnet with MockMRV)"
fi

echo "[minerva-seed-liquidity] approving $(mask_address "$LIQUIDITY_VAULT") for $AMOUNT_MRV MRV"
send "$MRV_TOKEN" "approve(address,uint256)" "$LIQUIDITY_VAULT" "$AMOUNT_WEI"
echo "[minerva-seed-liquidity] depositing $AMOUNT_MRV MRV into the $CHAIN_NAME liquidity vault"
send "$LIQUIDITY_VAULT" "deposit(uint256)" "$AMOUNT_WEI"

AVAILABLE="$(cast call "$LIQUIDITY_VAULT" "availableLiquidity()(uint256)" --rpc-url "$RPC_URL" | awk '{print $1}')"
echo "[minerva-seed-liquidity] available liquidity on $CHAIN_NAME: $(cast from-wei "$AVAILABLE" ether) MRV"
