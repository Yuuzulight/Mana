const assert = require("node:assert/strict");
const test = require("node:test");
const http = require("node:http");

const {
  createTtsRuntime,
  detectTtsLanguage,
  postJsonBuffer,
  resolveTtsProvider,
} = require("../tts-runtime");

test("tts runtime builds CLI args from configured placeholders", () => {
  const runtime = createTtsRuntime({
    env: {
      TTS_BIN: "tts.exe",
      TTS_MODEL: "model.bin",
      TTS_VOICE: "mana",
      TTS_ARGS_JSON: JSON.stringify([
        "--model",
        "{model}",
        "--voice",
        "{voice}",
        "--text",
        "{text}",
        "--out",
        "{output}",
      ]),
    },
  });

  assert.deepEqual(runtime.buildTtsArgs("hello", "out.wav"), [
    "--model",
    "model.bin",
    "--voice",
    "mana",
    "--text",
    "hello",
    "--out",
    "out.wav",
  ]);
});

test("tts runtime detects multilingual Kokoro profiles", () => {
  const runtime = createTtsRuntime({
    env: {
      KOKORO_MANA_VOICE: "jf_test",
    },
  });

  assert.equal(detectTtsLanguage("こんにちは"), "japanese");
  assert.equal(detectTtsLanguage("hola gracias"), "spanish");
  assert.deepEqual(runtime.pickKokoroLanguageProfile("hola gracias"), {
    voice: "jf_test",
    pitch: 1.05,
    lang: "es",
    speed: 1.1,
  });
});

test("tts runtime builds Fish Speech requests with optional reference id", () => {
  const runtime = createTtsRuntime({
    env: {
      FISH_TTS_REFERENCE_ID: "voice-1",
      FISH_TTS_FORMAT: "wav",
      FISH_TTS_LATENCY: "balanced",
      FISH_TTS_MAX_NEW_TOKENS: "64",
      FISH_TTS_CHUNK_LENGTH: "120",
      FISH_TTS_TOP_P: "0.7",
      FISH_TTS_REPETITION_PENALTY: "1.2",
      FISH_TTS_TEMPERATURE: "0.5",
    },
  });

  assert.deepEqual(runtime.buildFishTtsRequest("hello"), {
    text: "hello",
    format: "wav",
    latency: "balanced",
    max_new_tokens: 64,
    chunk_length: 120,
    top_p: 0.7,
    repetition_penalty: 1.2,
    temperature: 0.5,
    reference_id: "voice-1",
  });
});

test("tts runtime builds Fish Speech requests with inline reference audio", () => {
  let readCalls = 0;
  const fakeFs = {
    readFileSync: (filePath) => {
      readCalls += 1;
      assert.equal(filePath, "tts-service/references/mana-mitsuki.wav");
      return Buffer.from("fake-wav-bytes");
    },
  };
  const runtime = createTtsRuntime({
    fs: fakeFs,
    env: {
      FISH_TTS_REF_AUDIO: "tts-service/references/mana-mitsuki.wav",
      FISH_TTS_REF_TEXT: "In a quiet village where the sky brushes the fields.",
      FISH_TTS_REFERENCE_ID: "should-be-ignored",
    },
  });

  const request = runtime.buildFishTtsRequest("hello");

  assert.equal(request.reference_id, undefined);
  assert.deepEqual(request.references, [
    {
      audio: Buffer.from("fake-wav-bytes").toString("base64"),
      text: "In a quiet village where the sky brushes the fields.",
    },
  ]);

  // A second call should reuse the cached base64 instead of re-reading the file.
  runtime.buildFishTtsRequest("hello again");
  assert.equal(readCalls, 1);
});

test("tts runtime rejects a Fish Speech reference audio/text mismatch", () => {
  const runtime = createTtsRuntime({
    env: {
      FISH_TTS_REF_AUDIO: "tts-service/references/mana-mitsuki.wav",
    },
  });

  assert.throws(
    () => runtime.buildFishTtsRequest("hello"),
    /FISH_TTS_REF_AUDIO and FISH_TTS_REF_TEXT must both be set together/,
  );
});

