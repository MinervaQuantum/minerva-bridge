#!/usr/bin/env bash
# Rotates a remote chain's BridgeGuardianManager from the single deployer guardian (what
# deploy-remote-chain.sh installs) to the real guardian set:
#
#   BRIDGE_REMOTE_CHAIN=robinhood-testnet pnpm guardians:remote
#
# Reads BRIDGE_<KEY>_GUARDIAN_ADDRESSES (comma separated) and BRIDGE_<KEY>_GUARDIAN_THRESHOLD
# (default: majority). Adds the missing guardians, sets the threshold, then removes the deployer
# unless it is in the new set. Idempotent. Sends from ETHEREUM_DEPLOYER_PRIVATE_KEY, which must
# hold GUARDIAN_MANAGER_ROLE (the deploy grants it to the deployer).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ENV_FILE="${MINERVA_BRIDGE_ENV_FILE:-$ROOT_DIR/.env.testnet.local}"
CHAIN_KEY="${BRIDGE_REMOTE_CHAIN:-robinhood-testnet}"

fail() { echo "[minerva-remote-guardians] $*" >&2; exit 1; }
log() { echo "[minerva-remote-guardians] $*"; }

case "$CHAIN_KEY" in
  sepolia) EXPECTED_CHAIN_ID=11155111 ;;
  robinhood-testnet) EXPECTED_CHAIN_ID=46630 ;;
  robinhood) EXPECTED_CHAIN_ID=4663 ;;
  ethereum) EXPECTED_CHAIN_ID=1 ;;
  *) fail "unknown BRIDGE_REMOTE_CHAIN=$CHAIN_KEY" ;;
esac
PREFIX="BRIDGE_$(printf '%s' "$CHAIN_KEY" | tr '[:lower:]-' '[:upper:]_')"

command -v cast >/dev/null 2>&1 || fail "cast is required"
[[ -f "$ENV_FILE" ]] || fail "missing env file: $ENV_FILE"
set -a; source "$ENV_FILE"; set +a
source "$ROOT_DIR/scripts/lib/load-secrets.sh"
load_bridge_secrets

RPC_VAR="${PREFIX}_RPC_URL"; MANAGER_VAR="${PREFIX}_GUARDIAN_MANAGER"; ADDRS_VAR="${PREFIX}_GUARDIAN_ADDRESSES"; THRESHOLD_VAR="${PREFIX}_GUARDIAN_THRESHOLD"
RPC_URL="${!RPC_VAR:-}"; MANAGER="${!MANAGER_VAR:-}"; ADDRS="${!ADDRS_VAR:-}"
[[ -n "$RPC_URL" ]] || fail "$RPC_VAR is required"
[[ "$MANAGER" =~ ^0x[0-9a-fA-F]{40}$ ]] || fail "$MANAGER_VAR is required (run deploy:remote first)"
[[ -n "$ADDRS" ]] || fail "$ADDRS_VAR is required (comma separated guardian addresses)"
: "${ETHEREUM_DEPLOYER_PRIVATE_KEY:?ETHEREUM_DEPLOYER_PRIVATE_KEY is required}"
: "${ETHEREUM_DEPLOYER_ADDRESS:?ETHEREUM_DEPLOYER_ADDRESS is required}"

IFS=',' read -r -a GUARDIANS <<< "$ADDRS"
COUNT=${#GUARDIANS[@]}
THRESHOLD="${!THRESHOLD_VAR:-$(( COUNT / 2 + 1 ))}"
(( THRESHOLD >= 1 && THRESHOLD <= COUNT )) || fail "threshold $THRESHOLD does not fit $COUNT guardians"

CHAIN_ID="$(cast chain-id --rpc-url "$RPC_URL")"
[[ "$CHAIN_ID" == "$EXPECTED_CHAIN_ID" ]] || fail "RPC chain id is $CHAIN_ID, expected $EXPECTED_CHAIN_ID"
[[ "$(cast code "$MANAGER" --rpc-url "$RPC_URL")" != "0x" ]] || fail "guardian manager has no code"

send() { cast send "$@" --rpc-url "$RPC_URL" --private-key "$ETHEREUM_DEPLOYER_PRIVATE_KEY" >/dev/null; }
is_guardian() { [[ "$(cast call "$MANAGER" 'isGuardian(address)(bool)' "$1" --rpc-url "$RPC_URL")" == "true" ]]; }

ROLE="$(cast keccak GUARDIAN_MANAGER_ROLE)"
if [[ "$(cast call "$MANAGER" 'hasRole(bytes32,address)(bool)' "$ROLE" "$ETHEREUM_DEPLOYER_ADDRESS" --rpc-url "$RPC_URL")" != "true" ]]; then
  log "granting GUARDIAN_MANAGER_ROLE to the deployer"
  send "$MANAGER" "grantRole(bytes32,address)" "$ROLE" "$ETHEREUM_DEPLOYER_ADDRESS"
fi

for g in "${GUARDIANS[@]}"; do
  g="$(cast to-check-sum-address "$g")"
  if is_guardian "$g"; then log "guardian $g already present"; else log "adding guardian $g"; send "$MANAGER" "addGuardian(address)" "$g"; fi
done

# Threshold first when it must drop, removal first when it must rise above the current count.
CURRENT="$(cast call "$MANAGER" 'threshold()(uint256)' --rpc-url "$RPC_URL" | awk '{print $1}')"
if [[ "$CURRENT" != "$THRESHOLD" ]]; then log "setting threshold $CURRENT -> $THRESHOLD"; send "$MANAGER" "setThreshold(uint256)" "$THRESHOLD"; fi

DEPLOYER_IN_SET=0
for g in "${GUARDIANS[@]}"; do [[ "${g,,}" == "${ETHEREUM_DEPLOYER_ADDRESS,,}" ]] && DEPLOYER_IN_SET=1; done
if (( DEPLOYER_IN_SET == 0 )) && is_guardian "$ETHEREUM_DEPLOYER_ADDRESS"; then
  log "removing the deployer from the guardian set"
  send "$MANAGER" "removeGuardian(address)" "$ETHEREUM_DEPLOYER_ADDRESS"
fi

log "guardian manager $MANAGER: $(cast call "$MANAGER" 'guardianCount()(uint256)' --rpc-url "$RPC_URL" | awk '{print $1}') guardians, threshold $(cast call "$MANAGER" 'threshold()(uint256)' --rpc-url "$RPC_URL" | awk '{print $1}')"
