const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const test = require("node:test");
const { silentPcm16, rejectPromptEcho } = require("../ai/whisper-guards");
const { createSpeechRuntime } = require("../ai/speech-runtime");
const { createWhisperPromptProvider, BASE_WHISPER_PROMPT, MAX_PROMPT_CHARS } = require("../whisper-prompt");

function wav(seconds, peak = 0) {
  // Include an odd-sized padded metadata chunk, like noncanonical WAV exports.
  const b = Buffer.alloc(54 + seconds * 32000);
  b.write("RIFF");
  b.writeUInt32LE(b.length - 8, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16000, 24);
  b.writeUInt32LE(32000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("JUNK", 36);
  b.writeUInt32LE(1, 40);
  b.write("data", 46);
  b.writeUInt32LE(b.length - 54, 50);
  if (seconds) b.writeInt16LE(peak, b.length - 2);
  return b;
}

function fixture(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mana-stt-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "clip.wav");
  fs.writeFileSync(file, wav(1, 50));
  const runtime = createSpeechRuntime({
    fs, path, whisperLanguage: () => "auto", whisperThreads: () => 2,
    whisperDiscovery: {
      findWhisperModel: ({ language }) => language === "auto" ? "ggml-base.bin" : "ggml-base.en.bin",
      findWhisperBin: () => "mock-cli",
    },
    getWhisperPrompt: () => BASE_WHISPER_PROMPT,
    transcribeWithWhisperServer: async () => { throw new Error("unexpected inference"); },
    speechVocabulary: { correct: text => text.replace("ManaBot", "Mana") },
    WHISPER_BEAM_SIZE: "5", WHISPER_NO_SPEECH_THRESHOLD: "0.45", WHISPER_TEMPERATURE: "0",
    nowMs: Date.now, logPerf() {}, belowNormal: child => child,
    ...overrides,
  });
  return { runtime, file };
}

test("PCM silence is conservative across metadata, truncation and quiet trailing speech", () => {
  for (const value of [-1, 0, 1]) assert.equal(silentPcm16(wav(1, value)), true);
  for (const value of [-2, 2, 100]) assert.equal(silentPcm16(wav(5, value)), false);
  const compressed = wav(1);
  compressed.writeUInt16LE(3, 20);
  for (const other of [compressed, wav(0), wav(1).subarray(0, 75), Buffer.from("not WAV")]) {
    assert.equal(silentPcm16(other), false);
  }
});

test("zero or inconsistent PCM byte rate cannot bypass decoding", () => {
  for (const rate of [0, 16000, 32001]) {
    const buffer = wav(1);
    buffer.writeUInt32LE(rate, 28);
    assert.equal(silentPcm16(buffer), false);
  }
});

test("1/3/5 second silence bypasses prompt, server and CLI for dictation and partials", async t => {
  const { file, runtime } = fixture(t, { getWhisperPrompt: () => assert.fail("prompt read") });
  for (const seconds of [1, 3, 5]) {
    fs.writeFileSync(file, wav(seconds));
    assert.deepEqual(await runtime.runWhisperHeard(file), {
      heard: "", transcript: "", language: "auto", model: "ggml-base.bin",
    });
    assert.equal(await runtime.runWhisperPartial(file), "");
  }
});

test("prompt echo is rejected before heard/corrections but wake words and names survive", async t => {
  const prompt = BASE_WHISPER_PROMPT + " Names and terms: ManaBot, Arcana.";
  const { file, runtime } = fixture(t, {
    getWhisperPrompt: () => prompt,
    transcribeWithWhisperServer: async (_, seed) => seed.toUpperCase().replaceAll(".", "!"),
  });
  const result = await runtime.runWhisperHeard(file);
  assert.equal(result.heard, "");
  assert.equal(result.transcript, "");
  assert.equal(await runtime.runWhisperPartial(file), "");
  assert.equal(rejectPromptEcho(BASE_WHISPER_PROMPT, prompt), "");
  for (const text of ["Mana", "wake up", "ManaBot", "Mana, open Arcana", "请打开日历"]) {
    assert.equal(rejectPromptEcho(text, prompt), text);
  }
});

