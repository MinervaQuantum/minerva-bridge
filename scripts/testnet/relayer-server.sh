#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
MINERVA_NETWORK_ROOT="${MINERVA_NETWORK_ROOT:-$ROOT_DIR/../MinervaNetwork}"
ACCESS_ENV_PRIMARY="$MINERVA_NETWORK_ROOT/.env.testnet.local"
ACCESS_ENV_FALLBACK="$MINERVA_NETWORK_ROOT/.env.testnet"
BRIDGE_ENV_FILE="$ROOT_DIR/.env.testnet.local"
REMOTE_ROOT="${MINERVA_BRIDGE_TESTNET_REMOTE_ROOT:-minerva-bridge}"
COMPOSE_FILES="-f infra/docker-compose.yml -f infra/docker-compose.testnet.yml"
ACTION="${1:-}"
if [[ "${2:-}" == "--" ]]; then
  MESSAGE_HASH="${3:-}"
else
  MESSAGE_HASH="${2:-}"
fi

fail() {
  echo "[minerva-bridge-relayer-testnet] $*" >&2
  exit 1
}

load_access_env() {
  local primary_auth=""
  if [[ -f "$ACCESS_ENV_FALLBACK" ]]; then
    # shellcheck disable=SC1090
    source "$ACCESS_ENV_FALLBACK"
    case "${MINERVA_TESTNET_SERVER_AUTH:-}" in
      key|password|"") ;;
      *) primary_auth="$MINERVA_TESTNET_SERVER_AUTH" ;;
    esac
  fi
  [[ -f "$ACCESS_ENV_PRIMARY" ]] || fail "missing server access env: $ACCESS_ENV_PRIMARY"
  # shellcheck disable=SC1090
  source "$ACCESS_ENV_PRIMARY"
  : "${MINERVA_TESTNET_SERVER_HOST:?MINERVA_TESTNET_SERVER_HOST is required}"
  : "${MINERVA_TESTNET_SERVER_USER:?MINERVA_TESTNET_SERVER_USER is required}"
  : "${MINERVA_TESTNET_SERVER_SSH_PORT:=22}"
  : "${MINERVA_TESTNET_SERVER_SSH_KEY:=~/.ssh/id_ed25519}"
  MINERVA_TESTNET_SERVER_PASSWORD="${MINERVA_TESTNET_SERVER_PASSWORD:-$primary_auth}"
}

expand_path() {
  local value="$1"
  if [[ "$value" == "~/"* ]]; then
    printf '%s/%s' "$HOME" "${value#~/}"
  else
    printf '%s' "$value"
  fi
}

ssh_options() {
  local port="$1" key_path="$2"
  local key_file
  key_file="$(expand_path "$key_path")"
  SSH_OPTS=(-o StrictHostKeyChecking=accept-new -o ConnectTimeout=20 -p "$port")
  if [[ -n "$key_file" && -f "$key_file" ]]; then
    SSH_OPTS+=(-i "$key_file")
  fi
}

ssh_run() {
  local command="$1"
  ssh_options "$MINERVA_TESTNET_SERVER_SSH_PORT" "$MINERVA_TESTNET_SERVER_SSH_KEY"
  if ssh -o BatchMode=yes "${SSH_OPTS[@]}" "$MINERVA_TESTNET_SERVER_USER@$MINERVA_TESTNET_SERVER_HOST" "$command" 2>/tmp/minerva-bridge-ssh-key.err; then
    return 0
  fi
  if [[ -z "${MINERVA_TESTNET_SERVER_PASSWORD:-}" ]]; then
    cat /tmp/minerva-bridge-ssh-key.err >&2 || true
    return 1
  fi
  command -v sshpass >/dev/null 2>&1 || fail "sshpass is required for password fallback"
  SSHPASS="$MINERVA_TESTNET_SERVER_PASSWORD" sshpass -e ssh -o PubkeyAuthentication=no "${SSH_OPTS[@]}" "$MINERVA_TESTNET_SERVER_USER@$MINERVA_TESTNET_SERVER_HOST" "$command"
}

