# Sourced by the deploy and seed scripts after the env file.
#
# Keys never live in the repo tree. load_bridge_secrets reads
# MINERVA_BRIDGE_SECRETS_FILE (default ~/.minerva/bridge-deployer.env), a KEY=value file, and
# exports every variable the env file left unset: ETHEREUM_DEPLOYER_PRIVATE_KEY,
# ETHEREUM_DEPLOYER_ADDRESS, BRIDGE_<KEY>_RELAYER_PRIVATE_KEY, guardian keys, and so on.
# Values already set in the environment or the env file win, so a CI secret store can
# still inject them directly.
load_bridge_secrets() {
  local file="${MINERVA_BRIDGE_SECRETS_FILE:-$HOME/.minerva/bridge-deployer.env}"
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
