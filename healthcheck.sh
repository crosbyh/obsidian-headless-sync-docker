#!/bin/sh
# Container healthcheck: verifies that continuous sync is running and that ob
# sync-status, which is local and needs no token, succeeds for every configured
# vault path. Always passes in one-shot mode.

[ "$SYNC_ONESHOT" = "true" ] && exit 0

# shellcheck source=vaults.sh
. "$(dirname "$0")/vaults.sh"

# Continuous sync must be running: `node /usr/local/bin/ob sync --continuous ...`.
# Matched from the start, so that startup's sync-setup and sync-config, whose
# arguments could contain anything, and a one-off `ob sync` do not count.
if ! pgrep -f '^([^ ]*/)?node [^ ]*/ob sync (.* )?--continuous( |$)' >/dev/null 2>&1; then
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
