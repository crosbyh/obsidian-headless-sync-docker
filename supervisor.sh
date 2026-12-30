# shellcheck shell=sh
# Runs the container's long commands so that a stop signal, or a sync process
# exiting, is acted on at once. Sourced by entrypoint.sh after vaults.sh.
#
#   supervisor_init <term-code> <int-code>
#                               react to signals from now on: exit with
#                               <term-code> on SIGTERM, <int-code> on SIGINT
#   run_child <command>...      run a command and return its status. Not to be
#                               used after keep_running: it forgets the children
#                               that started, so they would not be stopped
#   keep_running <command>...   start a command that is never meant to exit
#   supervise                   wait on those: if one exits, whatever its
#                               status, stop the rest and exit 1
#   supervisor_end              back to default signals, before an exec
#
# On a signal, every child gets SIGTERM (background processes may ignore
# SIGINT), and once they have all finished the script exits with the code that
# supervisor_init was given for that signal.

_children=""
_starting=""
_pending_exit=""

supervisor_init() {
  _term_code="$1"
  _int_code="$2"
  # Beside HOME, not in it: a user process could replace files in HOME.
  _stopping_file="${HOME}.stopping"
  rm -f "$_stopping_file"
  trap '_on_signal "$_term_code"' TERM
  trap '_on_signal "$_int_code"' INT
}

supervisor_end() {
  trap - TERM INT
}

# The trap does the stopping itself. If it only set a flag, a signal between a
# check of that flag and `wait` would go unnoticed until a child exited.
_on_signal() {
  # _on_signal <exit-code>
  if [ -n "$_starting" ]; then
    _pending_exit="$1" # _start_child acts on it once it knows the pid
    return 0
  fi
  echo "[obsidian-headless] Stopping..."
  _stop_children
  exit "$1"
}

_stop_children() {
  # Neither a second signal nor a child finishing may cut the wait short.
  trap '' TERM INT
  trap - CHLD
  [ -n "$_children" ] || return 0
  # Not `:`, which would end the shell if the file could not be written.
  true > "$_stopping_file" || true
  # shellcheck disable=SC2086 # a list of pids
  kill -TERM $_children 2>/dev/null || true
  wait
}

_start_child() {
  _starting=1
  # A forked ash still has our traps for a moment, and drops a signal that
  # arrives then. _stop_children creates the file before it signals, so a child
  # that dropped the signal finds the file here.
  #
  # Background commands get /dev/null as standard input. Pass ours on through
  # descriptor 3: ob sync-setup may prompt for a password.
  {
    {
      [ ! -e "$_stopping_file" ] || exit 143
      exec "$@"
    } <&3 3<&- &
  } 3<&0
  _children="$_children $!"
  _starting=""
  [ -z "$_pending_exit" ] || _on_signal "$_pending_exit"
}

run_child() {
  _start_child "$@"
  _child_rc=0
  wait "$!" || _child_rc=$?
  _children=""
  return "$_child_rc"
}

keep_running() {
  trap _check_children CHLD
  _start_child "$@"
  _check_children # for one that exited while _starting was set
}

# Not `wait -n`: in BusyBox 1.37 it returns only for a child that exits with 0.
supervise() {
  while :; do
    wait || true
    _check_children
  done
}

# SIGCHLD alone does not mean one of ours exited: PID 1 also inherits orphans,
# such as those left by `docker exec`.
_check_children() {
  [ -z "$_starting" ] || return 0
  jobs >/dev/null 2>&1 # reaps, so that kill -0 fails for a child that exited
  for _child in $_children; do
    if ! kill -0 "$_child" 2>/dev/null; then
      echo "[obsidian-headless] ERROR: a sync process exited — stopping container for restart." >&2
      _stop_children
      exit 1
    fi
  done
}
