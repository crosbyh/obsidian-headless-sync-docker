# shellcheck shell=sh
# The container's environment, as startup and the healthcheck both read it.
# Sourced by entrypoint.sh and healthcheck.sh from the directory they are in.
#
# Sourcing it sets PUID, PGID and VAULT_PATH to their defaults if unset, and
# exports where ob keeps its state (XDG_CONFIG_HOME) and a writable HOME.
# It then provides:
#   load_secret <variable>   resolve a secret given directly or as a file; only
#                            startup uses it
#   vaults_are_numbered      whether VAULT_NAME_1... replace VAULT_NAME
#   each_vault <command>     run a command for every configured vault

PUID="${PUID:-1000}"
PGID="${PGID:-1000}"
VAULT_PATH="${VAULT_PATH:-/vault}"

# CLI state (auth/device/sync db) goes to $XDG_CONFIG_HOME/obsidian-headless.
# HOME cannot be used for this: su-exec resets HOME to the target UID's passwd
# entry (/home/node for UID 1000), which is empty on the read-only rootfs.
# XDG_CONFIG_HOME survives the privilege drop, and /data is a volume so the
# registered sync device identity persists across container recreates.
export XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-/data/config}"

# Writable home for anything else that insists on $HOME (tmpfs, always clean).
# RUNTIME_HOME is for the tests: an unprivileged user cannot write to /run.
export HOME="${RUNTIME_HOME:-/run/obsidian-home}"

# load_secret VAR: set and export VAR from the file named by VAR_FILE, if that
# is given (Docker/Podman secrets convention). When both are set or the file is
# unreadable, explains on stderr, leaves VAR alone and returns 1.
load_secret() {
  eval "_secret=\${$1:-}"
  eval "_secret_file=\${$1_FILE:-}"
  [ -n "$_secret_file" ] || return 0
  if [ -n "$_secret" ]; then
    echo "[obsidian-headless] ERROR: both $1 and $1_FILE are set — use one." >&2
    return 1
  fi
  if [ ! -r "$_secret_file" ]; then
    echo "[obsidian-headless] ERROR: $1_FILE points to an unreadable file: ${_secret_file}" >&2
    return 1
  fi
  _secret=$(cat "$_secret_file") || return 1
  export "$1=$_secret"
}

vaults_are_numbered() {
  [ -n "${VAULT_NAME_1:-}" ]
}

# each_vault COMMAND: run COMMAND <name> <local path> <password variable> for
# each vault in turn, in this shell, so COMMAND may set variables or exit. Its
# status is not checked, except by the caller's `set -e`.
#
# Numbered vaults (VAULT_NAME_1, VAULT_NAME_2, ... up to the first gap) each
# sync to $VAULT_PATH/<name>. Otherwise there is one vault, at $VAULT_PATH
# itself, whose name is empty when VAULT_NAME is not set.
each_vault() {
  if ! vaults_are_numbered; then
    "$1" "${VAULT_NAME:-}" "$VAULT_PATH" VAULT_PASSWORD
    return
  fi
  _vault_n=1
  while eval "_vault_name=\${VAULT_NAME_${_vault_n}:-}" && [ -n "$_vault_name" ]; do
    "$1" "$_vault_name" "${VAULT_PATH}/${_vault_name}" "VAULT_PASSWORD_${_vault_n}"
    _vault_n=$((_vault_n + 1))
  done
}
