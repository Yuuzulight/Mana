const defaultFs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const https = require("node:https");
const { spawnSync: defaultSpawnSync } = require("node:child_process");
const { FISH_VRAM_MB, detectGpuVramUsageMb, getGpu } = require("./model-management");

const DEFAULT_KOKORO_LANGUAGE_PROFILES = {
  english: { lang: "en-us", speed: 1.12 },
  chinese: { lang: "cmn", speed: 1.08 },
  japanese: { lang: "ja", speed: 1.12 },
  korean: { lang: "ko", speed: 1.08 },
  russian: { lang: "ru", speed: 1.08 },
  german: { lang: "de", speed: 1.08 },
  spanish: { lang: "es", speed: 1.1 },
  malay: { lang: "ms", speed: 1.1 },
};

function postJsonBuffer(urlString, body, timeoutMs = 0) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const transport = url.protocol === "https:" ? https : http;
    const payload = Buffer.from(JSON.stringify(body), "utf8");

    const req = transport.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": payload.length,
        },
        ...(timeoutMs ? { timeout: timeoutMs } : {}),
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const buffer = Buffer.concat(chunks);
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve(buffer);
            return;
          }
          reject(
            new Error(
              `TTS service request failed (${res.statusCode}): ${buffer.toString("utf8")}`,
            ),
          );
        });
      },
    );

    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy(new Error(`TTS service request timed out after ${timeoutMs}ms`));
    });
    req.write(payload);
    req.end();
  });
}

// Qwen3-TTS's languages among detectTtsLanguage's names (the model's
// codec_language_id uses the same lowercase names). Anything else -- Malay --
// goes as "auto" and the model reads it as best it can.
const QWEN3_TTS_LANGUAGES = new Set([
  "english",
  "chinese",
  "japanese",
  "korean",
  "russian",
  "german",
  "spanish",
]);

// GPT-SoVITS's cross-lingual synthesis (same reference voice, different
// target-text language) only covers these languages regardless of version;
// see GPT_SoVITS/text/cleaner.py's language_module_map. Anything else
// detected in the reply text routes to the fallback provider instead of
// wasting a request GPT-SoVITS cannot serve (it would otherwise error or,
// on older releases, silently return empty audio for an unknown code).
const GPT_SOVITS_LANGUAGE_MAP = {
  english: "en",
  japanese: "ja",
  chinese: "zh",
  korean: "ko",
};

// Mana's sentence emotion tags (utils/emotion-tags.js) as hosted Fish S3 Pro
// delivery directions. Neutral gets none; face-only tags get a voice word.
const FISH_EMOTION_DIRECTIONS = {
  happy: "happy",
  excited: "excited",
  surprised: "surprised",
  sad: "sad",
  disappointed: "disappointed",
  angry: "angry",
  disgusted: "disgusted",
  embarrassed: "embarrassed",
  thinking: "thoughtful",
  questioning: "curious",
  wink: "playful",
};

function detectTtsLanguage(text) {
  if (/[\u3040-\u30ff]/.test(text)) {
    return "japanese";
  }
  if (/[\u3400-\u9fff]/.test(text)) {
    return "chinese";
  }
  if (/[\uac00-\ud7af]/.test(text)) {
    return "korean";
  }
  if (/[\u0400-\u04ff]/.test(text)) {
    return "russian";
  }

  const lowerText = text.toLowerCase();
  if (
    /[äöüß]/i.test(text) ||
    /\b(ich|nicht|danke|bitte|guten|hallo)\b/.test(lowerText)
  ) {
    return "german";
  }
  if (
    /[áéíóúñ¿¡]/i.test(text) ||
    /\b(hola|gracias|por favor|buenos|quiero)\b/.test(lowerText)
  ) {
    return "spanish";
  }
  if (
    /\b(saya|awak|kamu|terima kasih|tolong|boleh|tidak|apa khabar)\b/.test(
      lowerText,
    )
  ) {
    return "malay";
  }

  return "english";
}

