#!/usr/bin/env bash
# Stage a self-contained backend for the native package smoke tests.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
resources="${1:?Usage: stage-v2-test-backend.sh RESOURCE_DIRECTORY}"
node_binary="$(node -p 'require("node:fs").realpathSync(process.execPath)')"
node_license="$(dirname "$node_binary")/../LICENSE"

mkdir -p "$resources/node_bin"
# Use the checked-out commit so local credentials and user data stay outside the package.
git -C "$REPO_ROOT" archive HEAD LICENSE node-bot plugins | tar -xf - -C "$resources"
rm -rf -- "$resources/node-bot/test" "$resources/plugins/tools/searxng"
(
  cd "$resources/node-bot"
  npm ci --omit=dev --no-audit --no-fund
)
install -m 0755 "$node_binary" "$resources/node_bin/node"
install -m 0644 "$node_license" "$resources/node_bin/LICENSE"
node -p 'require(process.argv[1]).version' "$REPO_ROOT/mana-desktop/package.json" > "$resources/.installed"
chmod -R a+rX "$resources"