test("tts runtime falls back from Fish Speech to Kokoro when configured", async () => {
  const calls = [];
  const runtime = createTtsRuntime({
    env: {
      TTS_PROVIDER: "fish",
      FISH_TTS_FALLBACK_PROVIDER: "kokoro",
      KOKORO_TTS_URL: "http://kokoro.local",
    },
    postFishTtsBuffer: async () => {
      throw new Error("fish unavailable");
    },
    postJsonBuffer: async (url, body) => {
      calls.push({ url, body });
      return Buffer.from("kokoro-audio");
    },
    nowMs: () => 1,
    logPerf: () => {},
  });

  const audio = await runtime.synthesizeReply("hello");

  assert.equal(audio.toString("utf8"), "kokoro-audio");
  assert.equal(calls[0].url, "http://kokoro.local/synthesize");
  assert.equal(calls[0].body.text, "hello");
});

test("tts runtime posts a correctly-shaped GPT-SoVITS request", async () => {
  const calls = [];
  const runtime = createTtsRuntime({
    env: {
      TTS_PROVIDER: "gpt_sovits",
      GPT_SOVITS_TTS_URL: "http://sovits.local",
      GPT_SOVITS_REF_AUDIO: "C:\\refs\\mana-alice.wav",
      GPT_SOVITS_PROMPT_TEXT: "Hi, I'm Mana!",
      GPT_SOVITS_PROMPT_LANG: "en",
      GPT_SOVITS_TEXT_LANG: "en",
    },
    postJsonBuffer: async (url, body) => {
      calls.push({ url, body });
      return Buffer.from("sovits-audio");
    },
    nowMs: () => 1,
    logPerf: () => {},
  });

  const audio = await runtime.synthesizeReply("hello there");

  assert.equal(audio.toString("utf8"), "sovits-audio");
  assert.equal(calls[0].url, "http://sovits.local/tts");
  assert.deepEqual(calls[0].body, {
    text: "hello there",
    text_lang: "en",
    ref_audio_path: "C:\\refs\\mana-alice.wav",
    prompt_text: "Hi, I'm Mana!",
    prompt_lang: "en",
    text_split_method: "cut5",
    batch_size: 1,
    media_type: "wav",
  });
});

test("tts runtime falls back from GPT-SoVITS to Kokoro when configured", async () => {
  const calls = [];
  const runtime = createTtsRuntime({
    env: {
      TTS_PROVIDER: "gpt_sovits",
      GPT_SOVITS_REF_AUDIO: "C:\\refs\\mana-alice.wav",
      GPT_SOVITS_PROMPT_TEXT: "Hi, I'm Mana!",
      GPT_SOVITS_TTS_FALLBACK_PROVIDER: "kokoro",
      KOKORO_TTS_URL: "http://kokoro.local",
    },
    postJsonBuffer: async (url) => {
      if (url.endsWith("/tts")) {
        throw new Error("sovits unavailable");
      }
      calls.push(url);
      return Buffer.from("kokoro-audio");
    },
    nowMs: () => 1,
    logPerf: () => {},
  });

  const audio = await runtime.synthesizeReply("hello");

  assert.equal(audio.toString("utf8"), "kokoro-audio");
  assert.equal(calls[0], "http://kokoro.local/synthesize");
});

test("tts runtime posts text plus the detected language to Qwen3-TTS", async () => {
  const calls = [];
  const runtime = createTtsRuntime({
    env: { TTS_PROVIDER: "qwen3tts", QWEN3_TTS_URL: "http://qwen.local" },
    postJsonBuffer: async (url, body, timeoutMs) => {
      calls.push({ url, body, timeoutMs });
      return Buffer.from("qwen-audio");
    },
    nowMs: () => 1,
    logPerf: () => {},
  });

  const audio = await runtime.synthesizeReply("こんにちは！");

  assert.equal(audio.toString("utf8"), "qwen-audio");
  assert.equal(calls[0].url, "http://qwen.local/synthesize");
  assert.deepEqual(calls[0].body, { text: "こんにちは！", language: "japanese" });
  assert.ok(calls[0].timeoutMs > 0);

  // #909: the sentence's emotion tag goes along to style her voice.
  await runtime.synthesizeReply("Yay!", "excited");
  assert.deepEqual(calls[1].body, { text: "Yay!", language: "english", emotion: "excited" });
});

