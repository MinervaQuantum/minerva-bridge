# Sourced by the deploy and seed scripts after the env file.
#
# Keys never live in the repo tree. load_bridge_secrets reads the KEY=value files named in
# MINERVA_BRIDGE_SECRETS_FILES (colon separated; default ~/.minerva/bridge-deployer.env and
# ~/.minerva/bridge-testnet-keys.env and ~/.minerva/bridge-mainnet-keys.env; the older single-file MINERVA_BRIDGE_SECRETS_FILE still
# works) and exports every variable the env file left unset: ETHEREUM_DEPLOYER_PRIVATE_KEY,
# ETHEREUM_DEPLOYER_ADDRESS, BRIDGE_<KEY>_RELAYER_PRIVATE_KEY, guardian keys, PQ seeds, and so
# on. Values already set in the environment or the env file win, so a CI secret store can still
# inject them directly.
load_bridge_secrets() {
  local default="$HOME/.minerva/bridge-deployer.env:$HOME/.minerva/bridge-testnet-keys.env:$HOME/.minerva/bridge-mainnet-keys.env"
  local files="${MINERVA_BRIDGE_SECRETS_FILES:-${MINERVA_BRIDGE_SECRETS_FILE:-$default}}"
  local file
  while IFS= read -r -d ':' file || [[ -n "$file" ]]; do
    [[ -n "$file" ]] && _load_bridge_secret_file "${file/#\~/$HOME}"
  done <<< "$files:"
}

_load_bridge_secret_file() {
  local file="$1"
  [[ -f "$file" ]] || return 0
  local line name value
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ -z "${line// /}" || "$line" == \#* ]] && continue
    name="${line%%=*}"
    value="${line#*=}"
    [[ "$name" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    if [[ -z "${!name:-}" ]]; then
      export "$name=$value"
    fi
  done < "$file"
}
