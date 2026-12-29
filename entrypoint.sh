#!/bin/sh
set -e

PUID="${PUID:-1000}"
PGID="${PGID:-1000}"
VAULT_PATH="${VAULT_PATH:-/vault}"
# Default here, not only in compose.yml: without it ob falls back to the
# container hostname, so every recreate shows up as a new device in Sync history.
DEVICE_NAME="${DEVICE_NAME:-obsidian-docker}"

# CLI state (auth/device/sync db) goes to $XDG_CONFIG_HOME/obsidian-headless.
# HOME cannot be used for this: su-exec resets HOME to the target UID's passwd
# entry (/home/node for UID 1000), which is empty on the read-only rootfs.
# XDG_CONFIG_HOME survives the privilege drop, and /data is a volume so the
# registered sync device identity persists across container recreates.
export XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-/data/config}"

# Writable home for anything else that insists on $HOME (tmpfs, always clean).
# RUNTIME_HOME is for the tests: an unprivileged user cannot write to /run.
export HOME="${RUNTIME_HOME:-/run/obsidian-home}"

_setup_home() {
  mkdir -p "${HOME}" "${XDG_CONFIG_HOME}/obsidian-headless"
  chown -R "${PUID}:${PGID}" "${HOME}" "${XDG_CONFIG_HOME}"
}

# ---------------------------------------------------------------------------
# _FILE secrets support: file_env VAR resolves VAR from VAR_FILE (Docker/Podman
# secrets convention). Setting both VAR and VAR_FILE is an error.
# ---------------------------------------------------------------------------
file_env() {
  _var="$1"
  _fvar="${_var}_FILE"
  eval "_val=\${${_var}:-}"
  eval "_fval=\${${_fvar}:-}"
  if [ -n "$_val" ] && [ -n "$_fval" ]; then
    echo "[obsidian-headless] ERROR: both ${_var} and ${_fvar} are set — use one." >&2
    exit 1
  fi
  if [ -n "$_fval" ]; then
    if [ ! -r "$_fval" ]; then
      echo "[obsidian-headless] ERROR: ${_fvar} points to an unreadable file: ${_fval}" >&2
      exit 1
    fi
    eval "${_var}=\$(cat \"\$_fval\")"
    export "${_var?}"
  fi
}

file_env OBSIDIAN_AUTH_TOKEN
file_env VAULT_PASSWORD

# ---------------------------------------------------------------------------
# Subcommand dispatch — lets helpers and raw ob commands be called directly:
#   docker run --rm -it <image> get-token
#   docker run --rm -it <image> ob sync-list-remote
# ---------------------------------------------------------------------------
case "$1" in
  get-token)
    _setup_home
    exec su-exec "${PUID}:${PGID}" /usr/local/bin/get-token
    ;;
  ob)
    shift
    _setup_home
    exec su-exec "${PUID}:${PGID}" ob "$@"
    ;;
  "")
    ;;   # fall through to sync logic below
  *)
    exec su-exec "${PUID}:${PGID}" "$@"
    ;;
esac

# ---------------------------------------------------------------------------
# Validate required env vars
# ---------------------------------------------------------------------------
if [ -z "$OBSIDIAN_AUTH_TOKEN" ]; then
  echo "[obsidian-headless] ERROR: OBSIDIAN_AUTH_TOKEN is not set." >&2
  echo "[obsidian-headless] Run: docker run --rm -it <image> get-token" >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# Prepare directories (runs as root so chown always works, even on rootless)
# ---------------------------------------------------------------------------
mkdir -p "$VAULT_PATH"
chown "${PUID}:${PGID}" "$VAULT_PATH"
_setup_home

if [ -r /etc/obsidian-headless-version ]; then
  echo "[obsidian-headless] obsidian-headless v$(cat /etc/obsidian-headless-version)"
fi
echo "[obsidian-headless] Running as UID=${PUID} GID=${PGID}"

# ---------------------------------------------------------------------------
# Vault setup + optional sync config, applied per vault path
# ---------------------------------------------------------------------------
_vault_configured() {
  # _vault_configured <remote-vault-name-or-id> <local-path>
  # True when <local-path> already has a sync config for that vault (with its
  # E2E key). ob sync-status exits non-zero when there is no config or the key
  # is missing; the name/id comparison catches a changed VAULT_NAME.
  _status=$(su-exec "${PUID}:${PGID}" ob sync-status --path "$2" --json 2>/dev/null) || return 1
  printf '%s' "$_status" | VAULT_WANT="$1" node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const c = JSON.parse(s), w = process.env.VAULT_WANT;
      process.exit(c.vaultName === w || c.vaultId === w ? 0 : 1);
    });' 2>/dev/null
}

