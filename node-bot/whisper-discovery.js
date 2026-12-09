// Auto-detects the local whisper.cpp binary and model, the same way
// model-management.js/local-ai.js already auto-detect the llama binary and
// GGUF model -- WHISPER_BIN had its own inline candidate list in server.js,
// but WHISPER_MODEL had no auto-detection at all (a hard "set the env var
// or transcription is unavailable" requirement). Extracted into its own
// module so both server.js (the actual whisper-cli invocation) and
// doctor.js (status reporting) share one source of truth instead of
// server.js's fallback and doctor.js's "configured?" check silently
// disagreeing (see issue #123).
const path = require("node:path");
const { collectFilesRecursively } = require("./ai/local-ai");
const { findManagedWhisperBin } = require("./whisper-builds");
const { backendToolsDir } = require("./utils/backend-paths");
const { resolveBinaryName } = require("./utils/platform-adapter");

function findWhisperBin(options = {}) {
  const env = options.env || process.env;
  const fs = options.fs || require("node:fs");
  const platform = options.platform || process.platform;
  const toolsDir =
    options.toolsDir || path.join(backendToolsDir(env), "whisper");

  const candidates = [];
  if (env.WHISPER_BIN) {
    candidates.push(env.WHISPER_BIN);
  }
  const whisperCli = resolveBinaryName("whisper-cli", platform);
  const whisperMain = resolveBinaryName("main", platform);
  candidates.push(
    findManagedWhisperBin(toolsDir, platform, fs),
    path.join(toolsDir, "Release", whisperCli),
    path.join(toolsDir, whisperCli),
    path.join(toolsDir, whisperMain),
  );

  return candidates.find((candidate) => candidate && fs.existsSync(candidate)) || null;
}

// whisper.cpp's own convention (ggml-<size>[.<lang>].bin, e.g.
// ggml-base.en.bin) -- preferred over an arbitrary first-match so the
// choice is deterministic and favors a reasonable default (per
// docs/quick_start_windows.md: base/small over tiny for accuracy) when more
// than one is present. Falls through to "first .bin found" for a model
// that doesn't follow the naming convention rather than finding nothing.
const PREFERRED_NAME_ORDER = [
  "ggml-base.en.bin",
  "ggml-base.bin",
  "ggml-small.en.bin",
  "ggml-small.bin",
  "ggml-tiny.en.bin",
  "ggml-tiny.bin",
  "ggml-medium.en.bin",
  "ggml-medium.bin",
  "ggml-large.bin",
  "ggml-large-v3-turbo.bin",
];

// Issue #4: a friendlier knob than hunting down a raw ggml-*.bin path --
// set WHISPER_MODEL_PROFILE=tiny|base|small|medium to prefer that size
// tier's files over PREFERRED_NAME_ORDER's own default (base > small >
// tiny > medium), without needing every tier's file to actually be
// present. Falls through to the normal PREFERRED_NAME_ORDER/first-found
// behavior for any tier whose files aren't there, so an unrecognized or
// unmet profile never means "no model" when one exists.
const WHISPER_MODEL_PROFILES = {
  tiny: ["ggml-tiny.en.bin", "ggml-tiny.bin"],
  base: ["ggml-base.en.bin", "ggml-base.bin"],
  small: ["ggml-small.en.bin", "ggml-small.bin"],
  medium: ["ggml-medium.en.bin", "ggml-medium.bin"],
  // #429: large-v3-turbo is a pruned-decoder variant of large-v3 (32->4
  // decoder layers), ~7x faster with a modest accuracy tradeoff. No
  // English-only ("*.en.bin") variant exists for any large-tier Whisper
  // model in the official whisper.cpp/OpenAI releases, unlike the
  // smaller tiers above. #933: the quantized files transcribed the same in
  // less VRAM; q5_0 is the one docs/quick_start_windows.md recommends.
  turbo: ["ggml-large-v3-turbo.bin", "ggml-large-v3-turbo-q8_0.bin", "ggml-large-v3-turbo-q5_0.bin"],
};

// ggml-base.en.bin, ggml-small.en-q5_1.bin: English-only models. They
// can't transcribe or auto-detect any other language.
function isEnglishOnlyWhisperModel(file) {
  return /\.en[.-]/i.test(path.basename(String(file || "")));
}

