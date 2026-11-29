#!/usr/bin/env bash
# Runs a local Minerva devnet (chain 77137) whose genesis carries the native bridge contracts,
# with the remote chains named in MINERVA_BRIDGE_REMOTE_CHAINS of the env file. It is the
# Minerva side for exercising a remote chain (Robinhood Chain Testnet, Sepolia) end to end
# while the live testnet has no vault code.
#
#   pnpm devnet:bridge            # (re)create genesis + data under artifacts/ and start the node
#   pnpm devnet:bridge:status     # vault registration, liquidity, guardian balance
#   pnpm devnet:bridge:stop
#
# The tracked devnet genesis and deployments under ../network are not modified: everything is
# written to bridge/artifacts/minerva-devnet-bridge/ (ignored by git). Starting again wipes it.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
NETWORK_ROOT="${MINERVA_NETWORK_ROOT:-$(cd "$ROOT_DIR/../network" 2>/dev/null && pwd || echo "$ROOT_DIR/../network")}"
ENV_FILE="${MINERVA_BRIDGE_ENV_FILE:-$ROOT_DIR/.env.testnet.local}"
WORK_DIR="$ROOT_DIR/artifacts/minerva-devnet-bridge"
GENESIS="$WORK_DIR/genesis.json"
DEPLOYMENTS_DIR="$WORK_DIR/deployments"
DATA_DIR="$WORK_DIR/data"
RPC_PORT="${MINERVA_NODE_RPC_PORT:-8545}"
RPC_URL="http://127.0.0.1:$RPC_PORT"
VAULT=0x0000000000000000000000000000000000000303
ACTION="${1:-start}"

fail() {
  echo "[minerva-devnet-bridge] $*" >&2
  exit 1
}

node_env() {
  # Environment the network devnet scripts read.
  MINERVA_NETWORK=minerva-devnet \
  MINERVA_GENESIS_FILE="$GENESIS" \
  MINERVA_DEPLOYMENTS_DIR="$DEPLOYMENTS_DIR" \
  MINERVA_DATA_DIR="$DATA_DIR" \
  MINERVA_NODE_RPC_PORT="$RPC_PORT" \
  "$@"
}

rpc() {
  curl -s -m 5 -X POST -H 'content-type: application/json' --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":${2:-[]}}" "$RPC_URL"
}

status() {
  command -v cast >/dev/null 2>&1 || fail "cast is required"
  local chain_id
  chain_id="$(rpc eth_chainId | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{try{console.log(parseInt(JSON.parse(d).result,16))}catch{console.log("down")}})')"
  echo "[minerva-devnet-bridge] rpc $RPC_URL chain $chain_id"
  [[ "$chain_id" == "77137" ]] || fail "devnet is not answering as chain 77137"
  local code
  code="$(cast code "$VAULT" --rpc-url "$RPC_URL")"
  [[ "$code" != "0x" ]] || fail "native vault $VAULT has no code; run pnpm devnet:bridge"
  echo "[minerva-devnet-bridge] native vault $VAULT code $(( (${#code} - 2) / 2 )) bytes"
  echo "[minerva-devnet-bridge] remote chains $(cast call "$VAULT" 'remoteChainIds()(uint256[])' --rpc-url "$RPC_URL")"
  local default_chain
  default_chain="$(cast call "$VAULT" 'defaultRemoteChainId()(uint256)' --rpc-url "$RPC_URL" | awk '{print $1}')"
  echo "[minerva-devnet-bridge] default remote chain $default_chain, MRV $(cast call "$VAULT" 'remoteAssets(uint256)(address)' "$default_chain" --rpc-url "$RPC_URL")"
  echo "[minerva-devnet-bridge] native liquidity $(cast from-wei "$(cast call "$VAULT" 'availableNativeLiquidity()(uint256)' --rpc-url "$RPC_URL" | awk '{print $1}')" ether) MRV"
  if [[ -f "$DEPLOYMENTS_DIR/bridge-deployments.json" ]]; then
    local guardian
    guardian="$(node -e 'console.log(require(process.argv[1]).bridgeGuardian)' "$DEPLOYMENTS_DIR/bridge-deployments.json")"
    echo "[minerva-devnet-bridge] guardian $guardian balance $(cast from-wei "$(cast balance "$guardian" --rpc-url "$RPC_URL")" ether) MRV"
  fi
}

