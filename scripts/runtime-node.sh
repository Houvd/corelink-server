#!/usr/bin/env bash
# Source this file, call nm_node16. No shell profiles/global Node are changed.
nm_node16() {
  local candidate platform arch hash file cache archive stage root
  if [[ -n "${NETMUSIC_NODE_BIN:-}" ]]; then
    [[ -x "$NETMUSIC_NODE_BIN" && "$("$NETMUSIC_NODE_BIN" -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)" == 16 ]] || { nm_fail 'NETMUSIC_NODE_BIN must point to a working Node 16 executable.'; return 1; }
  fi
  for candidate in "${NETMUSIC_NODE_BIN:-}" "$NM_SERVER_ROOT/.runtime/node/bin/node" "$(command -v node 2>/dev/null || true)" "$HOME/.nvm/versions/node/v16.20.2/bin/node" /opt/homebrew/opt/node@16/bin/node /usr/local/opt/node@16/bin/node; do
    if [[ -x "$candidate" && -x "$(dirname "$candidate")/npm" ]] && [[ "$("$candidate" -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)" == 16 ]]; then
      NM_NODE="$candidate"; export PATH="$(dirname "$candidate"):$PATH"; return 0
    fi
  done
  [[ "${NETMUSIC_OFFLINE:-0}" != 1 ]] || { nm_fail 'Node 16 is missing in offline mode. Provide NETMUSIC_NODE_BIN pointing to a compatible existing Node executable.'; return 1; }
  case "$(uname -s)" in Darwin) platform=darwin;; Linux) platform=linux;; *) nm_fail 'Automatic Node setup supports macOS/Linux only.'; return 1;; esac
  arch="$(uname -m)"; [[ "$platform" != darwin || "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" != 1 ]] || arch=arm64
  case "$arch" in arm64|aarch64) arch=arm64;; x86_64) arch=x64;; *) nm_fail "Unsupported Node architecture: $arch"; return 1;; esac
  case "$platform-$arch" in
    darwin-arm64) hash=6a5c4108475871362d742b988566f3fe307f6a67ce14634eb3fbceb4f9eea88c;;
    darwin-x64) hash=d7a46eaf2b57ffddeda16ece0d887feb2e31a91ad33f8774da553da0249dc4a6;;
    linux-arm64) hash=b6945fcc9ad220386bb814bfae7137189fd17297f2959a744105e1bee006035a;;
    linux-x64) hash=c9193e6c414891694759febe846f4f023bf48410a6924a8b1520c46565859665;;
  esac
  nm_require curl 'Install curl and CA certificates, or provide an existing Node 16 through NETMUSIC_NODE_BIN.'
  nm_require tar 'Install tar, then rerun.'
  if command -v shasum >/dev/null; then NM_HASH=(shasum -a 256); else nm_require sha256sum 'Install a SHA-256 tool.'; NM_HASH=(sha256sum); fi
  cache="$NM_SERVER_ROOT/.runtime"; mkdir -p "$cache"; nm_space "$cache" 262144
  file="node-v16.20.2-$platform-$arch.tar.gz"; archive="$cache/$file"
  if [[ ! -f "$archive" ]] || [[ "$("${NM_HASH[@]}" "$archive" | awk '{print $1}')" != "$hash" ]]; then
    nm_phase 'Download isolated Node 16.20.2 (official archive, pinned SHA-256)'
    curl --fail --location --retry 3 --connect-timeout 15 --max-time 300 --proto '=https' "https://nodejs.org/dist/v16.20.2/$file" -o "$archive.partial"
    [[ "$("${NM_HASH[@]}" "$archive.partial" | awk '{print $1}')" == "$hash" ]] || { rm -f "$archive.partial"; nm_fail 'Node archive checksum mismatch. No runtime was installed. Retry on a trusted network.'; return 1; }
    mv "$archive.partial" "$archive"
  fi
  stage="$(mktemp -d "$cache/.node-stage.XXXXXX")"
  tar -xzf "$archive" -C "$stage" --strip-components=1
  if [[ "$("$stage/bin/node" -p process.versions.node 2>/dev/null || true)" != 16.20.2 ]]; then
    rm -rf "$stage"; nm_fail 'Downloaded Node cannot run on this OS/architecture. Use NETMUSIC_NODE_BIN with a compatible Node 16 build.'; return 1
  fi
  if [[ -e "$cache/node" ]]; then mv "$cache/node" "$cache/node.previous-$NM_STAMP"; fi
  mv "$stage" "$cache/node"
  NM_NODE="$cache/node/bin/node"; export PATH="$(dirname "$NM_NODE"):$PATH"
}
