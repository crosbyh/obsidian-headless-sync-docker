#!/bin/sh
set -e

# shellcheck source=vaults.sh
. "$(dirname "$0")/vaults.sh"
# shellcheck source=supervisor.sh
. "$(dirname "$0")/supervisor.sh"

# Without a default, ob falls back to the container hostname, so every recreate
# shows up as a new device in Sync history.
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
_describe_vault() {
  # _describe_vault <vault-name or empty> <local-path>
  if [ -n "$1" ]; then
    echo "vault '$1'"
  else
    echo "the vault at $2"
  fi
}

_check_saved_configs() {
  # Prints what is wrong with each vault config ob has saved but cannot use, and
  # fails if there are any. Runs as ob's user, because root may read more. Never
  # prints the parser's own message, which can quote the file's encryption key.
  su-exec "${PUID}:${PGID}" node -e '
    const fs = require("fs");
    const problem = (path, what) => { console.log(path + ": " + what); process.exitCode = 1; };
    const read = (path, how) => {
      try {
        return how(path, "utf8");
      } catch ({ code }) {
        // ENOTDIR: a stray file where a vault directory would be.
        if (code !== "ENOENT" && code !== "ENOTDIR") problem(path, "cannot be read (" + code + ")");
      }
    };
    const dir = process.env.XDG_CONFIG_HOME + "/obsidian-headless/sync";
    for (const id of read(dir, fs.readdirSync) ?? []) {
      const file = dir + "/" + id + "/config.json";
      const text = read(file, fs.readFileSync);
      if (text === undefined) continue;
      let config;
      try { config = JSON.parse(text); } catch {}
      if (!config) problem(file, "is empty, cut off or damaged");
    }
  '
}

_read_saved_state() {
  # _read_saved_state <vault-name, vault-id or empty> <local-path>
  # Asks ob once what it has saved for <local-path>, and sets:
  #   _configured         1 if that is a working config for the given vault (any
  #                       vault, if none is given), or empty if setup must run
  #   _config_dir_moves   1 if it has another config directory than CONFIG_DIR.
  #                       Not updated by setup, where a needless move is harmless
  # Exits if it cannot tell: setup would rewrite a config that may be fine. Also
  # exits if setup must run but no vault is given.
  _configured=""
  _config_dir_moves=""

  # Beside HOME, not in it: a user process could replace files in HOME.
  _status_err="${HOME}.sync-status"
  # Created first, because the shell may report a failed redirection as 2, which
  # would be taken for ob's own exit code. Here it ends startup.
  true > "$_status_err"
  _status_rc=0
  _config_problems=""
  _status=$(su-exec "${PUID}:${PGID}" ob sync-status --path "$2" --json 2>"$_status_err") || _status_rc=$?

  # What ob's exit codes mean. Real ob is checked against this in tests/contract.
  case "$_status_rc" in
    0)
      # Comparing the name/id catches a changed VAULT_NAME.
      if _answers=$(printf '%s' "$_status" | VAULT="$1" DIR="${CONFIG_DIR:-.obsidian}" node -e '
        const { VAULT, DIR } = process.env;
        const { vaultName, vaultId, configDir } = JSON.parse(require("fs").readFileSync(0, "utf8"));
        if (!vaultName && !vaultId) process.exit(1);
        if (!VAULT || vaultName === VAULT || vaultId === VAULT) console.log("configured");
        if (configDir && configDir !== DIR) console.log("moves");
      ' 2>/dev/null); then
        case "$_answers" in *configured*) _configured=1 ;; esac
        case "$_answers" in *moves*) _config_dir_moves=1 ;; esac
        return 0
      fi
      ;;
    2) # the end-to-end encryption key is missing
      [ -z "$1" ] || return 0
      cat "$_status_err" >&2
      echo "[obsidian-headless] ERROR: the encryption key for the vault at $2 is missing, so it must be set up again, and VAULT_NAME is not set." >&2
      echo "[obsidian-headless] Set VAULT_NAME to the name of your remote vault, and VAULT_PASSWORD if it uses end-to-end encryption, then start the container again." >&2
      exit 1
      ;;
    3) # no config for the path, or none that ob could read: it does not say which
      if _config_problems=$(_check_saved_configs); then
        [ -z "$1" ] || return 0
        cat "$_status_err" >&2
        echo "[obsidian-headless] ERROR: no vault has been configured at $2, and VAULT_NAME is not set." >&2
        echo "[obsidian-headless] Set VAULT_NAME to the name of your remote vault, then start the container again." >&2
        exit 1
      fi
      ;;
  esac

  echo "[obsidian-headless] ERROR: could not tell whether $(_describe_vault "$1" "$2") is already set up — not syncing." >&2
  echo "[obsidian-headless] ob sync-status exited with ${_status_rc} and reported:" >&2
  cat "$_status_err" >&2 || true
  printf '%s\n' "$_status" >&2
  if [ -n "$_config_problems" ]; then
    echo "[obsidian-headless] It may be set up, because ob cannot use this saved vault config:" >&2
    printf '%s\n' "$_config_problems" >&2
    echo "[obsidian-headless] Restore the file or remove it, then start the container again. Without it, its vault is set up again." >&2
  fi
  exit 1
}

_setup_vault() {
  # _setup_vault <remote-vault-name> <password> <local-path>
  # Call _read_saved_state first.
  _name="$1"; _pass="$2"; _path="$3"

  mkdir -p "$_path"
  chown "${PUID}:${PGID}" "$_path"

  # ob sync-setup rewrites the vault's sync config from scratch (dropping
  # configs/file types/excluded folders), so re-running it on every start
  # makes the following sync-config calls re-queue every newly-allowed server
  # file as a pending download — clobbering local edits. Only run it once.
  if [ -n "$_configured" ]; then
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
  # Call _read_saved_state first.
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
  if [ -n "$SYNC_CONFIGS" ] && [ -n "$_config_dir_moves" ]; then
    _rehearse "$@" || _rc=$?
    [ "$_rc" -ne 0 ] || run_child su-exec "${PUID}:${PGID}" ob sync-config --path "$_path" \
      --configs "" --config-dir "$_config_dir" >/dev/null || _rc=$?
  fi

  [ "$_rc" -ne 0 ] || run_child su-exec "${PUID}:${PGID}" ob "$@" || _rc=$?
  if [ "$_rc" -eq 0 ]; then
    return 0
  fi

  echo "[obsidian-headless] ERROR: could not apply the settings for $(_describe_vault "$_name" "$_path") — not syncing." >&2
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
  _read_saved_state "$1" "$2"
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
