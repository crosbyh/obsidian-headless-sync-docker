#!/bin/sh
set -e

# shellcheck source=vaults.sh
. "$(dirname "$0")/vaults.sh"
# shellcheck source=supervisor.sh
. "$(dirname "$0")/supervisor.sh"

# Default here, not only in compose.yml: without it ob falls back to the
# container hostname, so every recreate shows up as a new device in Sync history.
DEVICE_NAME="${DEVICE_NAME:-obsidian-docker}"

_setup_home() {
  mkdir -p "${HOME}" "${XDG_CONFIG_HOME}/obsidian-headless"
  chown -R "${PUID}:${PGID}" "${HOME}" "${XDG_CONFIG_HOME}"
}

# Before the secrets are loaded: get-token uses none of them, and a token file
# that is missing or unreadable must not stop the user from replacing the token.
if [ "$1" = get-token ]; then
  _setup_home
  exec su-exec "${PUID}:${PGID}" "$(dirname "$0")/get-token"
fi

load_secret OBSIDIAN_AUTH_TOKEN
load_secret VAULT_PASSWORD

# ---------------------------------------------------------------------------
# Subcommand dispatch — lets raw ob commands be called directly:
#   docker run --rm -it <image> ob sync-list-remote
# ---------------------------------------------------------------------------
case "$1" in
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

# From here a stop signal ends startup. As PID 1 the shell would ignore it.
# Stopping is how a continuous sync normally ends. A one-shot run that is stopped
# has not synced every vault, so it exits with 128 + the signal number.
if [ "$SYNC_ONESHOT" = "true" ]; then
  supervisor_init 143 130
else
  supervisor_init 0 0
fi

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
_saved_config() {
  # _saved_config <local-path> <condition> <value>
  # Tests what ob has saved for <local-path>: <condition> is JavaScript, given
  # the saved settings as `saved` and <value> as `value`. False when ob has no
  # sync config for the path, or its E2E key is missing.
  _status=$(su-exec "${PUID}:${PGID}" ob sync-status --path "$1" --json 2>/dev/null) || return 1
  printf '%s' "$_status" | VALUE="$3" node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const saved = JSON.parse(s), value = process.env.VALUE;
      process.exit('"$2"' ? 0 : 1);
    });' 2>/dev/null
}

_vault_configured() {
  # _vault_configured <remote-vault-name-or-id> <local-path>
  # Comparing the name/id catches a changed VAULT_NAME.
  _saved_config "$2" 'saved.vaultName === value || saved.vaultId === value' "$1"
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
  if ! run_child su-exec "${PUID}:${PGID}" "$@"; then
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
  # False when ob cannot tell: ob sync-config reports what is wrong.
  _saved_config "$1" 'saved.configDir && saved.configDir !== value' "$2"
}

