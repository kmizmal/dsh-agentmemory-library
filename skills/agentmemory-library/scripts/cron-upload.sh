#!/bin/sh
# Legacy cron entrypoint: local archive and index only. Configure an absolute
# AGENTMEMORY_NODE when cron's PATH does not contain the installed Node.
set -eu
if [ "$#" -ne 0 ]; then printf '%s\n' 'No arguments; preview with archive-memsearch.mjs --check.' >&2; exit 2; fi
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
node=${AGENTMEMORY_NODE:-node}
if ! command -v "$node" >/dev/null 2>&1; then printf '%s\n' 'Node not found: configure AGENTMEMORY_NODE or the scheduler PATH.' >&2; exit 1; fi
state=${XDG_STATE_HOME:-$HOME/.local/state}/agentmemory-library
mkdir -p "$state"
log=$state/upload.log
if [ -f "$log" ] && [ "$(wc -c < "$log")" -gt 2097152 ]; then mv -f "$log" "$log.1"; fi
exec "$node" "$here/archive-local-runner.mjs" >> "$log" 2>&1
