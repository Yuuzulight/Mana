#!/usr/bin/env bash
# CI build for the Apple Silicon runtime bundled with Mana.
set -euo pipefail

[[ "$(uname -s):$(uname -m)" == "Darwin:arm64" ]] || {
  echo "Run this build on native Apple Silicon macOS." >&2
  exit 1
}
OUT_DIR="$(mkdir -p "${1:?usage: build-macos-whisper.sh output-directory}" && cd "$1" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
VERSION=1.9.6
COMMIT=96ec4d9823e9d0211944172da35f9f29134af990
SOURCE_SHA=4d46e659151f31535b3947e322a58b0c604d3cbe93dfb284294e989a19d25ad7

curl --proto '=https' --tlsv1.2 -fsSL --retry 3 \
  "https://codeload.github.com/ggml-org/whisper.cpp/tar.gz/$COMMIT" -o "$WORK/source.tar.gz"
printf '%s  %s\n' "$SOURCE_SHA" "$WORK/source.tar.gz" | shasum -a 256 -c -
tar -xzf "$WORK/source.tar.gz" -C "$WORK"
SOURCE="$WORK/whisper.cpp-$COMMIT"
cmake -S "$SOURCE" -B "$WORK/build" \
  -DCMAKE_BUILD_TYPE=Release -DCMAKE_OSX_ARCHITECTURES=arm64 -DCMAKE_OSX_DEPLOYMENT_TARGET=13.3 \
  -DBUILD_SHARED_LIBS=OFF -DGGML_NATIVE=OFF -DGGML_BACKEND_DL=OFF \
  -DGGML_METAL=ON -DGGML_METAL_EMBED_LIBRARY=ON -DWHISPER_COREML=OFF \
  -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_EXAMPLES=ON
cmake --build "$WORK/build" --config Release --target whisper-cli --parallel
CLI="$WORK/build/bin/whisper-cli"
[[ "$(lipo -archs "$CLI")" == arm64 ]]
"$CLI" --version | grep -F "$VERSION"
otool -L "$CLI" | awk 'NR > 1 && $1 !~ /^\/(usr\/lib|System\/Library)\// { print; bad=1 } END { exit bad }'

mkdir "$WORK/payload"
install -m 755 "$CLI" "$WORK/payload/whisper-cli"
install -m 644 "$SOURCE/LICENSE" "$WORK/payload/LICENSE"
TZ=UTC touch -t 202001010000 "$WORK/payload/whisper-cli" "$WORK/payload/LICENSE"
ARCHIVE="$OUT_DIR/whisper-macos-arm64.tar.gz"
COPYFILE_DISABLE=1 tar --format ustar --uid 0 --gid 0 --uname root --gname wheel \
  -cf - -C "$WORK/payload" whisper-cli LICENSE | gzip -n > "$ARCHIVE"
DIGEST="$(shasum -a 256 "$ARCHIVE" | cut -d' ' -f1)"
SIZE="$(wc -c < "$ARCHIVE" | tr -d ' ')"
printf '{"version":"%s","source":"%s","arch":"arm64","generation":1,"sha256":"%s","sizeBytes":%s}\n' \
  "$VERSION" "$COMMIT" "$DIGEST" "$SIZE" > "$OUT_DIR/manifest.json"
# Also verify the exact package consumed by the first-run installer.
printf '%s  %s\n' "$DIGEST" "$ARCHIVE" | shasum -a 256 -c -