test("tts runtime posts text, language, emotion and the character's voice to CosyVoice3", async () => {
  const calls = [];
  let voice = null;
  const runtime = createTtsRuntime({
    env: { TTS_PROVIDER: "cosyvoice3", COSYVOICE3_TTS_URL: "http://cosy.local" },
    postJsonBuffer: async (url, body, timeoutMs) => {
      calls.push({ url, body, timeoutMs });
      return Buffer.from("cosy-audio");
    },
    getVoice: () => voice,
    nowMs: () => 1,
    logPerf: () => {},
  });

  const audio = await runtime.synthesizeReply("Good morning!", "happy");
  assert.equal(audio.toString("utf8"), "cosy-audio");
  assert.equal(calls[0].url, "http://cosy.local/synthesize");
  assert.deepEqual(calls[0].body, { text: "Good morning!", language: "english", emotion: "happy" });
  assert.ok(calls[0].timeoutMs > 0);

  voice = { refAudio: "D:/clip.wav", refText: "Hello." };
  await runtime.synthesizeReply("Hi");
  assert.deepEqual(calls[1].body, { text: "Hi", language: "english", ref_audio: "D:/clip.wav", ref_text: "Hello." });
});

test("tts runtime has no CosyVoice3 fallback by default, and uses Kokoro only when asked", async () => {
  const urls = [];
  const post = async (url) => {
    urls.push(url);
    if (url.startsWith("http://127.0.0.1:5013")) throw new Error("connect ECONNREFUSED 127.0.0.1:5013");
    return Buffer.from("kokoro-audio");
  };
  const strict = createTtsRuntime({
    env: { TTS_PROVIDER: "cosyvoice3", KOKORO_TTS_URL: "http://kokoro.local" },
    postJsonBuffer: post,
    nowMs: () => 1,
    logPerf: () => {},
  });
  await assert.rejects(() => strict.synthesizeReply("hello"), /ECONNREFUSED/);
  assert.deepEqual(urls, ["http://127.0.0.1:5013/synthesize"]);

  urls.length = 0;
  const optedIn = createTtsRuntime({
    env: { TTS_PROVIDER: "cosyvoice3", COSYVOICE3_TTS_FALLBACK_PROVIDER: "kokoro", KOKORO_TTS_URL: "http://kokoro.local" },
    postJsonBuffer: post,
    nowMs: () => 1,
    logPerf: () => {},
  });
  assert.equal((await optedIn.synthesizeReply("hello")).toString("utf8"), "kokoro-audio");
  assert.deepEqual(urls, ["http://127.0.0.1:5013/synthesize", "http://kokoro.local/synthesize"]);
});

test("a voice override switches between Qwen3-TTS and CosyVoice3 without a restart", async () => {
  const urls = [];
  const runtime = createTtsRuntime({
    env: { TTS_PROVIDER: "cosyvoice3" },
    postJsonBuffer: async (url) => {
      urls.push(url);
      return Buffer.from("audio");
    },
    nowMs: () => 1,
    logPerf: () => {},
  });
  await runtime.synthesizeReply("hello");
  runtime.setProviderOverride("qwen3tts");
  await runtime.synthesizeReply("hello");
  runtime.setProviderOverride(null);
  await runtime.synthesizeReply("hello");
  assert.deepEqual(urls, [
    "http://127.0.0.1:5013/synthesize",
    "http://127.0.0.1:5012/synthesize",
    "http://127.0.0.1:5013/synthesize",
  ]);
});

