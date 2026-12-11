#!/usr/bin/env bash
# Build a self-contained Debian package for CI without signing keys.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DESKTOP_DIR="$REPO_ROOT/mana-desktop"
OUT_DIR="${1:?Usage: build-v2-linux-test-deb.sh OUTPUT_DIRECTORY}"
target=x86_64-unknown-linux-gnu

if [[ "$(uname -s):$(uname -m)" != Linux:x86_64 ]] ||
   [[ "$(node -p 'process.arch + ":" + process.versions.node.split(".")[0]')" != x64:22 ]]; then
  echo "Use native Node.js 22 on a Linux x86-64 runner." >&2
  exit 1
fi

mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd -P)"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/mana-linux-package.XXXXXXXX")"
trap 'rm -rf -- "$scratch"' EXIT

resources="$scratch/resources"
bash "$REPO_ROOT/scripts/stage-v2-test-backend.sh" "$resources"
if [[ -n "${MANA_SYLPHIRA_BINARY:-}" || -n "${MANA_SYLPHIRA_SHA256:-}" ]]; then
  node "$REPO_ROOT/scripts/stage-v2-sylphira.cjs" "$resources/sylphira"
fi
node -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const root = process.argv[1];
  const resources = Object.fromEntries(fs.readdirSync(root)
    .map(name => [path.join(root, name), name]));
  console.log(JSON.stringify({ bundle: { createUpdaterArtifacts: false, resources } }));
' "$resources" > "$scratch/tauri.json"

(
  cd "$DESKTOP_DIR"
  npx --no-install tauri build --target "$target" --bundles deb --ci --no-sign --config "$scratch/tauri.json"
)

packages=("$DESKTOP_DIR/src-tauri/target/$target/release/bundle/deb/"*.deb)
if [[ "${#packages[@]}" -ne 1 || ! -f "${packages[0]}" ]]; then
  echo "Expected exactly one Tauri-built Debian package." >&2
  exit 1
fi
archive="$(basename "${packages[0]}")"
cp "${packages[0]}" "$OUT_DIR/$archive"
(
  cd "$OUT_DIR"
  sha256sum "$archive" > SHA256SUMS.txt
)
echo "Created Linux test package at $OUT_DIR/$archive"
