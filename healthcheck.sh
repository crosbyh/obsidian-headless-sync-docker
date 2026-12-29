#!/bin/sh
# Container healthcheck: verifies the sync process is alive and ob sync-status
# succeeds for every configured vault path. No-op in one-shot mode.

[ "$SYNC_ONESHOT" = "true" ] && exit 0

# shellcheck source=vaults.sh
. "$(dirname "$0")/vaults.sh"

# Startup has already refused to run with a token it cannot use, so stay quiet.
load_secret OBSIDIAN_AUTH_TOKEN 2>/dev/null

# The continuous sync process must be running
if ! pgrep -f "ob sync" >/dev/null 2>&1; then
  echo "unhealthy: no ob sync process running"
  exit 1
fi

# shellcheck disable=SC2317 # called by each_vault
_check_vault() {
  # _check_vault <vault-name or empty> <local-path>
  if ! su-exec "${PUID}:${PGID}" ob sync-status --path "$2" >/dev/null 2>&1; then
    echo "unhealthy: sync-status failed for $2"
    exit 1
  fi
}
each_vault _check_vault

exit 0