_setup_vault() {
  # _setup_vault <remote-vault-name> <password> <local-path>
  _name="$1"; _pass="$2"; _path="$3"

  mkdir -p "$_path"
  chown "${PUID}:${PGID}" "$_path"

  # ob sync-setup rewrites the vault's sync config from scratch (dropping
  # configs/file types/excluded folders), so re-running it on every start
  # makes the following sync-config calls re-queue every newly-allowed server
  # file as a pending download — clobbering local edits. Only run it once.
  if _vault_configured "$_name" "$_path"; then
    echo "[obsidian-headless] Vault '$_name' already configured at $_path — skipping setup"
    return 0
  fi

  echo "[obsidian-headless] Configuring sync for vault: '$_name' → $_path"
  set -- ob sync-setup --vault "$_name" --path "$_path"
  if [ -n "$_pass" ]; then
    set -- "$@" --password "$_pass"
  fi
  if [ -n "$CONFIG_DIR" ]; then
    set -- "$@" --config-dir "$CONFIG_DIR"
  fi
  if ! su-exec "${PUID}:${PGID}" "$@"; then
    echo "[obsidian-headless] ERROR: ob sync-setup failed for vault '$_name'." >&2
    echo "[obsidian-headless] Check OBSIDIAN_AUTH_TOKEN and the vault name are correct." >&2
    if [ -z "$_pass" ]; then
      echo "[obsidian-headless] If this vault uses end-to-end encryption, set its password." >&2
    fi
    exit 1
  fi
}

_config_dir_changed() {
  # _config_dir_changed <local-path> <config-dir>
  # True when the vault at <local-path> is saved with a different config
  # directory. False when ob cannot tell: ob sync-config reports what is wrong.
  _status=$(su-exec "${PUID}:${PGID}" ob sync-status --path "$1" --json 2>/dev/null) || return 1
  printf '%s' "$_status" | DIR_WANT="$2" node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const dir = JSON.parse(s).configDir;
      process.exit(dir && dir !== process.env.DIR_WANT ? 0 : 1);
    });' 2>/dev/null
}

_apply_config() {
  # _apply_config <vault-name or empty> <local-path>
  _name="$1"; _path="$2"

  # The environment is the source of truth, so every setting is always sent: an
  # empty one with the value ob takes as its default. ob rejects "" for the
  # conflict strategy and mode; for the filters it means no filter.
  #
  # ob queues only the server files a changed filter newly allows, so repeating
  # the same values queues nothing.
  #
  # ob saves its config.json only if every value is valid. A filter accepted
  # before a later value is rejected may already have queued files in state.db,
  # but ob sync skips queued files that the saved filters do not allow.
  _config_dir="${CONFIG_DIR:-.obsidian}"
  _rc=0

  # ob does not queue the server files a new config directory allows, and a
  # two-way sync then takes the ones missing locally for deletions and deletes
  # them from the server. Move with config syncing off: turning it back on
  # below queues them.
  if [ -n "$SYNC_CONFIGS" ] && _config_dir_changed "$_path" "$_config_dir"; then
    su-exec "${PUID}:${PGID}" ob sync-config --path "$_path" \
      --configs "" --config-dir "$_config_dir" >/dev/null || _rc=$?
  fi

  [ "$_rc" -ne 0 ] || su-exec "${PUID}:${PGID}" ob sync-config --path "$_path" \
    --device-name "$DEVICE_NAME" \
    --conflict-strategy "${CONFLICT_STRATEGY:-merge}" \
    --excluded-folders "$EXCLUDED_FOLDERS" \
    --file-types "$FILE_TYPES" \
    --mode "${SYNC_MODE:-bidirectional}" \
    --configs "$SYNC_CONFIGS" \
    --config-dir "$_config_dir" || _rc=$?
  if [ "$_rc" -eq 0 ]; then
    return 0
  fi

  # ob exits 3 when the path has no sync configuration.
  if [ -z "$_name" ] && [ "$_rc" -eq 3 ]; then
    echo "[obsidian-headless] ERROR: no vault has been configured at $_path, and VAULT_NAME is not set." >&2
    echo "[obsidian-headless] Set VAULT_NAME to the name of your remote vault, then start the container again." >&2
    exit 1
  fi
  if [ -n "$_name" ]; then
    _which="vault '$_name'"
  else
    _which="the vault at $_path"
  fi
  echo "[obsidian-headless] ERROR: could not apply the settings for $_which — not syncing." >&2
  echo "[obsidian-headless] Fix what ob reports above, usually an invalid value for a setting, then start the container again." >&2
  exit 1
}

