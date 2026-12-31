#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUNELLE_HOME="${RUNELLE_HOME:-$HOME/.local/runelle}"
BIN_DIR="$RUNELLE_HOME/bin"
STDLIB="$RUNELLE_HOME/stdlib/stage4"
RT="$RUNELLE_HOME/runtime"
CC="${CC:-cc}"
OUT_DIR="$ROOT/target"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/mana-runelle-build.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

MODE="build"
if [[ "${1:-}" == "--test" ]]; then
  MODE="test"
elif [[ "${1:-}" == "--cross-check" ]]; then
  MODE="cross"
elif [[ "${1:-}" == "--check" ]]; then
  MODE="check"
fi

mkdir -p "$OUT_DIR"

STDLIB_MODS=(
  "$STDLIB/mem.runelle"
  "$STDLIB/buf.runelle"
  "$STDLIB/vec.runelle"
  "$STDLIB/str.runelle"
  "$STDLIB/hashmap.runelle"
  "$STDLIB/path.runelle"
  "$STDLIB/io.runelle"
  "$STDLIB/durable.runelle"
  "$STDLIB/crypto.runelle"
  "$STDLIB/blake3.runelle"
  "$STDLIB/json_raw.runelle"
  "$STDLIB/shm_ring.runelle"
  "$STDLIB/proc_ipc.runelle"
  "$STDLIB/gui.runelle"
  "$STDLIB/audio_dsp.runelle"
)

APP_LIBS=(
  "$ROOT/src/util.runelle"
  "$ROOT/src/config.runelle"
  "$ROOT/src/approval.runelle"
  "$ROOT/src/memory.runelle"
  "$ROOT/src/retriever.runelle"
  "$ROOT/src/inference.runelle"
  "$ROOT/src/browser.runelle"
  "$ROOT/src/avatar.runelle"
  "$ROOT/src/audio_voice.runelle"
  "$ROOT/src/plugins.runelle"
  "$ROOT/src/migrate.runelle"
  "$ROOT/src/doctor.runelle"
  "$ROOT/src/mcp.runelle"
  "$ROOT/src/webui.runelle"
  "$ROOT/src/server.runelle"
)

if [[ "$MODE" == "check" ]]; then
  for f in "${APP_LIBS[@]}" "$ROOT/src/main.runelle" "$ROOT/tests/unit_test.runelle"; do
    "$BIN_DIR/runelle" check "$f"
  done
  "$BIN_DIR/runelle-pkg" resolve "$ROOT"
  exit 0
fi

combine_sources() {
  local entry="$1"
  local out="$2"
  : > "$out"
  for f in "${STDLIB_MODS[@]}" "${APP_LIBS[@]}"; do
    cat "$f" >> "$out"
    printf '\n' >> "$out"
  done
  cat "$entry" >> "$out"
  printf '\n' >> "$out"
}

if [[ "$MODE" == "cross" ]]; then
  COMB="$TMP_DIR/mana_combined.runelle"
  combine_sources "$ROOT/src/main.runelle" "$COMB"
  echo "[cross] combined size: $(wc -c < "$COMB") bytes ($(wc -l < "$COMB") lines)"
  echo "[cross] compiling linux-x64 object via rc4opt_3..."
  "$BIN_DIR/rc4opt_3" < "$COMB" > "$TMP_DIR/mana-x64.o"
  test -s "$TMP_DIR/mana-x64.o"
  echo "[cross] compiling win64 COFF object via rc4-win64..."
  "$BIN_DIR/rc4-win64" < "$COMB" > "$TMP_DIR/mana-win64.obj"
  test -s "$TMP_DIR/mana-win64.obj"
  echo "[cross] compiling linux-arm64 ELF object via rc4-arm64..."
  "$BIN_DIR/rc4-arm64" < "$COMB" > "$TMP_DIR/mana-arm64.o"
  test -s "$TMP_DIR/mana-arm64.o"
  echo "[cross] compiling darwin-arm64 Mach-O object via rc4-arm64 --format macho..."
  "$BIN_DIR/rc4-arm64" --format macho < "$COMB" > "$TMP_DIR/mana-darwin-arm64.o"
  test -s "$TMP_DIR/mana-darwin-arm64.o"
  ls -lh "$TMP_DIR"/mana-*.o "$TMP_DIR"/mana-*.obj
  echo "[cross] all 4 target codegen checks PASSED."
  exit 0
fi

compile_rt() {
  "$CC" -std=c11 -O2 -Wall -Wextra -Werror -c "$1" -o "$2"
}

build_binary() {
  local entry="$1"
  local out_bin="$2"
  local comb="$TMP_DIR/combined.runelle"
  combine_sources "$entry" "$comb"
  echo "[build] compiling Runelle sources ($(wc -l < "$comb") lines, $(wc -c < "$comb") bytes) with rc4opt_3..."
  "$BIN_DIR/rc4opt_3" < "$comb" > "$TMP_DIR/app.o"
  echo "[build] compiling portable C11 runtimes + gui + mana_http_bridge.c..."
  compile_rt "$RT/runtime-stage4-portable.c" "$TMP_DIR/rt_base.o"
  compile_rt "$RT/runtime-stage4-durable.c" "$TMP_DIR/rt_durable.o"
  compile_rt "$RT/runtime-stage4-synergy.c" "$TMP_DIR/rt_synergy.o"
  compile_rt "$RT/runtime-stage4-gui.c" "$TMP_DIR/rt_gui.o"
  compile_rt "$ROOT/runtime/mana_http_bridge.c" "$TMP_DIR/rt_bridge.o"
  echo "[build] linking $out_bin..."
  "$CC" -O2 \
    "$TMP_DIR/rt_base.o" \
    "$TMP_DIR/rt_durable.o" \
    "$TMP_DIR/rt_synergy.o" \
    "$TMP_DIR/rt_gui.o" \
    "$TMP_DIR/rt_bridge.o" \
    "$TMP_DIR/app.o" \
    -Wl,-z,noexecstack \
    -ldl -lm \
    -o "$out_bin"
  chmod +x "$out_bin"
  echo "[build] OK: $out_bin ($(wc -c < "$out_bin") bytes)"
}

if [[ "$MODE" == "test" ]]; then
  build_binary "$ROOT/tests/unit_test.runelle" "$OUT_DIR/mana_unit_test"
  "$OUT_DIR/mana_unit_test"
  exit 0
fi

build_binary "$ROOT/src/main.runelle" "$OUT_DIR/mana"
