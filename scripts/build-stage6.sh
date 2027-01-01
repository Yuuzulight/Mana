#!/usr/bin/env bash
# Mana Runelle 2.0 Stage-6c Separate-Compilation (.rmi) Build & Verification Script
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
S6_DIR="$ROOT/runelle/stage6"
OUT_DIR="${OUT_DIR:-$ROOT/runelle/target/stage6}"
RC6="${RC6:-${RUNELLE_STAGE6_BIN:-/tmp/rc6_shared/rc6_3}}"
RT6_OBJ="${RT6_OBJ:-/tmp/rc6_shared/runtime-stage6-vheap.o}"
CC="${CC:-cc}"

if [[ ! -x "$RC6" ]]; then
  echo "error: Stage-6c compiler not found or not executable at RC6=$RC6" >&2
  exit 1
fi
if [[ ! -f "$RT6_OBJ" ]]; then
  echo "error: Stage-6 runtime object not found at RT6_OBJ=$RT6_OBJ" >&2
  exit 1
fi

mkdir -p "$OUT_DIR"

echo "[stage6] Compiler: $RC6"
echo "[stage6] Runtime:  $RT6_OBJ"

# 1. Separate compilation of library modules -> .o + content-hashed RMI1 .rmi
echo "[stage6] Compiling approval_s6.runelle (Standard) + approval_s6_spell.runelle (Spell)..."
"$RC6" "$S6_DIR/approval_s6.runelle" --lib --emit-rmi "$OUT_DIR/approval_s6.rmi" -o "$OUT_DIR/approval_s6.o"
"$RC6" "$S6_DIR/approval_s6_spell.runelle" --lib --emit-rmi "$OUT_DIR/approval_s6_spell.rmi" -o "$OUT_DIR/approval_s6_spell.o"

# Verify 1:1 Standard <-> Spell bit-identical .o and .rmi parity!
cmp -s "$OUT_DIR/approval_s6.o" "$OUT_DIR/approval_s6_spell.o" || {
  echo "error: Standard vs Spell approval_s6 .o mismatch!" >&2
  exit 1
}
cmp -s "$OUT_DIR/approval_s6.rmi" "$OUT_DIR/approval_s6_spell.rmi" || {
  echo "error: Standard vs Spell approval_s6 .rmi mismatch!" >&2
  exit 1
}
echo "[stage6] Standard <-> Spell 1:1 parity VERIFIED (bit-identical .o & .rmi)"

echo "[stage6] Compiling retriever_s6.runelle (v4f32 SIMD + tether BM25/logits)..."
"$RC6" "$S6_DIR/retriever_s6.runelle" --lib --emit-rmi "$OUT_DIR/retriever_s6.rmi" -o "$OUT_DIR/retriever_s6.o"

if command -v objdump >/dev/null 2>&1; then
  RET_DIS="$(objdump -d "$OUT_DIR/retriever_s6.o")"
  grep -qE '\bmulps\b' <<< "$RET_DIS" || {
    echo "error: missing packed SIMD mulps in retriever_s6.o" >&2
    exit 1
  }
  grep -qE '\baddps\b' <<< "$RET_DIS" || {
    echo "error: missing packed SIMD addps in retriever_s6.o" >&2
    exit 1
  }
  grep -qE '\bsqrtps\b' <<< "$RET_DIS" || {
    echo "error: missing packed SIMD sqrtps in retriever_s6.o" >&2
    exit 1
  }
  echo "[stage6] Hardware v4f32 SIMD opcodes VERIFIED (mulps, addps, sqrtps)"
fi

echo "[stage6] Compiling config_s6.runelle (zero-copy .env + fail-closed policy)..."
"$RC6" "$S6_DIR/config_s6.runelle" --lib --emit-rmi "$OUT_DIR/config_s6.rmi" -o "$OUT_DIR/config_s6.o"

# 2. Compile test binary importing ONLY the .rmi interfaces (zero reparsing of module sources!)
echo "[stage6] Compiling mana_s6_test.runelle via --import-rmi..."
"$RC6" "$S6_DIR/mana_s6_test.runelle" \
  --import-rmi "$OUT_DIR/approval_s6.rmi" \
  --import-rmi "$OUT_DIR/retriever_s6.rmi" \
  --import-rmi "$OUT_DIR/config_s6.rmi" \
  -o "$OUT_DIR/mana_s6_test.o"

# 3. Link native executable against Stage-6 vheap runtime only
echo "[stage6] Linking $OUT_DIR/mana_s6_test..."
"$CC" -no-pie \
  "$OUT_DIR/mana_s6_test.o" \
  "$OUT_DIR/approval_s6.o" \
  "$OUT_DIR/retriever_s6.o" \
  "$OUT_DIR/config_s6.o" \
  "$RT6_OBJ" \
  -Wl,-z,noexecstack \
  -o "$OUT_DIR/mana_s6_test"
chmod +x "$OUT_DIR/mana_s6_test"

echo "[stage6] Built $OUT_DIR/mana_s6_test ($(wc -c < "$OUT_DIR/mana_s6_test") bytes)"

# 4. Run native Stage-6c verification suite
echo "[stage6] Running mana_s6_test..."
"$OUT_DIR/mana_s6_test"

# Optional cross-target object emission check (--cross)
if [[ "${1:-}" == "--cross" ]]; then
  echo "[stage6] Verifying cross-OS object emission (win64-coff, arm64-elf, arm64-macho)..."
  for tgt in win64-coff arm64-elf arm64-macho; do
    "$RC6" "$S6_DIR/approval_s6.runelle" --lib --target "$tgt" -o "$OUT_DIR/approval_s6.$tgt.o"
    "$RC6" "$S6_DIR/retriever_s6.runelle" --lib --target "$tgt" -o "$OUT_DIR/retriever_s6.$tgt.o"
    "$RC6" "$S6_DIR/config_s6.runelle" --lib --target "$tgt" -o "$OUT_DIR/config_s6.$tgt.o"
  done
  echo "[stage6] Cross-OS 4-target emission VERIFIED"
fi