_rehearse() {
  # _rehearse <ob argument>...
  # Runs ob on a copy of its state, to learn whether it would succeed without
  # changing anything. The copy goes on the state volume, not the /run tmpfs,
  # because the sync database and logs can be large.
  _copy="${XDG_CONFIG_HOME}/rehearsal"
  rm -rf "$_copy" # left behind if an earlier start was killed
  _rehearse_rc=0
  if su-exec "${PUID}:${PGID}" mkdir -m 700 "$_copy" &&
    run_child su-exec "${PUID}:${PGID}" cp -R "${XDG_CONFIG_HOME}/obsidian-headless" "$_copy/"; then
    run_child su-exec "${PUID}:${PGID}" env XDG_CONFIG_HOME="$_copy" ob "$@" >/dev/null || _rehearse_rc=$?
  else
    echo "[obsidian-headless] ERROR: could not copy the sync state to ${_copy} to check the settings." >&2
    _rehearse_rc=1
  fi
  rm -rf "$_copy"
  return "$_rehearse_rc"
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
  # Each ob call saves its settings only if all of them are valid. A filter
  # accepted before a later value is rejected may already have queued files in
  # state.db, but ob sync drops queued files that the saved filters do not allow.
  _config_dir="${CONFIG_DIR:-.obsidian}"
  set -- sync-config --path "$_path" \
    --device-name "$DEVICE_NAME" \
    --conflict-strategy "${CONFLICT_STRATEGY:-merge}" \
    --excluded-folders "$EXCLUDED_FOLDERS" \
    --file-types "$FILE_TYPES" \
    --mode "${SYNC_MODE:-bidirectional}" \
    --configs "$SYNC_CONFIGS" \
    --config-dir "$_config_dir"
  _rc=0

  # ob does not queue the server files a new config directory allows, and a
  # two-way sync then takes the ones missing locally for deletions and deletes
  # them from the server. Move with config syncing off: turning it back on
  # below queues them.
  #
  # That is two calls, and the first saves the move whatever the second does. If
  # the second were rejected, going back to the old settings would be another
  # move, and queue files. So first check that every setting is valid.
  if [ -n "$SYNC_CONFIGS" ] && _config_dir_changed "$_path" "$_config_dir"; then
    _rehearse "$@" || _rc=$?
    [ "$_rc" -ne 0 ] || run_child su-exec "${PUID}:${PGID}" ob sync-config --path "$_path" \
      --configs "" --config-dir "$_config_dir" >/dev/null || _rc=$?
  fi

  [ "$_rc" -ne 0 ] || run_child su-exec "${PUID}:${PGID}" ob "$@" || _rc=$?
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
# Set up every configured vault.
# ---------------------------------------------------------------------------
VAULT_COUNT=0

_prepare_vault() {
  # _prepare_vault <vault-name or empty> <local-path> <password-variable>
  # VAULT_PASSWORD was loaded above; loading it twice would find both forms set.
  [ "$3" = VAULT_PASSWORD ] || load_secret "$3"
  if [ -n "$1" ]; then
    eval "_vpass=\${$3:-}"
    # shellcheck disable=SC2154 # assigned by the eval
    _setup_vault "$1" "$_vpass" "$2"
  fi
  _apply_config "$1" "$2"
  VAULT_COUNT=$((VAULT_COUNT + 1))
}

if vaults_are_numbered && [ -n "${VAULT_NAME:-}" ]; then
  echo "[obsidian-headless] WARNING: VAULT_NAME is ignored because numbered VAULT_NAME_1... vars are set." >&2
fi
each_vault _prepare_vault

# ---------------------------------------------------------------------------
# One-shot mode: run a single sync per vault, then exit.
# ---------------------------------------------------------------------------
_sync_once() {
  # _sync_once <vault-name or empty> <local-path>
  echo "[obsidian-headless] One-shot sync: $2"
  run_child su-exec "${PUID}:${PGID}" ob sync --path "$2" || _sync_rc=1
}

if [ "$SYNC_ONESHOT" = "true" ]; then
  _sync_rc=0
  each_vault _sync_once
  if [ "$_sync_rc" -eq 0 ]; then
    echo "[obsidian-headless] One-shot sync complete."
  else
    echo "[obsidian-headless] One-shot sync finished with errors." >&2
  fi
  exit "$_sync_rc"
fi

# ---------------------------------------------------------------------------
# Continuous sync.
# Single vault: exec directly (no wrapper shell, clean signal handling).
# Multiple vaults: one child per vault; if any exits, stop the rest and exit
# non-zero so the restart policy restarts the container.
# ---------------------------------------------------------------------------
_become_sync() {
  # _become_sync <vault-name or empty> <local-path>
  supervisor_end
  exec su-exec "${PUID}:${PGID}" ob sync --continuous --path "$2"
}

_start_sync() {
  # _start_sync <vault-name or empty> <local-path>
  keep_running su-exec "${PUID}:${PGID}" ob sync --continuous --path "$2"
}

if [ "$VAULT_COUNT" -eq 1 ]; then
  echo "[obsidian-headless] Starting continuous sync..."
  each_vault _become_sync
fi

echo "[obsidian-headless] Starting continuous sync for ${VAULT_COUNT} vaults..."
each_vault _start_sync
supervise