test("postJsonBuffer gives up on a service that never answers once timeoutMs passes", async () => {
  const server = http.createServer(() => {});
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    await assert.rejects(
      postJsonBuffer(`http://127.0.0.1:${port}/synthesize`, { text: "hi" }, 50),
      /timed out after 50ms/,
    );
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("pickQwen3TtsLanguage passes Mana's languages through and sends Malay as auto", () => {
  const runtime = createTtsRuntime({ env: {} });

  assert.equal(runtime.pickQwen3TtsLanguage("Hello there!"), "english");
  assert.equal(runtime.pickQwen3TtsLanguage("你好，今天天气怎么样？"), "chinese");
  assert.equal(runtime.pickQwen3TtsLanguage("안녕하세요"), "korean");
  assert.equal(runtime.pickQwen3TtsLanguage("Привет, как дела?"), "russian");
  assert.equal(runtime.pickQwen3TtsLanguage("Guten Tag, wie geht es dir?"), "german");
  assert.equal(runtime.pickQwen3TtsLanguage("¡Hola! ¿Qué tal?"), "spanish");
  assert.equal(runtime.pickQwen3TtsLanguage("Selamat pagi, apa khabar?"), "auto");
});

test("tts runtime has no Qwen3-TTS fallback by default, and uses Kokoro only when asked", async () => {
  const urls = [];
  const post = async (url) => {
    urls.push(url);
    if (url.endsWith("/synthesize") && url.startsWith("http://127.0.0.1:5012")) {
      throw new Error("connect ECONNREFUSED 127.0.0.1:5012");
    }
    return Buffer.from("kokoro-audio");
  };
  const strict = createTtsRuntime({
    env: { TTS_PROVIDER: "qwen3tts", KOKORO_TTS_URL: "http://kokoro.local" },
    postJsonBuffer: post,
    nowMs: () => 1,
    logPerf: () => {},
  });
  await assert.rejects(() => strict.synthesizeReply("hello"), /ECONNREFUSED/);
  assert.deepEqual(urls, ["http://127.0.0.1:5012/synthesize"]);

  urls.length = 0;
  const optedIn = createTtsRuntime({
    env: {
      TTS_PROVIDER: "qwen3tts",
      QWEN3_TTS_FALLBACK_PROVIDER: "kokoro",
      KOKORO_TTS_URL: "http://kokoro.local",
    },
    postJsonBuffer: post,
    nowMs: () => 1,
    logPerf: () => {},
  });
  const audio = await optedIn.synthesizeReply("hello");
  assert.equal(audio.toString("utf8"), "kokoro-audio");
  assert.deepEqual(urls, ["http://127.0.0.1:5012/synthesize", "http://kokoro.local/synthesize"]);
});

test("tts runtime rejects GPT-SoVITS with no reference configured", async () => {
  const runtime = createTtsRuntime({
    env: { TTS_PROVIDER: "gpt_sovits", GPT_SOVITS_TTS_FALLBACK_PROVIDER: "none" },
    postJsonBuffer: async () => Buffer.from("unused"),
    nowMs: () => 1,
    logPerf: () => {},
  });

  await assert.rejects(
    () => runtime.synthesizeReply("hello"),
    /GPT_SOVITS_REF_AUDIO/,
  );
});

test("pickGptSovitsTextLang auto-detects supported languages and rejects the rest", () => {
  const runtime = createTtsRuntime({ env: {} });

  assert.equal(runtime.pickGptSovitsTextLang("Hello there!"), "en");
  assert.equal(runtime.pickGptSovitsTextLang("你好，今天天气怎么样？"), "zh");
  assert.equal(runtime.pickGptSovitsTextLang("こんにちは、元気ですか？"), "ja");
  assert.equal(runtime.pickGptSovitsTextLang("안녕하세요"), "ko");
  // German, Russian, Malay, Spanish are outside GPT-SoVITS's supported set.
  assert.equal(runtime.pickGptSovitsTextLang("Guten Tag, wie geht es dir?"), null);
  assert.equal(runtime.pickGptSovitsTextLang("Привет, как дела?"), null);
  assert.equal(runtime.pickGptSovitsTextLang("Selamat pagi, apa khabar?"), null);
});

test("GPT_SOVITS_TEXT_LANG forces a fixed code regardless of detection", () => {
  const runtime = createTtsRuntime({
    env: { GPT_SOVITS_TEXT_LANG: "zh" },
  });
  assert.equal(runtime.pickGptSovitsTextLang("Hello there!"), "zh");
});

test("tts runtime auto-detects text_lang per request with no override set", async () => {
  const calls = [];
  const runtime = createTtsRuntime({
    env: {
      TTS_PROVIDER: "gpt_sovits",
      GPT_SOVITS_TTS_URL: "http://sovits.local",
      GPT_SOVITS_REF_AUDIO: "C:\\refs\\mana-alice.wav",
      GPT_SOVITS_PROMPT_TEXT: "Hi, I'm Mana!",
    },
    postJsonBuffer: async (url, body) => {
      calls.push(body);
      return Buffer.from("sovits-audio");
    },
    nowMs: () => 1,
    logPerf: () => {},
  });

  await runtime.synthesizeReply("こんにちは！");
  assert.equal(calls[0].text_lang, "ja");

  await runtime.synthesizeReply("你好！");
  assert.equal(calls[1].text_lang, "zh");
});

test("tts runtime falls back to Kokoro for languages GPT-SoVITS cannot speak", async () => {
  const kokoroCalls = [];
  const sovitsCalls = [];
  const runtime = createTtsRuntime({
    env: {
      TTS_PROVIDER: "gpt_sovits",
      GPT_SOVITS_REF_AUDIO: "C:\\refs\\mana-alice.wav",
      GPT_SOVITS_PROMPT_TEXT: "Hi, I'm Mana!",
      KOKORO_TTS_URL: "http://kokoro.local",
      KOKORO_MANA_VOICE: "jf_test",
    },
    postJsonBuffer: async (url, body) => {
      if (url.endsWith("/tts")) {
        sovitsCalls.push(body);
        throw new Error("should not reach GPT-SoVITS for this language");
      }
      kokoroCalls.push(body);
      return Buffer.from("kokoro-audio");
    },
    nowMs: () => 1,
    logPerf: () => {},
  });

  // German: not supported by GPT-SoVITS, should route straight to Kokoro
  // with the correct German voice profile.
  const audio = await runtime.synthesizeReply("Guten Tag, wie geht es dir?");

  assert.equal(audio.toString("utf8"), "kokoro-audio");
  assert.equal(sovitsCalls.length, 0);
  assert.equal(kokoroCalls.length, 1);
  assert.equal(kokoroCalls[0].lang, "de");
});

test("manual provider override wins over the configured provider", async () => {
  const fishCalls = [];
  const kokoroCalls = [];
  const runtime = createTtsRuntime({
    env: {
      TTS_PROVIDER: "fish",
      KOKORO_TTS_URL: "http://kokoro.local",
    },
    postFishTtsBuffer: async (text) => {
      fishCalls.push(text);
      return Buffer.from("fish-audio");
    },
    postJsonBuffer: async (url, body) => {
      kokoroCalls.push(body);
      return Buffer.from("kokoro-audio");
    },
    nowMs: () => 1,
    logPerf: () => {},
  });

  assert.equal(runtime.getProviderOverride(), null);

  runtime.setProviderOverride("kokoro");
  assert.equal(runtime.getProviderOverride(), "kokoro");

  const audio = await runtime.synthesizeReply("hello");
  assert.equal(audio.toString("utf8"), "kokoro-audio");
  assert.equal(fishCalls.length, 0);
  assert.equal(kokoroCalls.length, 1);

  runtime.setProviderOverride(null);
  const audioAfterClear = await runtime.synthesizeReply("hello again");
  assert.equal(audioAfterClear.toString("utf8"), "fish-audio");
});

test("hosted Fish gets the sentence emotion as a leading direction; local Fish doesn't", async () => {
  const sent = [];
  const make = (url) => createTtsRuntime({
    env: { TTS_PROVIDER: "fish", FISH_TTS_URL: url },
    postFishTtsBuffer: async (text) => { sent.push(text); return Buffer.from("a"); },
    nowMs: () => 1,
    logPerf: () => {},
  });
  const hosted = make("https://api.fish.audio");
  await hosted.synthesizeReply("Is she still eating?", "questioning");
  await hosted.synthesizeReply("Sure.", "neutral");
  await hosted.synthesizeReply("Hi.", "toString");
  await hosted.synthesizeReply("Hi.");
  await make("http://127.0.0.1:8080").synthesizeReply("Oh no.", "sad");
  assert.deepEqual(sent, ["[curious] Is she still eating?", "Sure.", "Hi.", "Hi.", "Oh no."]);
});

test("fish request times out and falls back to Kokoro instead of hanging", async () => {
  const kokoroCalls = [];
  const runtime = createTtsRuntime({
    env: {
      TTS_PROVIDER: "fish",
      FISH_TTS_FALLBACK_PROVIDER: "kokoro",
      KOKORO_TTS_URL: "http://kokoro.local",
    },
    postFishTtsBuffer: async () => {
      throw new Error("Fish Speech request timed out after 20000ms");
    },
    postJsonBuffer: async (url, body) => {
      kokoroCalls.push(body);
      return Buffer.from("kokoro-audio");
    },
    nowMs: () => 1,
    logPerf: () => {},
  });

  const audio = await runtime.synthesizeReply("hello");
  assert.equal(audio.toString("utf8"), "kokoro-audio");
  assert.equal(kokoroCalls.length, 1);
});

test("swapFishDevice hits POST /admin/device and skips repeat requests for the same target", async () => {
  const swapRequests = [];
  const server = http.createServer((req, res) => {
    swapRequests.push({ method: req.method, url: req.url });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const runtime = createTtsRuntime({
      env: { FISH_TTS_URL: `http://127.0.0.1:${port}` },
    });

    await runtime.swapFishDevice("cpu");
    assert.equal(swapRequests.length, 1);
    assert.equal(swapRequests[0].method, "POST");
    assert.equal(swapRequests[0].url, "/admin/device?target=cpu");

    // Same target again: should not refire the request.
    await runtime.swapFishDevice("cpu");
    assert.equal(swapRequests.length, 1);

    // Different target: fires again.
    await runtime.swapFishDevice("cuda");
    assert.equal(swapRequests.length, 2);
    assert.equal(swapRequests[1].url, "/admin/device?target=cuda");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Mana forwards Fish PCM before synthesis finishes and falls back to WAV on older servers", { timeout: 5000 }, async () => {
  const express = require("express");
  const { createSpeechRuntime } = require("../ai/speech-runtime");
  const { registerSpeechRoutes } = require("../routes/speech");
  let legacy = false;
  let finish;
  let released = 0;
  const fish = http.createServer((req, res) => {
    if (req.url === "/v1/mana-stream" && !legacy) {
      res.writeHead(200, { "Content-Type": "audio/pcm", "X-Mana-Sample-Rate": "44100" });
      res.write(Buffer.from([1, 2]));
      finish = () => res.end(Buffer.from([3, 4]));
    } else if (req.url === "/v1/tts") {
      res.end("RIFF");
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise(resolve => fish.listen(0, "127.0.0.1", resolve));
  const speech = createSpeechRuntime({
    ttsRuntime: createTtsRuntime({ env: { TTS_PROVIDER: "fish", FISH_TTS_URL: `http://127.0.0.1:${fish.address().port}` } }),
    turnArbiter: { acquireTurn: async () => () => released++ },
  });
  const app = express();
  app.use(express.json());
  registerSpeechRoutes({ app, upload: { single: () => (_req, _res, next) => next() },
    TTS_PROVIDER: "fish", synthesizeReply: speech.synthesizeReply });
  const mana = app.listen(0, "127.0.0.1");
  await new Promise(resolve => mana.once("listening", resolve));
  try {
    const synthesize = () => fetch(`http://127.0.0.1:${mana.address().port}/synthesize`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Hello.", stream: true }), signal: AbortSignal.timeout(2500),
    });
    const streamed = await synthesize();
    assert.equal(streamed.headers.get("content-type"), "audio/pcm");
    const reader = streamed.body.getReader();
    assert.deepEqual(Array.from((await reader.read()).value), [1, 2]);
    assert.equal(released, 0);
    finish();
    assert.deepEqual(Array.from((await reader.read()).value), [3, 4]);
    assert.equal((await reader.read()).done, true);
    legacy = true;
    const wav = await synthesize();
    assert.equal(wav.headers.get("content-type"), "audio/wav");
    assert.equal(await wav.text(), "RIFF");
    assert.equal(released, 2);
  } finally {
    mana.closeAllConnections();
    fish.closeAllConnections();
    mana.close();
    fish.close();
  }
});

test("swapFishDevice retries after a failed swap instead of getting stuck", async () => {
  let requestCount = 0;
  const server = http.createServer((req, res) => {
    requestCount += 1;
    if (requestCount === 1) {
      res.writeHead(500);
      res.end("device busy");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const runtime = createTtsRuntime({
      env: { FISH_TTS_URL: `http://127.0.0.1:${port}` },
    });

    await assert.rejects(runtime.swapFishDevice("cpu"));
    // Retried instead of silently no-op'ing because the last attempt failed.
    await runtime.swapFishDevice("cpu");
    assert.equal(requestCount, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('opposite Fish device transfers are serialized and finish their resource handoff', async () => {
  let active = 0, peak = 0;
  const finished = [];
  const server = http.createServer((_req, res) => {
    peak = Math.max(peak, ++active);
    setTimeout(() => { active -= 1; res.writeHead(200); res.end('{}'); }, 10);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const runtime = createTtsRuntime({ env: { FISH_TTS_URL: `http://127.0.0.1:${server.address().port}` },
      resourceCoordinator: { acquire: async () => ({ release() {} }) },
      finishFishResourceTransfer: (_lease, target, success) => finished.push({ target, success }) });
    await Promise.all([runtime.swapFishDevice('cpu'), runtime.swapFishDevice('cuda')]);
    assert.equal(peak, 1);
    assert.deepEqual(finished, [{ target: 'cpu', success: true }, { target: 'cuda', success: true }]);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test("warmupFishTts skips (status 'skipped') when the provider isn't fish", async () => {
  const runtime = createTtsRuntime({
    env: { TTS_PROVIDER: "kokoro" },
    postFishTtsBuffer: async () => {
      throw new Error("should never be called for a non-fish provider");
    },
  });

  assert.equal(runtime.getFishWarmupStatus(), "idle");
  const status = await runtime.warmupFishTts();
  assert.equal(status, "skipped");
  assert.equal(runtime.getFishWarmupStatus(), "skipped");
});

test("warmupFishTts goes idle -> warming -> ready on a successful warmup call, using the longer warmup timeout", async () => {
  const calls = [];
  const runtime = createTtsRuntime({
    env: { TTS_PROVIDER: "fish", FISH_TTS_WARMUP_TIMEOUT_MS: "111000" },
    postFishTtsBuffer: async (text, timeoutMs) => {
      calls.push({ text, timeoutMs });
      assert.equal(runtime.getFishWarmupStatus(), "warming", "should be 'warming' while the call is in flight");
      return Buffer.from("warmup-audio");
    },
  });

  assert.equal(runtime.getFishWarmupStatus(), "idle");
  const status = await runtime.warmupFishTts();
  assert.equal(status, "ready");
  assert.equal(runtime.getFishWarmupStatus(), "ready");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].timeoutMs, 111000);
});

test("warmupFishTts goes idle -> warming -> failed (never throws) when the warmup call itself fails", async () => {
  const runtime = createTtsRuntime({
    env: { TTS_PROVIDER: "fish" },
    postFishTtsBuffer: async () => {
      throw new Error("Fish Speech request timed out after 300000ms");
    },
  });

  const status = await runtime.warmupFishTts();
  assert.equal(status, "failed");
  assert.equal(runtime.getFishWarmupStatus(), "failed");
});

// User decision (no dedicated issue): Kokoro only runs on demand
// (kokoro-runtime.js). The runtime calls ensureKokoro before every Kokoro
// request, and as soon as the gaming override switches to Kokoro.
function kokoroOnDemandRuntime({ env = {}, ensureKokoro }) {
  const events = [];
  const runtime = createTtsRuntime({
    env: { TTS_PROVIDER: "fish", KOKORO_TTS_URL: "http://kokoro.local", ...env },
    ensureKokoro: async () => {
      events.push("ensure");
      if (ensureKokoro) await ensureKokoro();
    },
    postFishTtsBuffer: async () => {
      events.push("fish");
      throw new Error("fish unavailable");
    },
    postJsonBuffer: async () => {
      events.push("kokoro");
      return Buffer.from("kokoro-audio");
    },
    nowMs: () => 1,
    logPerf: () => {},
  });
  return { runtime, events };
}

test("Kokoro is ensured before each Kokoro request: provider, gaming override and Fish fallback", async () => {
  const warn = console.warn;
  console.warn = () => {};
  try {
    const direct = kokoroOnDemandRuntime({ env: { TTS_PROVIDER: "kokoro" } });
    await direct.runtime.synthesizeReply("hello");
    assert.deepEqual(direct.events, ["ensure", "kokoro"]);

    const fallback = kokoroOnDemandRuntime({ env: { FISH_TTS_FALLBACK_PROVIDER: "kokoro" } });
    await fallback.runtime.synthesizeReply("hello");
    assert.deepEqual(fallback.events, ["fish", "ensure", "kokoro"]);
  } finally {
    console.warn = warn;
  }
});

test("switching the override to Kokoro (gaming) starts it right away; other overrides don't", async () => {
  const { runtime, events } = kokoroOnDemandRuntime({});
  runtime.setProviderOverride("fish");
  runtime.setProviderOverride(null);
  assert.deepEqual(events, []);

  runtime.setProviderOverride("kokoro");
  assert.deepEqual(events, ["ensure"]);
  await runtime.synthesizeReply("hello");
  assert.deepEqual(events, ["ensure", "ensure", "kokoro"]);
});

test("a failed Kokoro start fails that synthesis without calling the service, and never by default falls back from Fish", async () => {
  const { runtime, events } = kokoroOnDemandRuntime({
    ensureKokoro: async () => {
      throw new Error("Kokoro TTS is not set up");
    },
  });
  // The warm-up's rejection is swallowed (no unhandled rejection).
  runtime.setProviderOverride("kokoro");
  await assert.rejects(runtime.synthesizeReply("hello"), /not set up/);
  assert.ok(!events.includes("kokoro"));

  runtime.setProviderOverride(null);
  const before = events.length;
  await assert.rejects(runtime.synthesizeReply("hello"), /fish unavailable/);
  assert.deepEqual(events.slice(before), ["fish"]);
});

test("resolveTtsProvider: Fish on CUDA with room for it, Kokoro otherwise; explicit settings win (#1076)", () => {
  const cuda = () => ({ vendor: "nvidia", cuda: true });
  const free = (freeMb) => () => ({ usedMb: 0, freeMb });
  const noDetection = () => assert.fail("explicit settings skip detection");

  assert.equal(resolveTtsProvider({}, { gpu: cuda, vramUsage: free(12000) }), "fish");
  assert.equal(resolveTtsProvider({}, { gpu: cuda, vramUsage: free(3000) }), "kokoro");
  // Free VRAM unreadable: trust the CUDA GPU.
  assert.equal(resolveTtsProvider({}, { gpu: cuda, vramUsage: () => null }), "fish");
  assert.equal(resolveTtsProvider({}, { gpu: () => null, vramUsage: noDetection }), "kokoro");
  assert.equal(resolveTtsProvider({}, { gpu: () => ({ vendor: "amd", cuda: false }), vramUsage: noDetection }), "kokoro");

  assert.equal(resolveTtsProvider({ TTS_PROVIDER: "fish" }, { gpu: noDetection, vramUsage: noDetection }), "fish");
  assert.equal(resolveTtsProvider({ TTS_BIN: "C:\tts.exe" }, { gpu: noDetection, vramUsage: noDetection }), "cli");
});