remote_root_for_ssh() {
  if [[ "$REMOTE_ROOT" == /* ]]; then
    printf '%s' "$REMOTE_ROOT"
  else
    printf '$HOME/%s' "$REMOTE_ROOT"
  fi
}

remote_root_for_rsync() {
  if [[ "$REMOTE_ROOT" == /* ]]; then
    printf '%s' "$REMOTE_ROOT"
  else
    printf '~/%s' "$REMOTE_ROOT"
  fi
}

rsync_to_primary() {
  ssh_options "$MINERVA_TESTNET_SERVER_SSH_PORT" "$MINERVA_TESTNET_SERVER_SSH_KEY"
  local ssh_cmd="ssh -o StrictHostKeyChecking=accept-new -o ConnectTimeout=20 -p $MINERVA_TESTNET_SERVER_SSH_PORT"
  local key_file
  key_file="$(expand_path "$MINERVA_TESTNET_SERVER_SSH_KEY")"
  if [[ -n "$key_file" && -f "$key_file" ]]; then
    ssh_cmd="$ssh_cmd -i $key_file"
  fi
  local excludes=(
    --exclude .git
    --exclude node_modules
    --exclude data
    --exclude .turbo
    --exclude dist
    --exclude .next
    --exclude out
    --exclude cache
    --exclude broadcast
    --exclude coverage
  )
  local remote_dest
  remote_dest="$(remote_root_for_rsync)"
  if rsync -az --delete "${excludes[@]}" -e "$ssh_cmd" "$ROOT_DIR/" "$MINERVA_TESTNET_SERVER_USER@$MINERVA_TESTNET_SERVER_HOST:$remote_dest/" 2>/tmp/minerva-bridge-rsync-key.err; then
    return 0
  fi
  if [[ -z "${MINERVA_TESTNET_SERVER_PASSWORD:-}" ]]; then
    cat /tmp/minerva-bridge-rsync-key.err >&2 || true
    return 1
  fi
  command -v sshpass >/dev/null 2>&1 || fail "sshpass is required for password fallback"
  SSHPASS="$MINERVA_TESTNET_SERVER_PASSWORD" sshpass -e rsync -az --delete "${excludes[@]}" -e "$ssh_cmd -o PubkeyAuthentication=no" "$ROOT_DIR/" "$MINERVA_TESTNET_SERVER_USER@$MINERVA_TESTNET_SERVER_HOST:$remote_dest/"
}

select_pq_service_keys() {
  local launch_root="$MINERVA_NETWORK_ROOT/artifacts/testnet/launch"
  [[ -d "$launch_root" ]] || fail "missing Minerva testnet launch material: $launch_root"
  node - "$launch_root" "$BRIDGE_ENV_FILE" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const launchRoot = process.argv[2];
const envFile = process.argv[3];
const env = fs.existsSync(envFile) ? fs.readFileSync(envFile, "utf8") : "";
const expected = env.match(/^MINERVA_BRIDGE_GUARDIAN_ADDRESS=(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, "").toLowerCase();
const candidates = fs.readdirSync(launchRoot)
  .map((entry) => path.join(launchRoot, entry, "pq-service-keys.json"))
  .filter((file) => fs.existsSync(file))
  .map((file) => ({ file, mtime: fs.statSync(file).mtimeMs }))
  .sort((a, b) => b.mtime - a.mtime);
for (const { file } of candidates) {
  const keys = JSON.parse(fs.readFileSync(file, "utf8"));
  const addresses = [keys.bridgeGuardian?.address, keys.faucetTreasury?.address, keys.minerRewards?.address]
    .filter(Boolean)
    .map((address) => String(address).toLowerCase());
  if (expected && addresses.includes(expected)) {
    console.log(file);
    process.exit(0);
  }
}
if (candidates[0]) console.log(candidates[0].file);
else process.exit(1);
NODE
}

write_remote_private_material() {
  [[ -f "$BRIDGE_ENV_FILE" ]] || fail "missing bridge env: $BRIDGE_ENV_FILE"
  local remote_root
  remote_root="$(remote_root_for_ssh)"
  local remote_dest
  remote_dest="$(remote_root_for_rsync)"
  local key_file
  key_file="$(select_pq_service_keys)"
  ssh_run "mkdir -p \"$remote_root/data/private\""

  ssh_options "$MINERVA_TESTNET_SERVER_SSH_PORT" "$MINERVA_TESTNET_SERVER_SSH_KEY"
  local ssh_cmd="ssh -o StrictHostKeyChecking=accept-new -o ConnectTimeout=20 -p $MINERVA_TESTNET_SERVER_SSH_PORT"
  local key_path
  key_path="$(expand_path "$MINERVA_TESTNET_SERVER_SSH_KEY")"
  if [[ -n "$key_path" && -f "$key_path" ]]; then
    ssh_cmd="$ssh_cmd -i $key_path"
  fi

  if ! rsync -az -e "$ssh_cmd" "$key_file" "$MINERVA_TESTNET_SERVER_USER@$MINERVA_TESTNET_SERVER_HOST:$remote_dest/data/private/pq-service-keys.json" 2>/tmp/minerva-bridge-key-rsync.err; then
    if [[ -z "${MINERVA_TESTNET_SERVER_PASSWORD:-}" ]]; then
      cat /tmp/minerva-bridge-key-rsync.err >&2 || true
      return 1
    fi
    SSHPASS="$MINERVA_TESTNET_SERVER_PASSWORD" sshpass -e rsync -az -e "$ssh_cmd -o PubkeyAuthentication=no" "$key_file" "$MINERVA_TESTNET_SERVER_USER@$MINERVA_TESTNET_SERVER_HOST:$remote_dest/data/private/pq-service-keys.json"
  fi

  ssh_run "cat > \"$remote_root/.env.testnet.local\" && chmod 600 \"$remote_root/.env.testnet.local\"" < <(
    sed -E '/^(RELAYER_MODE|RELAYER_WATCHERS_ENABLED|RELAYER_STATE_BACKEND|RELAYER_STATE_FILE|MINERVA_PQ_SERVICE_KEYS_FILE|SEPOLIA_CONFIRMATIONS|MINERVA_CONFIRMATIONS)=/d' "$BRIDGE_ENV_FILE"
    printf '%s\n' \
      "RELAYER_MODE=execute" \
      "RELAYER_WATCHERS_ENABLED=1" \
      "RELAYER_STATE_BACKEND=postgres" \
      "RELAYER_STATE_FILE=/repo/data/testnet/bridge-relayer/state.json" \
      "MINERVA_PQ_SERVICE_KEYS_FILE=/repo/data/private/pq-service-keys.json" \
      "SEPOLIA_CONFIRMATIONS=32" \
      "MINERVA_CONFIRMATIONS=50"
  )
}

deploy() {
  local remote_root
  remote_root="$(remote_root_for_ssh)"
  echo "[minerva-bridge-relayer-testnet] syncing bridge repo to $MINERVA_TESTNET_SERVER_HOST"
  rsync_to_primary
  write_remote_private_material
  echo "[minerva-bridge-relayer-testnet] starting relayer in execute mode"
  ssh_run "cd \"$remote_root\" && corepack enable >/dev/null 2>&1 || true; cd \"$remote_root\" && CI=true pnpm install --frozen-lockfile && docker compose $COMPOSE_FILES up -d postgres redis && docker compose $COMPOSE_FILES up -d --force-recreate bridge-relayer"
  status
}

status() {
  local remote_root
  remote_root="$(remote_root_for_ssh)"
  ssh_run "cd \"$remote_root\" && docker compose $COMPOSE_FILES ps bridge-relayer postgres redis && for i in \$(seq 1 30); do if curl -fsS http://127.0.0.1:18700/health; then printf '\n'; curl -fsS http://127.0.0.1:18700/metrics; exit 0; fi; sleep 2; done; exit 1"
}

logs() {
  local remote_root
  remote_root="$(remote_root_for_ssh)"
  ssh_run "cd \"$remote_root\" && docker compose $COMPOSE_FILES logs --tail='${RELAYER_LOG_TAIL:-200}' bridge-relayer"
}

message() {
  [[ -n "$MESSAGE_HASH" ]] || fail "usage: pnpm relayer:testnet:message -- <message-hash>"
  ssh_run "curl -fsS http://127.0.0.1:18700/bridge/messages/$MESSAGE_HASH"
}

restart() {
  local remote_root
  remote_root="$(remote_root_for_ssh)"
  ssh_run "cd \"$remote_root\" && docker compose $COMPOSE_FILES restart bridge-relayer"
  status
}

main() {
  [[ -n "$ACTION" ]] || fail "usage: pnpm relayer:testnet:{deploy|status|logs|restart}"
  load_access_env
  case "$ACTION" in
    deploy) deploy ;;
    status) status ;;
    logs) logs ;;
    message) message ;;
    restart) restart ;;
    *) fail "unsupported action: $ACTION" ;;
  esac
}

main "$@"
