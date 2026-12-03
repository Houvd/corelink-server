#!/usr/bin/env bash
set -Eeuo pipefail
NM_SERVER_ROOT="$(cd "$(dirname "$0")/.." && pwd)"; cd "$NM_SERVER_ROOT"
source "$NM_SERVER_ROOT/scripts/lib/install-common.sh"
source "$NM_SERVER_ROOT/scripts/runtime-node.sh"
case "${1:-}" in --offline) export NETMUSIC_OFFLINE=1; shift;; --help|-h) echo 'Usage: bash scripts/setup-netmusic3d.sh [--offline]. Prepares isolated Node 16, dependencies and database. Stop Corelink first.'; exit 0;; esac
(( $# == 0 )) || { echo 'Unknown/missing installer option.' >&2; exit 2; }
[[ "$EUID" != 0 ]] || { echo 'Run as your normal user; this installer does not need sudo.' >&2; exit 1; }
nm_init corelink-server
nm_phase 'Check server is stopped and installation is writable'
# Refuse installation while standard Corelink listeners are active. No processes killed.
if command -v lsof >/dev/null 2>&1; then
  if lsof -nP -iTCP:20010 -sTCP:LISTEN -t 2>/dev/null | grep -q .; then nm_fail 'Port 20010 is in use. Stop the Corelink server before setup.'; exit 1; fi
elif command -v ss >/dev/null 2>&1; then
  if ss -H -ltn 'sport = :20010' | grep -q .; then nm_fail 'Port 20010 is in use. Stop the Corelink server before setup.'; exit 1; fi
else nm_fail 'Install lsof or ss to check that the server is stopped before database changes.'; exit 1; fi
nm_space "$NM_SERVER_ROOT" 524288
nm_phase 'Check native build prerequisites'
case "$(uname -s)" in
  Darwin)
    xcrun clang --version >/dev/null 2>&1 || { nm_fail 'Complete Xcode Command Line Tools installation/license, then rerun.'; exit 1; };;
  Linux)
    if ! command -v cc >/dev/null || ! command -v make >/dev/null || ! command -v python3 >/dev/null || ! python3 -c 'import distutils' 2>/dev/null; then
      [[ -f /etc/os-release ]] && source /etc/os-release
      [[ "${ID:-}" == ubuntu || "${ID:-}" == debian ]] || { nm_fail 'Install C/C++ build tools, Python and setuptools for the native SQLite module.'; exit 1; }
      nm_require sudo 'Ask an administrator to install build-essential python3 python3-setuptools ca-certificates curl.'
      [[ "${NETMUSIC_OFFLINE:-0}" != 1 ]] || { nm_fail 'Build prerequisites are missing in offline mode.'; exit 1; }
      sudo -v
      sudo apt-get -o Acquire::Retries=3 -o DPkg::Lock::Timeout=60 update
      sudo apt-get -o Acquire::Retries=3 -o DPkg::Lock::Timeout=60 install -y --no-install-recommends build-essential python3 python3-setuptools ca-certificates curl
    fi;;
esac
for python in "${PYTHON:-}" "$(command -v python3.11 2>/dev/null || true)" /opt/homebrew/opt/python@3.11/bin/python3.11 /usr/local/opt/python@3.11/bin/python3.11 "$(command -v python3 2>/dev/null || true)"; do
  if [[ -x "$python" ]]; then export PYTHON="$python" npm_config_python="$python"; break; fi
done
nm_phase 'Resolve compatible Node runtime'
nm_node16
mkdir -p "$NM_SERVER_ROOT/.runtime"
printf '%s\n' "$NM_NODE" > "$NM_SERVER_ROOT/.runtime/node-path"
nm_phase 'Stage locked dependencies and validate the native SQLite module'
mkdir -p "$NM_SERVER_ROOT/.runtime"
STAGE="$(mktemp -d "$NM_SERVER_ROOT/.runtime/deps-stage.XXXXXX")"
cp package.json package-lock.json "$STAGE/"
[[ ! -f .npmrc ]] || cp .npmrc "$STAGE/"
npm_args=(ci --no-audit --no-fund --fetch-retries=3)
[[ "${NETMUSIC_OFFLINE:-0}" != 1 ]] || npm_args+=(--offline)
(cd "$STAGE" && npm "${npm_args[@]}" && "$NM_NODE" -e "require('sqlite3'); require('knex')")
MODULE_BACKUP=""; MODULE_REPLACED=0
server_exit() {
  local status="$?"
  if (( status != 0 && MODULE_REPLACED == 1 )); then
    mv "$NM_SERVER_ROOT/node_modules" "$STAGE/failed-node_modules" || true
    [[ -z "$MODULE_BACKUP" ]] || mv "$MODULE_BACKUP" "$NM_SERVER_ROOT/node_modules" || echo "Dependency restore failed; keep $MODULE_BACKUP" >&2
    echo "Dependency installation restored. Diagnostic stage retained: $STAGE" >&2
  fi
  if (( status == 0 )); then rm -rf "$STAGE"; fi
  nm_exit "$status"
}
# nm_exit reads the supplied status when called by this wrapper.
trap server_exit EXIT
if [[ -e node_modules ]]; then MODULE_BACKUP="$NM_SERVER_ROOT/.runtime/node_modules.previous-$NM_STAMP"; mv node_modules "$MODULE_BACKUP"; fi
MODULE_REPLACED=1
mv "$STAGE/node_modules" node_modules
mkdir -p data
[[ -f config/knexfile.js ]] || cp config/knexfile.js.sample config/knexfile.js
nm_phase 'Validate server modules before database changes'
npm run test:receiver
nm_phase 'Prepare local certificate paths and migrate database with backup'
"$NM_NODE" -e "require('./config/configure')"
"$NM_NODE" scripts/prepare-database.js
MODULE_REPLACED=0
[[ -z "$MODULE_BACKUP" ]] || echo "Previous dependencies retained at $MODULE_BACKUP"
printf 'Server ready. Node: %s\nStart with: bash scripts/start-netmusic3d.sh\n' "$NM_NODE"
