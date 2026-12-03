#!/usr/bin/env bash
set -Eeuo pipefail
NM_SERVER_ROOT="$(cd "$(dirname "$0")/.." && pwd)"; cd "$NM_SERVER_ROOT"
source "$NM_SERVER_ROOT/scripts/lib/install-common.sh"
source "$NM_SERVER_ROOT/scripts/runtime-node.sh"
[[ ! -d "${NETMUSIC_INSTALL_STATE_DIR:-$HOME/.netmusic3d}/install.lock" ]] || { echo 'An installation lock exists. Finish setup before starting Corelink.' >&2; exit 1; }
[[ -f data/corelink.sqlite3 && -d node_modules ]] || { echo 'Run bash scripts/setup-netmusic3d.sh first.' >&2; exit 1; }
# Start never downloads: setup is responsible for dependencies/runtimes.
if [[ -z "${NETMUSIC_NODE_BIN:-}" && -f "$NM_SERVER_ROOT/.runtime/node-path" ]]; then
  NETMUSIC_NODE_BIN="$(cat "$NM_SERVER_ROOT/.runtime/node-path")"
fi
NETMUSIC_OFFLINE=1; nm_node16
export CORELINK_PACKET_DEBUG="${CORELINK_PACKET_DEBUG:-0}"
echo "Corelink using $NM_NODE; TCP control 20010, UDP/TCP audio 20011. Ctrl-C stops it."
if [[ "$(uname -s)" == Darwin ]] && command -v caffeinate >/dev/null; then exec caffeinate -i "$NM_NODE" corelink.js; fi
exec "$NM_NODE" corelink.js
