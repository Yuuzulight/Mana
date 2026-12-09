#!/usr/bin/env bash
# Prepare the native Node service and Whisper archive before Tauri bundles Mana.app.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STAGE="$(mkdir -p "${1:?usage: stage-macos-backend.sh output-directory}" && cd "$1" && pwd)"
[[ "$(uname -s):$(uname -m)" == "Darwin:arm64" ]] || {
  echo "Apple Silicon backend packaging requires a native macOS arm64 build host." >&2
  exit 1
}
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
NODE_VERSION=v22.23.5
NODE_SHA=e7131995759b61a0170b646010d2ad35a5d37b4cb0d471f3e8317eac6f742f3d
NODE_ARCHIVE="node-$NODE_VERSION-darwin-arm64"
curl --proto '=https' --tlsv1.2 -fsSL --retry 3 \
  "https://nodejs.org/dist/$NODE_VERSION/$NODE_ARCHIVE.tar.gz" -o "$WORK/node.tar.gz"
printf '%s  %s\n' "$NODE_SHA" "$WORK/node.tar.gz" | shasum -a 256 -c -
tar -xzf "$WORK/node.tar.gz" -C "$WORK"
NODE_DIST="$WORK/$NODE_ARCHIVE"
[[ "$("$NODE_DIST/bin/node" -p process.arch)" == arm64 ]]

mkdir -p "$STAGE/node-bot" "$STAGE/plugins" "$STAGE/node_bin"
# Plugins without package.json must not inherit the desktop's ESM scope
# while the staged runtime sits under mana-desktop/src-tauri.
printf '{"private":true,"type":"commonjs"}\n' > "$STAGE/package.json"
# Stage tracked runtime code only. Exclude developer data, local secrets, and
# prior dependencies. Retain tracked seed data needed by node-bot.
git -C "$ROOT" archive HEAD node-bot plugins ':(exclude,glob)**/test/**' | tar -xf - -C "$STAGE"
cp "$ROOT/node-bot/package.json" "$ROOT/node-bot/package-lock.json" "$STAGE/node-bot/"
(cd "$STAGE/node-bot" && PATH="$NODE_DIST/bin:$PATH" npm ci --omit=dev --no-audit --no-fund)
install -m 755 "$NODE_DIST/bin/node" "$STAGE/node_bin/node"
install -m 644 "$NODE_DIST/LICENSE" "$STAGE/node_bin/LICENSE"
printf 'Mana macOS backend\n' > "$STAGE/.installed"
bash "$ROOT/scripts/build-macos-whisper.sh" "$STAGE/whisper-bundle"
