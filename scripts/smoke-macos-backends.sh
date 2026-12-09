#!/bin/bash
# Exercise the production setup endpoints in a separate data directory.
set -euo pipefail
MODE="${1:-}"
case "$MODE" in
  --runtimes-only|--default|--quality) shift ;;
  *) echo "Usage: $0 {--runtimes-only|--default|--quality} /path/to/Mana.app [english.wav mandarin.wav]" >&2; exit 2 ;;
esac
[[ "$(uname -s):$(uname -m)" == "Darwin:arm64" ]] || { echo "Native Apple Silicon macOS required"; exit 1; }
RUNTIME="$(cd "${1:?missing Mana.app or staged runtime directory}" && pwd)"
shift
if [[ -d "$RUNTIME/Contents/Resources/mana-runtime" ]]; then
  RUNTIME="$RUNTIME/Contents/Resources/mana-runtime"
fi
NODE="$RUNTIME/node_bin/node"
[[ "$("$NODE" -p process.arch)" == arm64 ]]
RAM="$(/usr/sbin/sysctl -n hw.memsize)"
echo "macOS $(sw_vers -productVersion), $(uname -m), $((RAM / 1024 / 1024 / 1024)) GB unified memory"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/mana-hardware-smoke.XXXXXX")"
PID=
cleanup() {
  status=$?
  if [[ -n "$PID" ]]; then kill "$PID" 2>/dev/null || true; wait "$PID" 2>/dev/null || true; fi
  if [[ "$status" -ne 0 && -f "$WORK/backend.log" ]]; then
    tail -n 70 "$WORK/backend.log" >&2
  fi
  echo "Smoke test data and backend log: $WORK"
}
trap cleanup EXIT
PORT="${MANA_SMOKE_PORT:-55162}"
KEY="$("$NODE" -p 'require("node:crypto").randomBytes(32).toString("hex")')"
export MANA_BIND_HOST=127.0.0.1 MANA_LAUNCHER_KEY="$KEY" MANA_ENV_FILE="$WORK/no-env"
export MANA_USER_DATA_DIR="$WORK" MANA_BACKEND_TOOLS_DIR="$WORK/tools"
export MANA_MODEL_SETTINGS_DIR="$WORK/data" MANA_ACP_MEMORY_DIR="$WORK/data/acp-memory"
export MANA_WHISPER_BUNDLE_DIR="$RUNTIME/whisper-bundle" MANA_UPLOAD_TMP_DIR="$WORK/uploads"
export MOBILE_MEMORY_DIR="$WORK/data/mobile-memory" MANA_AUTH_DIR="$WORK/data" MANA_MOBILE_DEVICES_DIR="$WORK/data"
export MANA_PRESETS_DIR="$WORK/data/presets" MANA_PROJECTS_DIR="$WORK/data/projects"
export MANA_PENDING_WRITES_DIR="$WORK/data/pending_writes" MANA_PLUGIN_SETTINGS_DIR="$WORK/data"
export MANA_SKILLS_DIR="$WORK/data/skills" SCREEN_OCR_CACHE_PATH="$WORK/cache/tesseract"
export MANA_JOB_APPLICATIONS_DIR="$WORK/data/job-applications"
export MANA_TALK_BUDGET_DIR="$WORK/data" MANA_CHECK_INS=0 TTS_PROVIDER=none
export MANA_LLAMA_LOG_STARTUP=1
export LLAMA_SERVER_PORT="$((PORT + 1))"
if curl --silent --fail --max-time 1 "http://127.0.0.1:$PORT/health" >/dev/null; then
  echo "Smoke-test port $PORT is in use. Set MANA_SMOKE_PORT to a free port." >&2
  exit 1
fi
(cd "$RUNTIME/node-bot" && PORT="$PORT" exec "$NODE" server.js) >"$WORK/backend.log" 2>&1 &
PID=$!
if [[ "$MODE" != "--runtimes-only" && "$#" != 2 ]]; then
  echo "Supply English and Mandarin WAV recordings for a full smoke test." >&2
  exit 2
fi

"$NODE" - "$PORT" "$KEY" "$MODE" "${1:-}" "${2:-}" <<'JS'
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");