# ---------------------------------------------------------------------------
# Enumerate configured vaults.
#
# Multi-vault: VAULT_NAME_1, VAULT_NAME_2, ... (with optional VAULT_PASSWORD_n
# or VAULT_PASSWORD_n_FILE), each syncing to $VAULT_PATH/<vault name>.
# Single-vault: VAULT_NAME (+ VAULT_PASSWORD), syncing to $VAULT_PATH itself.
# ---------------------------------------------------------------------------
VAULT_PATHS=""

if [ -n "${VAULT_NAME_1:-}" ]; then
  if [ -n "${VAULT_NAME:-}" ]; then
    echo "[obsidian-headless] WARNING: VAULT_NAME is ignored because numbered VAULT_NAME_1... vars are set." >&2
  fi
  _n=1
  while :; do
    eval "_vname=\${VAULT_NAME_${_n}:-}"
    if [ -z "$_vname" ]; then
      break
    fi
    file_env "VAULT_PASSWORD_${_n}"
    eval "_vpass=\${VAULT_PASSWORD_${_n}:-}"
    _vpath="${VAULT_PATH}/${_vname}"
    _setup_vault "$_vname" "$_vpass" "$_vpath"
    _apply_config "$_vname" "$_vpath"
    VAULT_PATHS="${VAULT_PATHS}${_vpath}
"
    _n=$((_n + 1))
  done
else
  if [ -n "$VAULT_NAME" ]; then
    _setup_vault "$VAULT_NAME" "$VAULT_PASSWORD" "$VAULT_PATH"
  fi
  _apply_config "$VAULT_NAME" "$VAULT_PATH"
  VAULT_PATHS="${VAULT_PATH}
"
fi

# ---------------------------------------------------------------------------
# One-shot mode: run a single sync per vault, then exit.
# ---------------------------------------------------------------------------
if [ "$SYNC_ONESHOT" = "true" ]; then
  _rc=0
  while IFS= read -r _vpath; do
    [ -z "$_vpath" ] && continue
    echo "[obsidian-headless] One-shot sync: $_vpath"
    su-exec "${PUID}:${PGID}" ob sync --path "$_vpath" || _rc=1
  done <<EOF
$VAULT_PATHS
EOF
  if [ "$_rc" -eq 0 ]; then
    echo "[obsidian-headless] One-shot sync complete."
  else
    echo "[obsidian-headless] One-shot sync finished with errors." >&2
  fi
  exit "$_rc"
fi

# ---------------------------------------------------------------------------
# Continuous sync.
# Single vault: exec directly (no wrapper shell, clean signal handling).
# Multiple vaults: one child per vault; if any dies, stop the rest and exit
# non-zero so the restart policy restarts the container.
# ---------------------------------------------------------------------------
_count=$(printf '%s' "$VAULT_PATHS" | grep -c .)

if [ "$_count" -le 1 ]; then
  _vpath=$(printf '%s' "$VAULT_PATHS" | head -n1)
  echo "[obsidian-headless] Starting continuous sync..."
  exec su-exec "${PUID}:${PGID}" ob sync --continuous --path "${_vpath:-$VAULT_PATH}"
fi

echo "[obsidian-headless] Starting continuous sync for ${_count} vaults..."
PIDS=""
while IFS= read -r _vpath; do
  [ -z "$_vpath" ] && continue
  su-exec "${PUID}:${PGID}" ob sync --continuous --path "$_vpath" &
  PIDS="$PIDS $!"
done <<EOF
$VAULT_PATHS
EOF

_shutdown() {
  echo "[obsidian-headless] Stopping sync processes..."
  kill $PIDS 2>/dev/null || true
  wait
  exit 0
}
trap _shutdown TERM INT

while :; do
  for _pid in $PIDS; do
    if ! kill -0 "$_pid" 2>/dev/null; then
      echo "[obsidian-headless] ERROR: a sync process exited — stopping container for restart." >&2
      kill $PIDS 2>/dev/null || true
      wait
      exit 1
    fi
  done
  sleep 5
done