// #1076: the TTS provider when TTS_PROVIDER isn't set. Fish (S1-mini) needs
// CUDA and ~5 GB of VRAM; without a CUDA GPU, or with less free VRAM than
// that at startup, Kokoro (int8 ONNX on CPU) instead. server.js decides once
// and reports it on /health, and the native launcher starts Fish Speech only
// when that says "fish", so the two can't disagree. An explicit TTS_PROVIDER
// always wins.
// ponytail: free VRAM is read once at startup, so a game holding VRAM right
// then keeps Kokoro for the session, and a backend restart next to an
// already-loaded Fish sees its 5 GB as taken. Set TTS_PROVIDER to pin it.
function resolveTtsProvider(env, { gpu = getGpu, vramUsage = detectGpuVramUsageMb } = {}) {
  if (env.TTS_PROVIDER) return env.TTS_PROVIDER;
  if (env.TTS_BIN) return "cli";
  if (!gpu()?.cuda) return "kokoro";
  const freeMb = vramUsage()?.freeMb;
  return freeMb != null && freeMb < FISH_VRAM_MB ? "kokoro" : "fish";
}

function createTtsRuntime(options = {}) {
  const env = options.env || process.env;
  const fs = options.fs || defaultFs;
  const spawnSync = options.spawnSync || defaultSpawnSync;
  const baseDir = options.baseDir || __dirname;
  const tmpDir = options.tmpDir || path.join(baseDir, "tmp");
  const nowMs =
    options.nowMs || (() => Number(process.hrtime.bigint() / 1000000n));
  const logPerf = options.logPerf || (() => {});
  const postJson = options.postJsonBuffer || postJsonBuffer;
  // Starts Kokoro on demand before it's used (kokoro-runtime.js); a no-op
  // unless server.js wires it in.
  const ensureKokoro = options.ensureKokoro || (async () => {});
  const useKokoro = options.useKokoro || (fn => fn());
  // #914: the active character's Qwen3-TTS voice ({ refAudio, refText }),
  // or null for the service's own (Mana's).
  const getVoice = options.getVoice || (() => null);
  const postFish =
    options.postFishTtsBuffer ||
    ((text, timeoutMs) => postFishTtsBuffer(text, timeoutMs));

  const ttsBin = env.TTS_BIN || null;
  const ttsModel = env.TTS_MODEL || null;
  const ttsArgsJson = env.TTS_ARGS_JSON || null;
  const ttsVoice = env.TTS_VOICE || null;
  const ttsSpeaker = env.TTS_SPEAKER || null;
  const kokoroTtsUrl = env.KOKORO_TTS_URL || "http://127.0.0.1:5011";
  const fishTtsUrl = env.FISH_TTS_URL || "http://127.0.0.1:8080";
  const fishHosted = new URL(fishTtsUrl).origin === "https://api.fish.audio";
  const fishHostedModel = env.FISH_TTS_MODEL || "s3-pro-free";
  // S1-mini can slow to a crawl (not fail outright) when the GPU is under
  // contention (e.g. a game holding VRAM) -- without a timeout, a slow
  // response never trips the fallback-to-Kokoro logic below, it just hangs.
  const fishTtsTimeoutMs = Number(env.FISH_TTS_TIMEOUT_MS || 20000);
  const fishTtsApiKey = env.FISH_TTS_API_KEY || null;
  const fishTtsReferenceId = env.FISH_TTS_REFERENCE_ID || null;
  // Zero-shot in-context voice cloning: pass a reference clip's raw audio
  // (base64-encoded) and its exact transcript with every request, per
  // fish_speech's ServeReferenceAudio schema. Takes priority over
  // FISH_TTS_REFERENCE_ID (a server-side pre-registered voice) when set.
  const fishTtsRefAudio = env.FISH_TTS_REF_AUDIO || "";
  const fishTtsRefText = env.FISH_TTS_REF_TEXT || "";
  const fishTtsFormat = env.FISH_TTS_FORMAT || "wav";
  const fishTtsLatency = env.FISH_TTS_LATENCY || "normal";
  const fishTtsMaxNewTokens = Number(env.FISH_TTS_MAX_NEW_TOKENS || 1024);
  const fishTtsChunkLength = Number(env.FISH_TTS_CHUNK_LENGTH || 300);
  const fishTtsTopP = Number(env.FISH_TTS_TOP_P || 0.8);
  const fishTtsRepetitionPenalty = Number(
    env.FISH_TTS_REPETITION_PENALTY || 1.1,
  );
  const fishTtsTemperature = Number(env.FISH_TTS_TEMPERATURE || 0.8);
  // Fish/S1-mini is the default voice. No fallback by default (user
  // decision): Kokoro only runs while it's needed -- gaming, or setups that
  // opt in with FISH_TTS_FALLBACK_PROVIDER=kokoro / TTS_PROVIDER=kokoro --
  // so a Fish failure surfaces instead of switching to a different voice.
  const fishTtsFallbackProvider = env.FISH_TTS_FALLBACK_PROVIDER || "none";
  const kokoroTtsFallbackProvider = env.KOKORO_TTS_FALLBACK_PROVIDER || "none";
  // Trial voice provider: GPT-SoVITS (see docs/gpt_sovits_setup.md). Not the
  // default; opt in with TTS_PROVIDER=gpt_sovits.
  const gptSovitsTtsUrl = env.GPT_SOVITS_TTS_URL || "http://127.0.0.1:9880";
  const gptSovitsRefAudio = env.GPT_SOVITS_REF_AUDIO || "";
  const gptSovitsPromptText = env.GPT_SOVITS_PROMPT_TEXT || "";
  const gptSovitsPromptLang = env.GPT_SOVITS_PROMPT_LANG || "en";
  const gptSovitsFallbackProvider =
    env.GPT_SOVITS_TTS_FALLBACK_PROVIDER || "kokoro";
  // Qwen3-TTS voice (tools/qwen3tts_service.py, docs/qwen3_tts.md); opt in
  // with TTS_PROVIDER=qwen3tts. It stays loaded while gaming too, and like
  // Fish has no fallback by default (Kokoro is left out): a failure shows
  // the reply as text and surfaces the error.
  const qwen3TtsUrl = env.QWEN3_TTS_URL || "http://127.0.0.1:5012";
  const qwen3TtsFallbackProvider =
    env.QWEN3_TTS_FALLBACK_PROVIDER || "none";
  // CosyVoice3 voice (tools/cosyvoice3_service.py, docs/cosyvoice3_tts.md);
  // opt in with TTS_PROVIDER=cosyvoice3. Like Qwen3-TTS it has no fallback by
  // default, so a failure shows instead of switching to a different voice.
  const cosyvoice3TtsUrl = env.COSYVOICE3_TTS_URL || "http://127.0.0.1:5013";
  const cosyvoice3TtsFallbackProvider =
    env.COSYVOICE3_TTS_FALLBACK_PROVIDER || "none";
  // server.js passes resolveTtsProvider()'s startup decision (#1076).
  const ttsProvider = options.ttsProvider || env.TTS_PROVIDER || (ttsBin ? "cli" : "fish");
  // Manual runtime override (e.g. "use Kokoro while gaming"), set via
  // setProviderOverride(); null means "use ttsProvider as configured".
  let providerOverride = null;
  // Last device we asked Fish Speech to swap to, so the gaming-detection
  // hook (called on every synthesizeReply) doesn't refire the same swap
  // request every turn -- swaps take 30-100s+ under GPU contention.
  let fishDeviceSwapTarget = null;
  let fishDeviceSwapInFlight = null;
  const fishDeviceSwapTimeoutMs = Number(
    env.FISH_DEVICE_SWAP_TIMEOUT_MS || 3 * 60 * 1000,
  );
  const kokoroManaVoice = env.KOKORO_MANA_VOICE || "jf_nezumi";
  // Pitch lift for a brighter, younger voice; the Kokoro service compensates
  // tempo so speech speed is unaffected. 1.0 disables.
  const kokoroManaPitch = Number(env.KOKORO_MANA_PITCH || 1.05);
  const kokoroLanguageProfiles =
    options.kokoroLanguageProfiles || DEFAULT_KOKORO_LANGUAGE_PROFILES;
  const pronunciationLexiconStore = options.pronunciationLexiconStore || null;

  function makeTmpPath(prefix, ext) {
    const unique = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    return path.join(tmpDir, `${prefix}-${unique}.${ext}`);
  }

  function parseTtsArgsTemplate() {
    if (!ttsArgsJson) {
      return ["-m", "{model}", "-p", "{text}", "-o", "{output}"];
    }

    let parsed;
    try {
      parsed = JSON.parse(ttsArgsJson);
    } catch (error) {
      throw new Error("TTS_ARGS_JSON must be valid JSON");
    }

    if (
      !Array.isArray(parsed) ||
      parsed.some((part) => typeof part !== "string")
    ) {
      throw new Error("TTS_ARGS_JSON must be a JSON array of strings");
    }

    return parsed;
  }

  function buildTtsArgs(text, outputPath) {
    if (!ttsBin) {
      throw new Error("TTS_BIN not configured");
    }

    const template = parseTtsArgsTemplate();
    const values = {
      "{text}": text,
      "{output}": outputPath,
      "{model}": ttsModel || "",
      "{voice}": ttsVoice || "",
      "{speaker}": ttsSpeaker || "",
    };

    for (const placeholder of ["{model}", "{voice}", "{speaker}"]) {
      const needsValue = template.includes(placeholder);
      if (needsValue && !values[placeholder]) {
        throw new Error(
          `${placeholder.slice(1, -1).toUpperCase()} not configured`,
        );
      }
    }

    return template.map((part) => values[part] ?? part);
  }

  function runTts(text) {
    if (!text) {
      throw new Error("No text provided for synthesis");
    }

    const outputPath = makeTmpPath("tts", "wav");
    const args = buildTtsArgs(text, outputPath);
    console.log("Running TTS:", ttsBin, args.join(" "));

    const result = spawnSync(ttsBin, args, {
      encoding: "utf8",
      // Issue #388: runs on every spoken reply -- the most visible place
      // for a console flash.
      windowsHide: true,
      maxBuffer: 50 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      console.error("tts stderr:", result.stderr);
      throw new Error("tts failed: " + result.stderr);
    }
    if (!fs.existsSync(outputPath)) {
      throw new Error("tts did not produce an output file");
    }

    const audio = fs.readFileSync(outputPath);
    try {
      fs.unlinkSync(outputPath);
    } catch (error) {}

    return audio;
  }

  let fishTtsRefAudioBase64Cache = null;
  let fishTtsRefAudioBase64CachePath = null;

  function loadFishTtsRefAudioBase64() {
    if (fishTtsRefAudioBase64CachePath !== fishTtsRefAudio) {
      fishTtsRefAudioBase64Cache = fs
        .readFileSync(fishTtsRefAudio)
        .toString("base64");
      fishTtsRefAudioBase64CachePath = fishTtsRefAudio;
    }
    return fishTtsRefAudioBase64Cache;
  }

  function buildFishTtsRequest(text) {
    if (fishHosted) {
      if (!fishTtsReferenceId) throw new Error("Set FISH_TTS_REFERENCE_ID to the saved Fish Audio voice ID");
      // Use the hosted model's defaults, matching the saved-voice API test.
      return { text, format: fishTtsFormat, reference_id: fishTtsReferenceId };
    }
    const request = {
      text,
      format: fishTtsFormat,
      latency: fishTtsLatency,
      max_new_tokens: fishTtsMaxNewTokens,
      chunk_length: fishTtsChunkLength,
      top_p: fishTtsTopP,
      repetition_penalty: fishTtsRepetitionPenalty,
      temperature: fishTtsTemperature,
    };

    if (fishTtsRefAudio || fishTtsRefText) {
      if (!fishTtsRefAudio || !fishTtsRefText) {
        throw new Error(
          "FISH_TTS_REF_AUDIO and FISH_TTS_REF_TEXT must both be set together; see docs/fish_speech_tts.md",
        );
      }
      request.references = [
        { audio: loadFishTtsRefAudioBase64(), text: fishTtsRefText },
      ];
    } else if (fishTtsReferenceId) {
      request.reference_id = fishTtsReferenceId;
    }

    return request;
  }

  function postFishTtsBuffer(text, timeoutMs = fishTtsTimeoutMs) {
    return new Promise((resolve, reject) => {
      const url = new URL("/v1/tts", fishTtsUrl);
      const transport = url.protocol === "https:" ? https : http;
      const payload = Buffer.from(
        JSON.stringify(buildFishTtsRequest(text)),
        "utf8",
      );
      const headers = {
        "Content-Type": "application/json",
        "Content-Length": payload.length,
      };
      if (fishHosted) headers.model = fishHostedModel;

      if (fishTtsApiKey) {
        headers.Authorization = `Bearer ${fishTtsApiKey}`;
      }

      const req = transport.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: `${url.pathname}${url.search}`,
          method: "POST",
          headers,
          timeout: timeoutMs,
        },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => {
            const buffer = Buffer.concat(chunks);
            if (
              res.statusCode &&
              res.statusCode >= 200 &&
              res.statusCode < 300
            ) {
              if (fishHosted && buffer.length >= 44 &&
                  buffer.toString("ascii", 0, 4) === "RIFF" &&
                  buffer.toString("ascii", 8, 12) === "WAVE") {
                // Fish Audio can send placeholder sizes for a WAV stream.
                // This request buffers the complete file, so finalize its sizes
                // before passing it to the desktop's seekable WAV reader.
                for (let offset = 12; offset + 8 <= buffer.length;) {
                  const size = buffer.readUInt32LE(offset + 4);
                  if (buffer.toString("ascii", offset, offset + 4) === "data") {
                    if (size === 0xffffff00) {
                      buffer.writeUInt32LE(buffer.length - 8, 4);
                      buffer.writeUInt32LE(buffer.length - offset - 8, offset + 4);
                    }
                    break;
                  }
                  offset += 8 + size + (size % 2);
                }
              }
              resolve(buffer);
              return;
            }
            reject(
              new Error(
                `Fish Speech request failed (${res.statusCode}): ${buffer.toString("utf8")}`,
              ),
            );
          });
        },
      );

      req.on("error", reject);
      req.on("timeout", () => {
        req.destroy(
          new Error(`Fish Speech request timed out after ${timeoutMs}ms`),
        );
      });
      req.write(payload);
      req.end();
    });
  }

  // Issue #215: torch.compile (issue #213) makes the *first* real generate()
  // call after each Fish Speech (re)start take ~4 minutes (a one-time
  // compile trace), not the usual ~1-3s. Without a proactive warmup, that
  // first call would be whatever the user's first real chat message
  // triggers -- and it would blow straight through fishTtsTimeoutMs
  // (20s default), silently falling back to Kokoro for that one reply
  // rather than actually waiting out the compile. This fires one
  // throwaway synthesis at startup instead, on its own much longer
  // timeout, so the compile trace happens before any user is waiting on
  // it. Best-effort: a failure here just means the first real reply pays
  // the compile cost (or times out) like it would have anyway.
  let fishWarmupStatus = "idle";
  const fishTtsWarmupTimeoutMs = Number(
    env.FISH_TTS_WARMUP_TIMEOUT_MS || 5 * 60 * 1000,
  );

  function getFishWarmupStatus() {
    return fishWarmupStatus;
  }

  async function warmupFishTts() {
    if (ttsProvider !== "fish") {
      fishWarmupStatus = "skipped";
      return fishWarmupStatus;
    }
    fishWarmupStatus = "warming";
    try {
      await postFish("Warming up.", fishTtsWarmupTimeoutMs);
      fishWarmupStatus = "ready";
    } catch (e) {
      fishWarmupStatus = "failed";
    }
    return fishWarmupStatus;
  }

  // Parks Fish Speech's weights in system RAM (target "cpu") while a game
  // holds the GPU, or pulls them back (target "cuda") once it closes -- see
  // fish-speech's POST /admin/device. Call this fire-and-forget: a swap
  // takes 30-100s+ under contention, and awaiting it would make whatever
  // reply triggered the check as slow as the thing it's avoiding. Skips the
  // request entirely if we already asked for this target.
  function swapFishDevice(target) {
    if (fishHosted) return Promise.resolve();
    if (fishDeviceSwapTarget === target) {
      return fishDeviceSwapInFlight || Promise.resolve();
    }
    fishDeviceSwapTarget = target;

    const url = new URL("/admin/device", fishTtsUrl);
    url.searchParams.set("target", target);
    const transport = url.protocol === "https:" ? https : http;

    const coordinator = options.resourceCoordinator;
    const previous = fishDeviceSwapInFlight;
    fishDeviceSwapInFlight = (async () => {
      await previous?.catch(() => {});
      const lease = await coordinator?.acquire({ owner: `Fish voice device transfer: ${target}`, priority: 0,
        estimate: { ramMb: target === 'cpu' ? FISH_VRAM_MB : 0, vramMb: target === 'cuda' ? FISH_VRAM_MB : 0 } });
      let success = false;
      try { await new Promise((resolve, reject) => {
      const req = transport.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: `${url.pathname}${url.search}`,
          method: "POST",
          timeout: fishDeviceSwapTimeoutMs,
        },
        (res) => {
          res.on("data", () => {});
          res.on("end", () => {
            if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
              resolve();
            } else {
              reject(new Error(`Fish device swap failed (${res.statusCode})`));
            }
          });
        },
      );
      req.on("error", reject);
      req.on("timeout", () => {
        req.destroy(
          new Error(`Fish device swap timed out after ${fishDeviceSwapTimeoutMs}ms`),
        );
      });
      req.end();
    }); success = true;
    } finally {
      try { if (lease) options.finishFishResourceTransfer?.(lease, target, success); }
      finally { lease?.release(); }
    }
    })().catch((error) => {
      // Let the next check retry instead of getting stuck on a failed target.
      fishDeviceSwapTarget = null;
      throw error;
    });

    return fishDeviceSwapInFlight;
  }

  function pickKokoroLanguageProfile(text) {
    const language = detectTtsLanguage(text);
    return {
      voice: kokoroManaVoice,
      pitch: kokoroManaPitch,
      ...(kokoroLanguageProfiles[language] || kokoroLanguageProfiles.english),
    };
  }

  // Returns a GPT-SoVITS text_lang code for this text, or null when the
  // detected language isn't one GPT-SoVITS can synthesize (see
  // GPT_SOVITS_LANGUAGE_MAP). GPT_SOVITS_TEXT_LANG forces a fixed code for
  // every request, skipping detection entirely.
  function pickGptSovitsTextLang(text) {
    if (env.GPT_SOVITS_TEXT_LANG) {
      return env.GPT_SOVITS_TEXT_LANG;
    }
    const language = detectTtsLanguage(text);
    return GPT_SOVITS_LANGUAGE_MAP[language] || null;
  }

  function pickQwen3TtsLanguage(text) {
    const language = detectTtsLanguage(text);
    return QWEN3_TTS_LANGUAGES.has(language) ? language : "auto";
  }

  function estimateWordTimings(text, avgMsPerWord = 120) {
    const words = String(text || "")
      .split(/\s+/)
      .filter(Boolean);
    const out = [];
    let t = 0;
    for (const w of words) {
      const start = t;
      const dur = avgMsPerWord;
      const end = start + dur;
      out.push({ word: w, startMs: start, endMs: end });
      t = end;
    }
    return out;
  }

  async function synthesizeWithConfiguredProvider(provider, text, emotion) {
    // Returns { audio: Buffer, timings: [{word,startMs,endMs}] }
    let audio = null;
    if (provider === "fish") {
      const startedAt = nowMs();
      // Hosted S3 Pro reads a leading [direction] as delivery, not words, so
      // the same voice changes emotion per sentence. Timings use the bare text.
      const direction = fishHosted && Object.hasOwn(FISH_EMOTION_DIRECTIONS, emotion)
        && FISH_EMOTION_DIRECTIONS[emotion];
      audio = await postFish(direction ? `[${direction}] ${text}` : text);
      logPerf("tts fish", startedAt);
    } else if (provider === "kokoro") {
      await ensureKokoro();
      const startedAt = nowMs();
      const kokoroProfile = pickKokoroLanguageProfile(text);
      audio = await useKokoro(() => postJson(`${kokoroTtsUrl}/synthesize`, {
        text,
        ...kokoroProfile,
      }));
      logPerf("tts kokoro", startedAt);
    } else if (provider === "gpt_sovits") {
      if (!gptSovitsRefAudio || !gptSovitsPromptText) {
        throw new Error(
          "GPT_SOVITS_REF_AUDIO and GPT_SOVITS_PROMPT_TEXT must be set; see docs/gpt_sovits_setup.md",
        );
      }
      const textLang = pickGptSovitsTextLang(text);
      if (!textLang) {
        throw new Error(
          `GPT-SoVITS cannot speak the detected language of this text (supports English, Chinese, Japanese, Korean); see docs/gpt_sovits_setup.md`,
        );
      }
      const startedAt = nowMs();
      audio = await postJson(`${gptSovitsTtsUrl}/tts`, {
        text,
        text_lang: textLang,
        ref_audio_path: gptSovitsRefAudio,
        prompt_text: gptSovitsPromptText,
        prompt_lang: gptSovitsPromptLang,
        text_split_method: "cut5",
        batch_size: 1,
        media_type: "wav",
      });
      logPerf("tts gpt_sovits", startedAt);
    } else if (provider === "qwen3tts") {
      const startedAt = nowMs();
      // A short sentence takes ~1 s; the timeout only stops a wedged service
      // (e.g. GPU contention) from hanging the reply instead of falling back.
      const voice = getVoice();
      audio = await postJson(
        `${qwen3TtsUrl}/synthesize`,
        // #909: the service turns the emotion tag into her speaking rate.
        {
          text,
          language: pickQwen3TtsLanguage(text),
          ...(emotion ? { emotion } : {}),
          ...(voice ? { ref_audio: voice.refAudio, ref_text: voice.refText } : {}),
        },
        20000,
      );
      logPerf("tts qwen3tts", startedAt);
    } else if (provider === "cosyvoice3") {
      const startedAt = nowMs();
      // Slower than Qwen3-TTS (~0.5x real time): the timeout only stops a
      // wedged service from hanging the reply.
      const voice = getVoice();
      audio = await postJson(
        `${cosyvoice3TtsUrl}/synthesize`,
        {
          text,
          language: pickQwen3TtsLanguage(text),
          ...(emotion ? { emotion } : {}),
          ...(voice ? { ref_audio: voice.refAudio, ref_text: voice.refText } : {}),
        },
        30000,
      );
      logPerf("tts cosyvoice3", startedAt);
    } else if (provider === "cli") {
      audio = runTts(text);
    } else {
      throw new Error(`TTS provider not configured: ${provider}`);
    }

    // Try to extract precise timings if the provider returned metadata in a custom wrapper
    // (future: providers that return {audio, timings} will be supported).
    // For now, provide an estimated timing map per word.
    const timings = estimateWordTimings(text, 120);
    return { audio: Buffer.from(audio), timings };
  }

  function normalizeReply(text) {
    if (!text) {
      throw new Error("No text provided for synthesis");
    }

    // Emojis and kaomojis are spoken as short words ("smile") instead of
    // Unicode names ("smiling face with smiling eyes").
    try {
      const { normalizeSpeechText } = require("./utils/speech-text");
      const lexiconEntries = pronunciationLexiconStore ? pronunciationLexiconStore.listWords() : undefined;
      const normalized = normalizeSpeechText(text, lexiconEntries);
      if (normalized) {
        text = normalized;
      }
    } catch (e) {
      // Never let speech normalization break synthesis.
    }

    return text;
  }

  async function openFishStream(text, signal) {
    if ((providerOverride || ttsProvider) !== "fish" || fishHosted ||
        fishTtsFormat !== "wav" || env.FISH_TTS_STREAMING === "0" || options.postFishTtsBuffer) return null;
    const timeout = AbortSignal.timeout(fishTtsTimeoutMs);
    try {
      const response = await fetch(new URL("/v1/mana-stream", fishTtsUrl), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(fishTtsApiKey ? { Authorization: `Bearer ${fishTtsApiKey}` } : {}),
        },
        body: JSON.stringify(buildFishTtsRequest(normalizeReply(text))),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      const sampleRate = Number(response.headers.get("x-mana-sample-rate"));
      if (response.ok && response.body && response.headers.get("content-type") === "audio/pcm" &&
          Number.isInteger(sampleRate) && sampleRate >= 8000 && sampleRate <= 96000) {
        return { body: response.body, sampleRate };
      }
      await response.body?.cancel();
    } catch (error) {
      if (signal?.aborted) throw error;
    }
    return null;
  }

  async function synthesizeReply(text, emotion) {
    text = normalizeReply(text);
    // A manual override (e.g. "use Kokoro while gaming") wins over the
    // configured provider until it's cleared.
    const activeProvider = providerOverride || ttsProvider;

    if (activeProvider === "fish") {
      try {
        const res = await synthesizeWithConfiguredProvider("fish", text, emotion);
        return res.audio;
      } catch (error) {
        if (fishTtsFallbackProvider === "none") {
          throw error;
        }

        console.warn(
          `Fish Speech TTS failed, falling back to ${fishTtsFallbackProvider}: ${error.message}`,
        );
        const res = await synthesizeWithConfiguredProvider(
          fishTtsFallbackProvider,
          text,
          emotion,
        );
        return res.audio;
      }
    }

    if (activeProvider === "kokoro") {
      try {
        const res = await synthesizeWithConfiguredProvider("kokoro", text);
        return res.audio;
      } catch (error) {
        if (kokoroTtsFallbackProvider === "none") {
          throw error;
        }

        console.warn(
          `Kokoro TTS failed, falling back to ${kokoroTtsFallbackProvider}: ${error.message}`,
        );
        const res = await synthesizeWithConfiguredProvider(
          kokoroTtsFallbackProvider,
          text,
        );
        return res.audio;
      }
    }

    if (activeProvider === "gpt_sovits") {
      try {
        const res = await synthesizeWithConfiguredProvider("gpt_sovits", text);
        return res.audio;
      } catch (error) {
        if (gptSovitsFallbackProvider === "none") {
          throw error;
        }
        console.warn(
          `GPT-SoVITS TTS failed, falling back to ${gptSovitsFallbackProvider}: ${error.message}`,
        );
        const res = await synthesizeWithConfiguredProvider(
          gptSovitsFallbackProvider,
          text,
        );
        return res.audio;
      }
    }

    // The two local cloning voices: same shape, each with its own fallback.
    const localVoice = {
      qwen3tts: ["Qwen3-TTS", qwen3TtsFallbackProvider],
      cosyvoice3: ["CosyVoice3", cosyvoice3TtsFallbackProvider],
    }[activeProvider];
    if (localVoice) {
      const [label, fallbackProvider] = localVoice;
      try {
        const res = await synthesizeWithConfiguredProvider(activeProvider, text, emotion);
        return res.audio;
      } catch (error) {
        if (fallbackProvider === "none") {
          throw error;
        }
        console.warn(
          `${label} failed, falling back to ${fallbackProvider}: ${error.message}`,
        );
        const res = await synthesizeWithConfiguredProvider(
          fallbackProvider,
          text,
        );
        return res.audio;
      }
    }

    if (activeProvider === "cli") {
      const res = await synthesizeWithConfiguredProvider("cli", text);
      return res.audio;
    }

    throw new Error("TTS not configured");
  }

  return {
    buildFishTtsRequest,
    buildTtsArgs,
    detectTtsLanguage,
    pickGptSovitsTextLang,
    pickKokoroLanguageProfile,
    pickQwen3TtsLanguage,
    runTts,
    synthesizeReply,
    openFishStream,
    synthesizeWithConfiguredProvider,
    ttsProvider,
    fishHosted,
    getProviderOverride: () => providerOverride,
    setProviderOverride: (provider) => {
      providerOverride = provider || null;
      // Start Kokoro as soon as it's switched to (e.g. a game was detected)
      // so its first reply doesn't wait for the model load on its own. Any
      // failure resurfaces from the synthesis that follows.
      if (providerOverride === "kokoro") ensureKokoro().catch(() => {});
    },
    swapFishDevice,
    warmupFishTts,
    getFishWarmupStatus,
    urls: {
      fishTtsUrl,
      kokoroTtsUrl,
      gptSovitsTtsUrl,
    },
  };
}

module.exports = {
  DEFAULT_KOKORO_LANGUAGE_PROFILES,
  GPT_SOVITS_LANGUAGE_MAP,
  createTtsRuntime,
  detectTtsLanguage,
  postJsonBuffer,
  resolveTtsProvider,
};
