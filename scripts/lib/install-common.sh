#!/usr/bin/env bash
# Bash 3.2 compatible. Source from an entrypoint using set -Eeuo pipefail.
NM_PHASE=preflight
NM_TX_ACTIVE=0
NM_LOCK_OWNED=0
NM_TX_DEST=(); NM_TX_STAGE=(); NM_TX_BACKUP=(); NM_TX_NEW=()
nm_fail() { printf '[installer][ERROR] %s\n' "$*" >&2; return 1; }
nm_phase() { NM_PHASE="$*"; printf '[installer] %s\n' "$*"; }
nm_require() { command -v "$1" >/dev/null 2>&1 || nm_fail "Missing $1. $2"; }
nm_hosts_closed() {
  nm_require pgrep 'Install the process tools before replacing audio plugins.'
  if pgrep -ix 'reaper|NetMusic3D' >/dev/null 2>&1; then
    nm_fail 'Save projects and close REAPER and NetMusic3D before installing. Close any other DAW too, then rerun the same command.'
    return 1
  fi
}
nm_space() {
  local path="$1" required="$2" probe free
  probe="$path"
  while [[ ! -d "$probe" ]]; do probe="$(dirname "$probe")"; done
  free="$(df -Pk "$probe" | awk 'END {print $4}')"
  [[ "$free" =~ ^[0-9]+$ ]] || { nm_fail "Cannot determine free space at $probe"; return 1; }
  (( free >= required )) || { nm_fail "Insufficient disk space at $probe: ${free} KiB free, ${required} KiB required. Free space and rerun."; return 1; }
}
nm_rollback() {
  [[ "$NM_TX_ACTIVE" == 1 ]] || return 0
  local i failed=0
  for ((i=${#NM_TX_DEST[@]}-1;i>=0;i--)); do
    if [[ "${NM_TX_NEW[$i]}" == 1 ]]; then
      rm -rf -- "${NM_TX_DEST[$i]}" || failed=1
    fi
    if [[ -n "${NM_TX_BACKUP[$i]}" && ( -e "${NM_TX_BACKUP[$i]}" || -L "${NM_TX_BACKUP[$i]}" ) ]]; then
      mv -- "${NM_TX_BACKUP[$i]}" "${NM_TX_DEST[$i]}" || failed=1
    fi
  done
  NM_TX_ACTIVE=0
  if (( failed )); then
    printf '[installer][ERROR] Rollback incomplete. Keep the log and backups; do not delete them.\n' >&2
  else
    printf '[installer] Previous bundles restored; no partial replacement retained.\n' >&2
  fi
}
nm_exit() {
  local result="${1:-$?}" stage i
  if (( result != 0 )); then nm_rollback; fi
  for ((i=0;i<${#NM_TX_STAGE[@]};i++)); do
    stage="${NM_TX_STAGE[$i]}"; [[ -z "$stage" ]] || rm -rf -- "$stage"
  done
  if [[ "$NM_LOCK_OWNED" == 1 ]]; then rm -f "$NM_LOCK/pid"; rmdir "$NM_LOCK" 2>/dev/null || true; fi
}
nm_error() {
  local code="$1" line="$2"
  trap - ERR
  printf '[installer][ERROR] Phase "%s" failed (exit %s, line %s).\nLog: %s\nFix the reported cause and rerun the same command. Existing backups are retained.\n' "$NM_PHASE" "$code" "$line" "${NM_LOG:-not created}" >&2
  exit "$code"
}
nm_init() {
  local label="$1" state stamp
  state="${NETMUSIC_INSTALL_STATE_DIR:-$HOME/.netmusic3d}"
  mkdir -p "$state/install-logs"
  stamp="$(date -u +%Y%m%dT%H%M%SZ)-$$"
  NM_STAMP="$stamp"; NM_LOG="$state/install-logs/$label-$stamp.log"
  NM_LOCK="$state/install.lock"
  if ! mkdir "$NM_LOCK" 2>/dev/null; then
    if [[ -n "${NETMUSIC_INSTALL_PARENT_PID:-}" && "$(cat "$NM_LOCK/pid" 2>/dev/null || true)" == "$NETMUSIC_INSTALL_PARENT_PID" ]] && kill -0 "$NETMUSIC_INSTALL_PARENT_PID" 2>/dev/null; then
      NM_LOCK_OWNED=0
    else
    printf '[installer][ERROR] Another installation may be active: %s (PID %s). Verify it has ended before removing a stale lock and retrying.\n' "$NM_LOCK" "$(cat "$NM_LOCK/pid" 2>/dev/null || printf unknown)" >&2
    return 1
    fi
  else
    NM_LOCK_OWNED=1; printf '%s\n' "$$" > "$NM_LOCK/pid"
  fi
  trap nm_exit EXIT
  trap 'nm_error $? $LINENO' ERR
  trap 'printf "Installation interrupted.\n" >&2; exit 130' INT
  trap 'printf "Installation terminated.\n" >&2; exit 143' TERM
  exec > >(tee -a "$NM_LOG") 2>&1
  printf '[installer] Log: %s\n' "$NM_LOG"
}
# Pairs of source bundle and destination. Stages every bundle before moving any
# existing destination; keeps backups on the destination filesystem for renames.
nm_install_bundles() {
  local src dst parent stage size backup i
  NM_TX_DEST=(); NM_TX_STAGE=(); NM_TX_BACKUP=(); NM_TX_NEW=()
  nm_hosts_closed
  nm_phase 'Stage and validate all bundles'
  while (( $# )); do
    (( $# >= 2 )) || { nm_fail 'Internal error: incomplete source/destination pair'; return 1; }
    src="$1"; dst="$2"; shift 2
    case "$(basename "$dst")" in NetMusic3D.vst3|NetMusic3D.component|NetMusic3D.app) ;; *) nm_fail "Refusing unexpected bundle destination: $dst"; return 1;; esac
    [[ -d "$src" && ! -L "$src" ]] || { nm_fail "Missing or linked source bundle: $src"; return 1; }
    [[ "$src$dst" != *$'\n'* && "$src$dst" != *$'\t'* ]] || { nm_fail 'Newlines/tabs in installation paths are unsupported'; return 1; }
    parent="$(dirname "$dst")"; size="$(du -sk "$src" | awk '{print $1}')"
    nm_space "$parent" "$((size + 65536))"
    mkdir -p "$parent"; [[ -w "$parent" ]] || { nm_fail "No write access to $parent. Choose a user-owned destination."; return 1; }
    stage="$(mktemp -d "$parent/.netmusic3d-stage.XXXXXX")"
    NM_TX_STAGE+=("$stage"); NM_TX_DEST+=("$dst"); NM_TX_BACKUP+=(""); NM_TX_NEW+=(0)
    if [[ "$(uname -s)" == Darwin ]]; then ditto "$src" "$stage/$(basename "$dst")"; else cp -a "$src" "$stage/$(basename "$dst")"; fi
    nm_validate_bundle "$stage/$(basename "$dst")"
  done
  nm_hosts_closed
  nm_phase 'Replace validated bundles (rollback enabled)'
  NM_TX_ACTIVE=1
  for ((i=0;i<${#NM_TX_DEST[@]};i++)); do
    nm_hosts_closed
    dst="${NM_TX_DEST[$i]}"; parent="$(dirname "$dst")"
    if [[ -e "$dst" || -L "$dst" ]]; then
      backup="$parent/.netmusic3d-backup-$NM_STAMP"
      mkdir -p "$backup"
      NM_TX_BACKUP[$i]="$backup/$(basename "$dst").saved"
      mv -- "$dst" "${NM_TX_BACKUP[$i]}"
    fi
    mv -- "${NM_TX_STAGE[$i]}/$(basename "$dst")" "$dst"
    NM_TX_NEW[$i]=1
    nm_validate_bundle "$dst"
  done
  NM_TX_ACTIVE=0
  for ((i=0;i<${#NM_TX_DEST[@]};i++)); do
    printf '[installer] Installed: %s\n' "${NM_TX_DEST[$i]}"
    [[ -z "${NM_TX_BACKUP[$i]}" ]] || printf '[installer] Backup: %s\n' "${NM_TX_BACKUP[$i]}"
  done
}
