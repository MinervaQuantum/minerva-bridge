#!/usr/bin/env bash
# Interactive: stores a remote chain's guardian private keys outside the repo.
#
#   BRIDGE_REMOTE_CHAIN=robinhood bash scripts/ethereum/import-guardian-keys.sh
#
# Prompts for each key without echo, derives its address with cast, writes
# ~/.minerva/bridge-<net>-keys.env (mode 600) with BRIDGE_<KEY>_GUARDIAN_PRIVATE_KEYS and
# BRIDGE_<KEY>_GUARDIAN_ADDRESSES, rewrites the GUARDIAN_ADDRESSES line of the env file from the
# derived addresses, and writes a password-protected copy (gpg, AES256) next to it for off-machine
# backup. Keys are never printed. The plaintext file is what load-secrets.sh reads for unattended
# runs; the .gpg copy is the one to put on a USB stick or in a password manager.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CHAIN_KEY="${BRIDGE_REMOTE_CHAIN:-robinhood}"
case "$CHAIN_KEY" in
  robinhood) ENV_FILE="${MINERVA_BRIDGE_ENV_FILE:-$ROOT_DIR/.env.mainnet.local}"; OUT="$HOME/.minerva/bridge-mainnet-keys.env" ;;
  robinhood-testnet|sepolia) ENV_FILE="${MINERVA_BRIDGE_ENV_FILE:-$ROOT_DIR/.env.testnet.local}"; OUT="$HOME/.minerva/bridge-testnet-keys.env" ;;
  *) echo "unknown BRIDGE_REMOTE_CHAIN=$CHAIN_KEY" >&2; exit 1 ;;
esac
PREFIX="BRIDGE_$(printf '%s' "$CHAIN_KEY" | tr '[:lower:]-' '[:upper:]_')"
COUNT="${GUARDIAN_COUNT:-3}"

command -v cast >/dev/null || { echo "cast is required (foundry)" >&2; exit 1; }
[[ -t 0 ]] || { echo "run this in an interactive terminal" >&2; exit 1; }
umask 077
mkdir -p "$HOME/.minerva"

keys=(); addrs=()
for ((i = 1; i <= COUNT; i++)); do
  while :; do
    read -r -s -p "guardian $i private key (hidden, 0x + 64 hex): " k; echo
    k="${k// /}"; [[ "$k" == 0x* ]] || k="0x$k"
    if [[ ! "$k" =~ ^0x[0-9a-fA-F]{64}$ ]]; then echo "  not a 32-byte hex key, try again"; continue; fi
    a="$(cast wallet address --private-key "$k")"
    for prev in "${addrs[@]:-}"; do [[ "$prev" == "$a" ]] && { echo "  same key as an earlier guardian, try again"; continue 2; }; done
    echo "  address $a"
    read -r -p "  correct? [y/N] " ok; [[ "${ok,,}" == y ]] && break
  done
  keys+=("$k"); addrs+=("$a")
done

PK_LIST="$(IFS=,; echo "${keys[*]}")"
ADDR_LIST="$(IFS=,; echo "${addrs[*]}")"

tmp="$(mktemp "$HOME/.minerva/.keys.XXXXXX")"
if [[ -f "$OUT" ]]; then grep -v "^${PREFIX}_GUARDIAN_\(PRIVATE_KEYS\|ADDRESSES\)=" "$OUT" > "$tmp" || true; fi
{
  echo "${PREFIX}_GUARDIAN_ADDRESSES=$ADDR_LIST"
  echo "${PREFIX}_GUARDIAN_PRIVATE_KEYS=$PK_LIST"
} >> "$tmp"
mv "$tmp" "$OUT"; chmod 600 "$OUT"
echo "wrote $OUT (mode 600)"

if [[ -f "$ENV_FILE" ]]; then
  if grep -q "^${PREFIX}_GUARDIAN_ADDRESSES=" "$ENV_FILE"; then
    sed -i "s|^${PREFIX}_GUARDIAN_ADDRESSES=.*|${PREFIX}_GUARDIAN_ADDRESSES=$ADDR_LIST|" "$ENV_FILE"
  else
    echo "${PREFIX}_GUARDIAN_ADDRESSES=$ADDR_LIST" >> "$ENV_FILE"
  fi
  echo "updated ${PREFIX}_GUARDIAN_ADDRESSES in $ENV_FILE"
fi

if command -v gpg >/dev/null; then
  echo "now a password for the encrypted backup copy (needed only to restore it elsewhere):"
  gpg --quiet --yes --symmetric --cipher-algo AES256 --output "$OUT.gpg" "$OUT"
  chmod 600 "$OUT.gpg"
  echo "wrote $OUT.gpg; copy this file off the machine. Restore with: gpg -d $OUT.gpg > $OUT"
fi

echo "guardians: $ADDR_LIST"