case "$ACTION" in
  stop)
    node_env bash "$NETWORK_ROOT/scripts/devnet/stop.sh"
    exit 0
    ;;
  status)
    status
    exit 0
    ;;
  start) ;;
  *) fail "usage: devnet-with-bridge.sh [start|stop|status]" ;;
esac

command -v forge >/dev/null 2>&1 || fail "forge is required"
command -v cast >/dev/null 2>&1 || fail "cast is required"
command -v node >/dev/null 2>&1 || fail "node is required"
[[ -f "$ENV_FILE" ]] || fail "missing env file: $ENV_FILE"
[[ -d "$NETWORK_ROOT/scripts/devnet" ]] || fail "network repo not found at $NETWORK_ROOT (set MINERVA_NETWORK_ROOT)"
TRACKED_GENESIS="$NETWORK_ROOT/clients/minerva-node/config/minerva-devnet/genesis.json"
[[ -f "$TRACKED_GENESIS" ]] || fail "missing devnet genesis: $TRACKED_GENESIS"

if [[ -f "$DATA_DIR/minerva-node.pid" ]]; then
  node_env bash "$NETWORK_ROOT/scripts/devnet/stop.sh"
fi
if rpc eth_chainId | grep -q '"result"'; then
  fail "something already answers on $RPC_URL; stop it (pnpm devnet:stop in ../network) or set MINERVA_NODE_RPC_PORT"
fi

rm -rf "$WORK_DIR"
mkdir -p "$WORK_DIR" "$DEPLOYMENTS_DIR"
cp "$TRACKED_GENESIS" "$GENESIS"

echo "[minerva-devnet-bridge] installing Minerva system contracts into $GENESIS"
forge build --root "$NETWORK_ROOT/contracts" >/dev/null
node "$NETWORK_ROOT/scripts/devnet/install-system-contracts.mjs" \
  --network minerva-devnet \
  --genesis "$GENESIS" \
  --deployments-dir "$DEPLOYMENTS_DIR" >/dev/null

echo "[minerva-devnet-bridge] installing native bridge contracts (remote chains from $ENV_FILE)"
forge build --root "$ROOT_DIR/contracts" >/dev/null
MINERVA_CHAIN_ID=77137 node "$ROOT_DIR/scripts/minerva/install-native-bridge-genesis.mjs" \
  --network minerva-devnet \
  --minerva-root "$NETWORK_ROOT" \
  --genesis "$GENESIS" \
  --deployments-dir "$DEPLOYMENTS_DIR" \
  --bridge-env-file "$ENV_FILE"

echo "[minerva-devnet-bridge] starting the devnet node"
MINERVA_SYSTEM_CONTRACTS_INSTALL=0 node_env bash "$NETWORK_ROOT/scripts/devnet/start.sh"

for _ in $(seq 1 60); do
  if rpc eth_chainId | grep -q '"result"'; then break; fi
  sleep 1
done
rpc eth_chainId | grep -q '"result"' || fail "node did not answer on $RPC_URL within 60 s (see $NETWORK_ROOT/logs/minerva-node.log)"

# Wait for the first mined block so the PQ account can transact right away.
for _ in $(seq 1 120); do
  if [[ "$(rpc eth_blockNumber | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{try{console.log(parseInt(JSON.parse(d).result,16))}catch{console.log(0)}})')" != "0" ]]; then break; fi
  sleep 1
done

status
echo "[minerva-devnet-bridge] env file now points MINERVA_* at the genesis contracts; set MINERVA_RPC_URL=$RPC_URL and MINERVA_CHAIN_ID=77137 there"