// options.language: the spoken language whisper is run with ("en", "auto",
// "ja", ...). Anything but English prefers multilingual models, since an
// .en model would quietly transcribe everything as English.
function findWhisperModel(options = {}) {
  const env = options.env || process.env;
  const fs = options.fs || require("node:fs");
  const toolsDir =
    options.toolsDir || path.join(backendToolsDir(env), "whisper");

  // Same "explicit path if it actually exists, otherwise fall through to
  // auto-detection" behavior as findWhisperBin -- a stale/wrong
  // WHISPER_MODEL shouldn't hide a perfectly good auto-detected model that
  // exists right there under toolsDir.
  if (env.WHISPER_MODEL && fs.existsSync(env.WHISPER_MODEL)) {
    return env.WHISPER_MODEL;
  }

  const collect = options.collectFilesRecursively || collectFilesRecursively;
  const found = collect(toolsDir, (fullPath) => {
    const parts = path.relative(toolsDir, fullPath).split(path.sep);
    return !parts.some((part) => part === ".builds" || part === ".staging" || part.startsWith(".install-")) &&
      fullPath.toLowerCase().endsWith(".bin");
  });
  if (!found.length) {
    return null;
  }

  const multilingual = (options.language || env.WHISPER_LANGUAGE || "en") !== "en";
  // Stable sort: .en models last, the order otherwise kept.
  const englishLast = (list) =>
    multilingual ? [...list].sort((a, b) => isEnglishOnlyWhisperModel(a) - isEnglishOnlyWhisperModel(b)) : list;
  const profile = WHISPER_MODEL_PROFILES[String(env.WHISPER_MODEL_PROFILE || "").toLowerCase()];
  const nameOrder = englishLast(profile ? [...profile, ...PREFERRED_NAME_ORDER] : PREFERRED_NAME_ORDER);

  for (const preferredName of nameOrder) {
    const match = found.find(
      (fullPath) => path.basename(fullPath).toLowerCase() === preferredName,
    );
    if (match) {
      return match;
    }
  }
  return englishLast(found)[0];
}

// NVIDIA Parakeet (ggml-org/parakeet-GGUF port): same tools/whisper build,
// same directory, an alternate ASR engine -- faster and slightly more
// accurate than Whisper on English/European languages, at the cost of
// Whisper's much broader language coverage. Opt in with STT_PROVIDER=parakeet.
function findParakeetBin(options = {}) {
  const env = options.env || process.env;
  const fs = options.fs || require("node:fs");
  const toolsDir =
    options.toolsDir || path.join(backendToolsDir(env), "whisper");

  const candidates = [];
  if (env.PARAKEET_BIN) {
    candidates.push(env.PARAKEET_BIN);
  }
  const managed = findManagedWhisperBin(toolsDir, "win32", fs);
  candidates.push(
    managed && path.join(path.dirname(managed), "parakeet-cli.exe"),
    path.join(toolsDir, "Release", "parakeet-cli.exe"),
    path.join(toolsDir, "parakeet-cli.exe"),
  );

  return candidates.find((candidate) => candidate && fs.existsSync(candidate)) || null;
}

function findParakeetModel(options = {}) {
  const env = options.env || process.env;
  const fs = options.fs || require("node:fs");
  const toolsDir =
    options.toolsDir || path.join(backendToolsDir(env), "whisper");

  if (env.PARAKEET_MODEL && fs.existsSync(env.PARAKEET_MODEL)) {
    return env.PARAKEET_MODEL;
  }

  const collect = options.collectFilesRecursively || collectFilesRecursively;
  const found = collect(toolsDir, (fullPath) =>
    path.basename(fullPath).toLowerCase().startsWith("ggml-parakeet") &&
    fullPath.toLowerCase().endsWith(".bin"),
  );
  if (!found.length) {
    return null;
  }
  // f16 over q4/q8 by default -- accuracy over footprint, same reasoning as
  // PREFERRED_NAME_ORDER above preferring base over tiny for Whisper.
  const preferredOrder = ["f16", "q8_0", "f32", "q4_k", "q4_0"];
  const rank = (fullPath) => {
    const name = path.basename(fullPath).toLowerCase();
    const index = preferredOrder.findIndex((token) => name.includes(token));
    return index === -1 ? preferredOrder.length : index;
  };
  return [...found].sort((a, b) => rank(a) - rank(b))[0];
}

module.exports = {
  findWhisperBin,
  findWhisperModel,
  isEnglishOnlyWhisperModel,
  WHISPER_MODEL_PROFILES,
  findParakeetBin,
  findParakeetModel,
};