const [port, key, mode, english, mandarin] = process.argv.slice(2);
const base = `http://127.0.0.1:${port}`;
async function request(path, { body, form, timeout = 15000 } = {}) {
  const response = await fetch(base + path, {
    method: body || form ? "POST" : "GET",
    headers: { "x-admin-token": key, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: form || (body ? JSON.stringify(body) : undefined),
    signal: AbortSignal.timeout(timeout),
  });
  const data = await response.json();
  assert(response.ok, `${path} HTTP ${response.status}: ${JSON.stringify(data)}`);
  return data;
}

async function install(offer) {
  assert(offer?.digestAvailable, `Expected a published SHA-256 for ${offer?.target || "the offer"}`);
  console.log(`Installing ${offer.label}`);
  await request("/setup/backends/install", {
    body: { target: offer.target, tier: offer.tier, modelId: offer.id, background: true },
  });
  const deadline = Date.now() + 2 * 60 * 60 * 1000;
  while (Date.now() < deadline) {
    const report = await request("/setup/backends");
    const job = report.activeInstalls[offer.target];
    if (job?.state === "done") return report;
    if (job?.state === "failed") throw new Error(job.error);
    await delay(2500);
  }
  throw new Error("Setup job timed out");
}

(async () => {
  let health;
  let healthError;
  for (let attempt = 0; attempt < 70 && !health; attempt++) {
    health = await request("/health", { timeout: 1000 }).catch((error) => {
      healthError = error;
      return null;
    });
    if (!health) await delay(500);
  }
  if (!health) throw new Error("Bundled node-bot failed to start. See backend.log.", { cause: healthError });
  let report = await request("/setup/backends");
  assert.equal(report.hardware.arch, "arm64");
  assert.equal(report.hardware.contextTokens, 8192);
  assert.equal(report.hardware.recommendedTier, "default");
  report = await install(report.backends.whisper.binOffer);
  function assertArm64(bin) {
    assert.match(execFileSync("/usr/bin/file", ["-b", bin], { encoding: "utf8" }), /Mach-O 64-bit executable arm64/i);
  }
  assertArm64(report.backends.whisper.binPath);
  execFileSync(report.backends.whisper.binPath, ["--version"], { stdio: "inherit" });
  try {
    report = await install(report.backends.llama.offer);
  } catch (error) {
    // Hosted macOS runners may lack a virtual Metal device. CI accepts only
    // the expected rejection after download verification, extraction and
    // native --version succeeded. Production activation still requires Metal.
    if (mode !== "--runtimes-only" || process.env.MANA_SMOKE_ALLOW_NO_METAL !== "1" ||
        error.message !== "llama-server did not report a Metal device") throw error;
    const after = await request("/setup/backends");
    assert.equal(after.backends.llama.installed, false);
    console.log("Verified Whisper and native llama.cpp launch. The VM has no Metal device, so llama activation was blocked.");
    return;
  }
  assertArm64(report.backends.llama.path);
  const devices = execFileSync(report.backends.llama.path, ["--list-devices"], { encoding: "utf8" });
  assert.match(devices, /(?:MTL|Metal)\d*:/i);
  if (mode === "--runtimes-only") {
    console.log("Native runtimes and Metal device check passed.");
    return;
  }

  report = await install(mode === "--quality" ? report.backends.gguf.qualityOffer : report.backends.gguf.offer);
  report = await install(report.backends.whisper.modelOffer);
  assert.match(report.backends.gguf.path, mode === "--quality" ? /Qwen3-8B/ : /Qwen3-4B/);
  assert.match(report.backends.whisper.modelPath, /ggml-base\.bin$/);
  const job = await request("/reply", {
    body: { text: "Reply with exactly the words Metal test ready.", thinkLevel: "off", maxTokens: 128 },
    timeout: 240000,
  });
  assert.match(job.reply, /Metal test ready/i);
  const log = fs.readFileSync(`${process.env.MANA_USER_DATA_DIR}/backend.log`, "utf8");
  assert.match(log, /offload(?:ed|ing) [1-9]\d*(?:\/\d+)? .*GPU/i);
  assert.match(log, /n_ctx(?:_per_seq)?\s*=\s*8192/);
  for (const [language, wav] of [["en", english], ["zh", mandarin]]) {
    await request("/speech", { body: { language } });
    const form = new FormData();
    form.append("file", new Blob([fs.readFileSync(wav)], { type: "audio/wav" }), `${language}.wav`);
    const result = await request("/transcribe-only", { form, timeout: 120000 });
    assert.equal(result.language, language);
    assert.match(result.transcript, language === "en" ? /[a-z]{3}/i : /\p{Script=Han}/u);
    console.log(`${language}: ${result.transcript}`);
  }
  console.log("Chat, GPU offload, 8K context, and bilingual transcription passed.");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
JS
