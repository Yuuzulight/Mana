#!/usr/bin/env bash
# Build and stage Mana v2.0.0 for macOS (Apple Silicon / Intel) and Linux (x64 / arm64).
# Strictly excludes AGPL-3.0 tools/searxng, proprietary Live2D Cubism Core, and third-party weights.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DESKTOP_DIR="$REPO_ROOT/mana-desktop"
OUT_DIR="${OUT_DIR:-$REPO_ROOT/release-artifacts-v2}"
NODE_VERSION="${NODE_VERSION:-22.14.0}"
TARGET="${1:-}"

mkdir -p "$OUT_DIR"

TAURI_ARGS=(build)
if [[ -n "$TARGET" ]]; then
  TAURI_ARGS+=(--target "$TARGET")
fi
if [[ -n "${MANA_SYLPHIRA_BINARY:-}" || -n "${MANA_SYLPHIRA_SHA256:-}" ]]; then
  SYLPHIRA_CONFIG_DIR="$(mktemp -d)"
  SYLPHIRA_CONFIG="$SYLPHIRA_CONFIG_DIR/tauri.json"
  SYLPHIRA_STAGED_BINARY="$SYLPHIRA_CONFIG_DIR/sylphira-embed"
  trap 'rm -f "$SYLPHIRA_CONFIG" "$SYLPHIRA_STAGED_BINARY"; rmdir "$SYLPHIRA_CONFIG_DIR"' EXIT
  node -e '
    const { createHash } = require("node:crypto");
    const { chmodSync, readFileSync, writeFileSync } = require("node:fs");
    const expected = process.env.MANA_SYLPHIRA_SHA256 || "";
    if (!process.env.MANA_SYLPHIRA_BINARY || !/^[a-f0-9]{64}$/i.test(expected)) {
      throw new Error("Set MANA_SYLPHIRA_BINARY and its matching MANA_SYLPHIRA_SHA256.");
    }
    const bytes = readFileSync(process.env.MANA_SYLPHIRA_BINARY);
    if (createHash("sha256").update(bytes).digest("hex") !== expected.toLowerCase()) {
      throw new Error("The Sylphira binary does not match MANA_SYLPHIRA_SHA256.");
    }
    const [config, stagedBinary] = process.argv.slice(1);
    // Bundle the verified bytes and make the installed, root-owned resource
    // executable by the desktop user, even if the build input was mode 0700.
    writeFileSync(stagedBinary, bytes, { mode: 0o755 });
    chmodSync(stagedBinary, 0o755);
    writeFileSync(config, JSON.stringify({ bundle: { resources: { [stagedBinary]: "sylphira/sylphira-embed" } } }));
  ' "$SYLPHIRA_CONFIG" "$SYLPHIRA_STAGED_BINARY"
  TAURI_ARGS+=(--config "$SYLPHIRA_CONFIG")
fi

echo "[build-v2-release] Installing frontend deps & building Tauri 2.x bundle..."
cd "$DESKTOP_DIR"
npm ci --no-audit --no-fund
npx tauri "${TAURI_ARGS[@]}"

BUNDLE_DIR="$DESKTOP_DIR/src-tauri/target"
find "$BUNDLE_DIR" -maxdepth 5 -type f \( -name "*.dmg" -o -name "*.AppImage" -o -name "*.deb" -o -name "*.rpm" -o -name "*.tar.gz" -o -name "*.sig" \) -exec cp -f {} "$OUT_DIR/" \;

# Stage portable backend archive (node-bot + plugins, zero AGPL searxng / proprietary Live2D)
STAGE_DIR="$REPO_ROOT/tmp/v2-backend-stage"
rm -rf "$STAGE_DIR"
mkdir -p "$STAGE_DIR/node-bot" "$STAGE_DIR/plugins"

cd "$REPO_ROOT/node-bot"
npm ci --omit=dev --no-audit --no-fund
rsync -a --exclude=data --exclude=test --exclude=.cache --exclude=tmp --exclude=.env --exclude='*.log' "$REPO_ROOT/node-bot/" "$STAGE_DIR/node-bot/"
rsync -a --exclude=test --exclude=node_modules --exclude=.git "$REPO_ROOT/plugins/" "$STAGE_DIR/plugins/"
rm -rf "$STAGE_DIR/tools/searxng" "$STAGE_DIR/avatars/model" "$STAGE_DIR/native/cubism-core"
printf "2.0.0" > "$STAGE_DIR/.installed"

OS_TAG="$(uname -s | tr '[:upper:]' '[:lower:]')-$(uname -m)"
tar -czf "$OUT_DIR/Mana-2.0.0-backend-$OS_TAG.tar.gz" -C "$STAGE_DIR" .

cd "$OUT_DIR"
if command -v shasum >/dev/null 2>&1; then
  shasum -a 256 * > SHA256SUMS.txt
else
  sha256sum * > SHA256SUMS.txt
fi
echo "[build-v2-release] Artifacts written to $OUT_DIR"
