#!/usr/bin/env bash
# Load the thesis profile set; perturbation still starts from the receiver UI.
set -Eeuo pipefail
ORIGINAL_DIR="$PWD"
NM_SERVER_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PROFILE_FILE="$NM_SERVER_ROOT/experiments/network-validation/profiles.json"
CHECK=0
while (( $# )); do
  case "$1" in
    --check) CHECK=1; shift;;
    --profiles)
      (( $# >= 2 )) || { echo 'Missing value for --profiles.' >&2; exit 2; }
      PROFILE_FILE="$2"; shift 2;;
    -h|--help)
      echo 'Usage: bash scripts/start-thesis-tests.sh [--check] [--profiles /absolute/path/profiles.json]'
      echo 'Loads controlled thesis profiles; Start bandwidth test on a receiver applies them.'
      exit 0;;
    *) echo "Unknown option: $1" >&2; exit 2;;
  esac
done
case "$PROFILE_FILE" in /*) ;; *) PROFILE_FILE="$ORIGINAL_DIR/$PROFILE_FILE";; esac
[[ -f "$PROFILE_FILE" ]] || { echo "Missing experiment profiles: $PROFILE_FILE" >&2; exit 1; }
source "$NM_SERVER_ROOT/scripts/lib/install-common.sh"
source "$NM_SERVER_ROOT/scripts/runtime-node.sh"
if [[ -z "${NETMUSIC_NODE_BIN:-}" && -f "$NM_SERVER_ROOT/.runtime/node-path" ]]; then
  NETMUSIC_NODE_BIN="$(cat "$NM_SERVER_ROOT/.runtime/node-path")"
fi
NETMUSIC_OFFLINE=1; nm_node16
"$NM_NODE" - "$NM_SERVER_ROOT/receiver/experiment-scenarios.js" "$PROFILE_FILE" <<'JS'
const selected=require(process.argv[2])({CORELINK_EXPERIMENT_SCENARIOS:process.argv[3]});
console.log('Thesis profile SHA-256: '+selected.provenance.sha256);
for(const p of selected.provenance.profiles)console.log(p.id+' = '+p.name+' (cycle '+p.periodSeconds+' s)');
JS
if (( CHECK )); then echo 'Profiles validated. Server not started.'; exit 0; fi
cd "$NM_SERVER_ROOT"
if command -v lsof >/dev/null 2>&1; then
  if lsof -nP -iTCP:20010 -sTCP:LISTEN -t 2>/dev/null | grep -q .; then echo 'Port 20010 is in use. Stop the existing server before starting the thesis session.' >&2; exit 1; fi
elif command -v ss >/dev/null 2>&1; then
  if ss -H -ltn 'sport = :20010' | grep -q .; then echo 'Port 20010 is in use. Stop the existing server before starting the thesis session.' >&2; exit 1; fi
fi
export CORELINK_EXPERIMENT_SCENARIOS="$PROFILE_FILE"
export CORELINK_TIMING_DIR="${CORELINK_TIMING_DIR:-$NM_SERVER_ROOT/data/experiments/$(date -u +%Y%m%dT%H%M%SZ)-$$}"
printf 'Server diagnostics: %s\nSelect profile ID on the receiver, then Start bandwidth test. Client menu labels may still describe the production profiles.\n' "$CORELINK_TIMING_DIR"
exec bash "$NM_SERVER_ROOT/scripts/start-netmusic3d.sh"
