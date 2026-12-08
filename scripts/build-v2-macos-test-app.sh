#!/usr/bin/env bash
# Build a native, ad-hoc-signed test app outside the public release workflow.
# Use a native Node.js 22 distribution and install mana-desktop's dependencies first.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DESKTOP_DIR="$REPO_ROOT/mana-desktop"
OUT_DIR="${1:?Usage: build-v2-macos-test-app.sh OUTPUT_DIRECTORY}"

if [[ "$(uname -s)" != Darwin ]]; then
  echo "This script needs a native macOS runner." >&2
  exit 1
fi

case "$(uname -m)" in
  arm64) target=aarch64-apple-darwin; node_arch=arm64 ;;
  x86_64) target=x86_64-apple-darwin; node_arch=x64 ;;
  *) echo "Unsupported macOS architecture." >&2; exit 1 ;;
esac
if [[ "$(node -p 'process.arch + ":" + process.versions.node.split(".")[0]')" != "$node_arch:22" ]]; then
  echo "Install the native Node.js 22 distribution for this Mac first." >&2
  exit 1
fi
node_binary="$(node -p 'require("node:fs").realpathSync(process.execPath)')"
node_license="$(dirname "$node_binary")/../LICENSE"

mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd -P)"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/mana-test-package.XXXXXXXX")"
trap 'rm -rf -- "$scratch"' EXIT

resources="$scratch/resources"
mkdir -p "$resources/node_bin"
# Use the checked-out commit for backend files, excluding local credentials,
# user data, and any binaries or assets from the working directory.
git -C "$REPO_ROOT" archive HEAD LICENSE node-bot plugins | tar -xf - -C "$resources"
rm -rf -- "$resources/node-bot/test" "$resources/plugins/tools/searxng"
(
  cd "$resources/node-bot"
  npm ci --omit=dev --no-audit --no-fund
)
install -m 0755 "$node_binary" "$resources/node_bin/node"
install -m 0644 "$node_license" "$resources/node_bin/LICENSE"
printf '%s\n' "$(node -p 'require(process.argv[1]).version' "$DESKTOP_DIR/package.json")" > "$resources/.installed"

(
  cd "$DESKTOP_DIR"
  npx --no-install tauri build --target "$target" --bundles app --ci --no-sign \
    --config '{"bundle":{"createUpdaterArtifacts":false}}'
)

app="$scratch/Mana.app"
ditto "$DESKTOP_DIR/src-tauri/target/$target/release/bundle/macos/Mana.app" "$app"
ditto "$resources" "$app/Contents/Resources"
codesign --force --deep --sign - "$app"
codesign --verify --deep --strict "$app"
archive="Mana-macos-$node_arch-test.zip"
ditto -c -k --sequesterRsrc --keepParent "$app" "$OUT_DIR/$archive"
(
  cd "$OUT_DIR"
  shasum -a 256 "$archive" > SHA256SUMS.txt
)
echo "Created macOS test package at $OUT_DIR/$archive"