test("remove only complete prompt echoes and retain surrounding commands", () => {
  const base = BASE_WHISPER_PROMPT;
  const prompt = base + " Names and terms: ManaBot, Arcana.";
  assert.equal(rejectPromptEcho("Please set a timer " + base, base), "Please set a timer");
  assert.equal(rejectPromptEcho(prompt + " Please set a timer", prompt), "Please set a timer");
  assert.equal(rejectPromptEcho(base + " " + base, prompt), "");
  assert.equal(rejectPromptEcho(base.replace("Mana", "Ｍａｎａ"), prompt), "");
  const phrase = "Wake words include Mana and wake up";
  assert.equal(rejectPromptEcho(phrase, prompt), phrase);
});

test("auto primer keeps the cached #667 suffix and respects manual overrides", () => {
  let language = "en";
  const options = { language: () => language, vocabulary: "Arcana", savedWords: () => ["Folio"],
    memoryStore: { listSessions: () => [], listFacts: () => [] } };
  const getPrompt = createWhisperPromptProvider(options);
  const original = getPrompt();
  assert.ok(original.startsWith(BASE_WHISPER_PROMPT));
  language = "auto";
  const mixed = getPrompt();
  assert.match(mixed, /Singapore English.*中文.*日本語/);
  assert.ok(mixed.endsWith(original.slice(BASE_WHISPER_PROMPT.length)));
  assert.match(mixed, /Arcana, Folio/);
  assert.ok(mixed.length <= MAX_PROMPT_CHARS);
  assert.equal(createWhisperPromptProvider({ ...options, override: "custom" })(), "custom");
  language = "en";
  assert.equal(getPrompt(), original);
});

test("server keeps real mixed speech and dictation corrections distinct", async t => {
  const { file, runtime } = fixture(t, { transcribeWithWhisperServer: async () => "ManaBot 打开 calendar" });
  const result = await runtime.runWhisperHeard(file);
  assert.equal(result.heard, "ManaBot 打开 calendar");
  assert.equal(result.transcript, "Mana 打开 calendar");
  assert.equal(result.model, "ggml-base.bin");
});

test("CLI diagnostics never return the personalized seed or raw stderr", async t => {
  const secret = "private seed sentinel";
  const { file, runtime } = fixture(t, {
    getWhisperPrompt: () => secret, transcribeWithWhisperServer: async () => null,
    spawnSync: () => ({ status: 1, stderr: secret }),
    spawn() {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
      queueMicrotask(() => child.emit("error", Object.assign(new Error(secret), { spawnargs: [secret] })));
      return child;
    },
  });
  const messages = [];
  for (const method of ["log", "error", "warn"]) t.mock.method(console, method, (...args) => messages.push(...args));
  await assert.rejects(runtime.runWhisper(file), { message: "whisper failed with exit code 1" });
  await assert.rejects(runtime.runWhisperPartial(file), { message: "whisper (partial) launch failed" });
  assert.ok(!messages.join(" ").includes(secret));
});

test("CLI fallback shares auto, prompt and echo protection and removes sidecars", async t => {
  const prompt = BASE_WHISPER_PROMPT + " Names and terms: Arcana.";
  const calls = [];
  function write(_, args) {
    calls.push(args);
    const base = args[args.indexOf("-of") + 1];
    fs.writeFileSync(base + ".json", JSON.stringify({ transcription: [{ text: prompt }] }));
    fs.writeFileSync(base + ".txt", prompt);
  }
  const { file, runtime } = fixture(t, {
    getWhisperPrompt: () => prompt, transcribeWithWhisperServer: async () => null,
    spawnSync(...args) { write(...args); return { status: 0 }; },
    spawn(...args) {
      write(...args);
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
      queueMicrotask(() => child.emit("close", 0));
      return child;
    },
  });
  assert.equal(await runtime.runWhisper(file), "");
  assert.equal(await runtime.runWhisperPartial(file), "");
  assert.equal(calls.length, 2);
  for (const args of calls) {
    assert.equal(args[args.indexOf("-l") + 1], "auto");
    assert.equal(args[args.indexOf("-m") + 1], "ggml-base.bin");
    assert.equal(args[args.indexOf("--prompt") + 1], prompt);
  }
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["clip.wav"]);
});
