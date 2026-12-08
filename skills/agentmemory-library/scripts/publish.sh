#!/usr/bin/env bash
# Compatibility launcher for POSIX/Windows Bash; no service or remote writes.
set -u
exec "${AGENTMEMORY_NODE:-${NODE_BIN:-node}}" "$(dirname -- "$0")/publish.mjs" "$@"
