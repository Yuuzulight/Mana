#!/usr/bin/env node
"use strict";

const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { isGamingActive, sampleGpuMemory } = require("./vram-guard");

const MAIN_TOOLS = "D:\\Mana\\tools";
const LLAMA_SERVER_BIN = path.join(
  MAIN_TOOLS,
  "llama",
  "llama-b10507-bin-win-cuda-12.4-x64",
  "llama-server.exe",
);
const GGUF_DIR = path.join(MAIN_TOOLS, "llama", "gguf-models");
const WHISPER_CLI = path.join(MAIN_TOOLS, "whisper-cuda", "Release", "whisper-cli.exe");
const WHISPER_MODEL = path.join(MAIN_TOOLS, "whisper", "models", "ggml-large-v3-turbo-q5_0.bin");
const REF_AUDIO = "D:\\Mana\\tts-service\\references\\alice-ref.wav";
const REF_TEXT =
  "すっごく綺麗だね空気もひんやりして気持ちいいっていうか何それ私のこと全然信用してないじゃん最近種類でも出すもん";

const LLAMA_PORT = 18091;
const MIN_FREE_MIB = 1024;

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

function killTree(child) {
  if (!child || !child.pid) return;
  try {
    child.kill("SIGKILL");
  } catch {}
  try {
    execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
      timeout: 5000,
    });
  } catch {}
}

async function pollHealth(url, timeoutMs, childRef, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (childRef.exited) {
      throw new Error(`${label} exited early (code=${childRef.exitCode}): ${childRef.stderrTail.slice(-400)}`);
    }
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (resp.ok) return await resp.json().catch(() => ({ ok: true }));
    } catch {}
    await pause(300);
  }
  throw new Error(`${label} health check timed out after ${timeoutMs}ms`);
}

function attachProcTracker(child) {
  const tracker = { exited: false, exitCode: null, stderrTail: "" };
  child.stdout?.on("data", (d) => {
    tracker.stderrTail = (tracker.stderrTail + d.toString()).slice(-2000);
  });
  child.stderr?.on("data", (d) => {
    tracker.stderrTail = (tracker.stderrTail + d.toString()).slice(-2000);
  });
  child.on("close", (code) => {
    tracker.exited = true;
    tracker.exitCode = code;
  });
  return tracker;
}

function assertHeadroom(label) {
  if (isGamingActive()) {
    throw new Error(`Gaming Guard triggered during ${label}: ffxiv_dx11.exe is running`);
  }
  const gpu = sampleGpuMemory();
  if (gpu.available && gpu.freeMiB < MIN_FREE_MIB) {
    throw new Error(`VRAM ceiling violated (${label}): freeMiB=${gpu.freeMiB} < ${MIN_FREE_MIB}`);
  }
  return gpu;
}

async function runLlamaServerCase({ label, modelPath, extraArgs = [], requests = [] }) {
  if (!fs.existsSync(modelPath)) {
    return { label, ok: false, error: `Missing GGUF: ${modelPath}` };
  }
  const preGpu = assertHeadroom(`${label}:pre`);
  const args = [
    "-m", modelPath,
    "--host", "127.0.0.1",
    "--port", String(LLAMA_PORT),
    "--no-webui",
    "--reasoning", "off",
    "--no-mmap",
    "-ngl", "99",
    "-t", "4",
    "-fa", "on",
    ...extraArgs,
  ];

  console.log(`\n[LLM] Starting ${label} (${path.basename(modelPath)})...`);
  const tSpawn = Date.now();
  const child = spawn(LLAMA_SERVER_BIN, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const tracker = attachProcTracker(child);
  const results = [];
  let peakUsedMiB = preGpu.usedMiB || 0;
  let minFreeMiB = preGpu.freeMiB || 16303;
  let loadMs = 0;

  const samplePeak = () => {
    const g = sampleGpuMemory();
    if (g.available) {
      if (g.usedMiB > peakUsedMiB) peakUsedMiB = g.usedMiB;
      if (g.freeMiB < minFreeMiB) minFreeMiB = g.freeMiB;
      if (g.freeMiB < MIN_FREE_MIB) {
        throw new Error(`Peak VRAM ceiling violated (${label}): free=${g.freeMiB} MiB`);
      }
    }
  };

  try {
    await pollHealth(`http://127.0.0.1:${LLAMA_PORT}/health`, 90000, tracker, label);
    loadMs = Date.now() - tSpawn;
    samplePeak();

    for (const req of requests) {
      const tReq = Date.now();
      const resp = await fetch(`http://127.0.0.1:${LLAMA_PORT}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "local",
          messages: req.messages,
          max_tokens: req.maxTokens || 128,
          temperature: 0,
          stream: false,
        }),
        signal: AbortSignal.timeout(120000),
      });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} on ${label}/${req.name}: ${await resp.text()}`);
      }
      const data = await resp.json();
      samplePeak();
      const t = data.timings || {};
      results.push({
        name: req.name,
        wallMs: Date.now() - tReq,
        promptTokens: t.prompt_n ?? data.usage?.prompt_tokens ?? null,
        cacheTokens: t.cache_n ?? 0,
        promptMs: t.prompt_ms != null ? Number(t.prompt_ms.toFixed(1)) : null,
        promptTokPerSec: t.prompt_per_second != null ? Number(t.prompt_per_second.toFixed(1)) : null,
        predictedTokens: t.predicted_n ?? data.usage?.completion_tokens ?? null,
        predictedMs: t.predicted_ms != null ? Number(t.predicted_ms.toFixed(1)) : null,
        predictedTokPerSec: t.predicted_per_second != null ? Number(t.predicted_per_second.toFixed(1)) : null,
      });
    }
    return {
      label,
      ok: true,
      model: path.basename(modelPath),
      loadMs,
      peakUsedMiB,
      vramDeltaMiB: preGpu.usedMiB != null ? peakUsedMiB - preGpu.usedMiB : null,
      minFreeMiB,
      requests: results,
    };
  } catch (err) {
    return { label, ok: false, error: err.message, loadMs, peakUsedMiB, minFreeMiB };
  } finally {
    killTree(child);
    await pause(1800);
  }
}

function wavInfo(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44) return { durationSec: 0, sampleRate: 0 };
  let offset = 12;
  let byteRate = 0;
  let sampleRate = 0;
  let dataSize = buf.length - 44;
  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === "fmt " && offset + 24 <= buf.length) {
      sampleRate = buf.readUInt32LE(offset + 12);
      byteRate = buf.readUInt32LE(offset + 16);
    } else if (id === "data") {
      dataSize = size;
      break;
    }
    offset += 8 + size + (size % 2);
  }
  const durationSec = byteRate > 0 ? dataSize / byteRate : 0;
  return { durationSec: Number(durationSec.toFixed(3)), sampleRate };
}

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}

function computeWer(refText, hypText) {
  const norm = (s) =>
    String(s || "")
      .toLowerCase()
      .replace(/[^a-z0-9\s']/g, " ")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
  const r = norm(refText);
  const h = norm(hypText);
  return r.length ? levenshtein(r, h) / r.length : 0;
}

function computeCer(refText, hypText) {
  const norm = (s) =>
    String(s || "")
      .replace(/[\s。、．，,.!！?？「」『』（）()\-\u3000]/g, "")
      .toLowerCase()
      .split("");
  const r = norm(refText);
  const h = norm(hypText);
  return r.length ? levenshtein(r, h) / r.length : 0;
}

function transcribeWav(wavPath, lang) {
  const out = execFileSync(
    WHISPER_CLI,
    ["-m", WHISPER_MODEL, "-l", lang, "-nt", "-f", wavPath],
    { encoding: "utf8", timeout: 60000, windowsHide: true },
  );
  return String(out || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("whisper_") && !l.startsWith("system_info"))
    .join(" ")
    .trim();
}

async function runVoiceEngine({ id, pythonBin, scriptPath, envVars, port, prompts, sampleOutDir }) {
  const preGpu = assertHeadroom(`voice:${id}:pre`);
  console.log(`\n[VOICE] Starting ${id} on port ${port}...`);
  const tSpawn = Date.now();
  const child = spawn(pythonBin, [scriptPath], {
    env: { ...process.env, ...envVars },
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const tracker = attachProcTracker(child);
  let peakUsedMiB = preGpu.usedMiB || 0;
  let minFreeMiB = preGpu.freeMiB || 16303;
  let startupMs = 0;

  try {
    await pollHealth(`http://127.0.0.1:${port}/health`, 120000, tracker, id);
    startupMs = Date.now() - tSpawn;
    const gStart = sampleGpuMemory();
    if (gStart.available) {
      peakUsedMiB = Math.max(peakUsedMiB, gStart.usedMiB);
      minFreeMiB = Math.min(minFreeMiB, gStart.freeMiB);
    }

    const clips = [];
    for (const p of prompts) {
      const t0 = Date.now();
      const resp = await fetch(`http://127.0.0.1:${port}/synthesize`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: p.text, language: p.language, emotion: "happy" }),
        signal: AbortSignal.timeout(60000),
      });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} during ${id}/${p.id}: ${await resp.text()}`);
      }
      const wavBuf = Buffer.from(await resp.arrayBuffer());
      const synthMs = Date.now() - t0;
      const info = wavInfo(wavBuf);
      const wavPath = path.join(sampleOutDir, `${id}-${p.id}.wav`);
      fs.writeFileSync(wavPath, wavBuf);

      const gSample = sampleGpuMemory();
      if (gSample.available) {
        peakUsedMiB = Math.max(peakUsedMiB, gSample.usedMiB);
        minFreeMiB = Math.min(minFreeMiB, gSample.freeMiB);
      }
      clips.push({
        id: p.id,
        lang: p.langCode,
        expectedText: p.text,
        wavPath,
        synthMs,
        durationSec: info.durationSec,
        sampleRate: info.sampleRate,
        rtf: info.durationSec > 0 ? Number((synthMs / (info.durationSec * 1000)).toFixed(3)) : null,
      });
    }

    return {
      id,
      ok: true,
      startupMs,
      peakUsedMiB,
      vramDeltaMiB: preGpu.usedMiB != null ? peakUsedMiB - preGpu.usedMiB : null,
      minFreeMiB,
      clips,
    };
  } catch (err) {
    return { id, ok: false, error: err.message, startupMs, peakUsedMiB, minFreeMiB, clips: [] };
  } finally {
    killTree(child);
    await pause(2000);
  }
}

async function main() {
  if (isGamingActive()) {
    console.error("ABORT: ffxiv_dx11.exe is active (State 3 Gaming Guard).");
    process.exit(2);
  }

  const idleGpu = sampleGpuMemory();
  console.log(`=== LIVE RTX 5080 BENCHMARK START (idle=${idleGpu.usedMiB}/${idleGpu.totalMiB} MiB, free=${idleGpu.freeMiB} MiB) ===`);

  const codingSnippet = [
    "function compactToolResult(toolName, rawText, { maxChars = 480 } = {}) {",
    "  const text = String(rawText || '');",
    "  if (text.length <= maxChars) return { text, compacted: false };",
    "  const parsed = JSON.parse(text);",
    "  return { text: JSON.stringify({ tool: toolName, keys: Object.keys(parsed) }), compacted: true };",
    "}",
  ].join("\n");
  const coderMessages = [
    { role: "system", content: "You are a precise code editor. Return only the updated JS function." },
    {
      role: "user",
      content: `Update compactToolResult so JSON.parse is guarded inside try/catch (falling back to truncated plain text on invalid JSON) while preserving all existing behavior:\n\n\`\`\`js\n${codingSnippet}\n\`\`\``,
    },
  ];

  // Construct ~1,800-token deterministic static system + tool prefix
  const staticToolsStub = Array.from({ length: 24 }, (_, i) =>
    `tool_${i + 1}: read_or_inspect_state_${i + 1}(target: string, limit?: number) -> returns bounded JSON summary for module_${i + 1}.`,
  ).join("\n");
  const staticSys = `You are Mana, an engineering and desktop companion on RTX 5080.\nRules:\n${"Keep answers concise and deterministic. ".repeat(45)}\nTool Catalog:\n${staticToolsStub}`;

  const longCtxFiller = "Session telemetry event: latency=12ms vram_free=10900MiB status=ok. ".repeat(40);

  const llmCases = [
    {
      label: "#1 coder14b_baseline",
      modelPath: path.join(GGUF_DIR, "Qwen2.5-Coder-14B-Instruct-Q4_K_M.gguf"),
      extraArgs: ["-c", "16384"],
      requests: [{ name: "diff_fix", messages: coderMessages, maxTokens: 180 }],
    },
    {
      label: "#1 coder14b_ngram_simple",
      modelPath: path.join(GGUF_DIR, "Qwen2.5-Coder-14B-Instruct-Q4_K_M.gguf"),
      extraArgs: ["-c", "16384", "--spec-type", "ngram-simple"],
      requests: [{ name: "diff_fix", messages: coderMessages, maxTokens: 180 }],
    },
    {
      label: "#1 coder14b_ngram_mod",
      modelPath: path.join(GGUF_DIR, "Qwen2.5-Coder-14B-Instruct-Q4_K_M.gguf"),
      extraArgs: ["-c", "16384", "--spec-type", "ngram-mod"],
      requests: [{ name: "diff_fix", messages: coderMessages, maxTokens: 180 }],
    },
    {
      label: "#3 resident9b_16k_prefix_reuse",
      modelPath: path.join(GGUF_DIR, "Qwen3.5-9B-heretic-v2-Q4_K_M.gguf"),
      extraArgs: ["-c", "16384", "--cache-reuse", "256"],
      requests: [
        { name: "cold_turn", messages: [{ role: "system", content: staticSys }, { role: "user", content: "Say ready in one short sentence." }], maxTokens: 64 },
        { name: "warm_turn", messages: [{ role: "system", content: staticSys }, { role: "user", content: "Now confirm tests passed in one short sentence." }], maxTokens: 64 },
      ],
    },
    {
      label: "#12/#13 resident9b_131k_f16",
      modelPath: path.join(GGUF_DIR, "Qwen3.5-9B-heretic-v2-Q4_K_M.gguf"),
      extraArgs: ["-c", "131072", "-ctk", "f16", "-ctv", "f16"],
      requests: [{ name: "ctx_131k_probe", messages: [{ role: "user", content: `${longCtxFiller}\nSummarize health in one line.` }], maxTokens: 64 }],
    },
    {
      label: "#12/#13 resident9b_131k_q8_0",
      modelPath: path.join(GGUF_DIR, "Qwen3.5-9B-heretic-v2-Q4_K_M.gguf"),
      extraArgs: ["-c", "131072", "-ctk", "q8_0", "-ctv", "q8_0"],
      requests: [{ name: "ctx_131k_probe", messages: [{ role: "user", content: `${longCtxFiller}\nSummarize health in one line.` }], maxTokens: 64 }],
    },
    {
      label: "#12/#13 resident9b_131k_q4_0",
      modelPath: path.join(GGUF_DIR, "Qwen3.5-9B-heretic-v2-Q4_K_M.gguf"),
      extraArgs: ["-c", "131072", "-ctk", "q4_0", "-ctv", "q4_0"],
      requests: [{ name: "ctx_131k_probe", messages: [{ role: "user", content: `${longCtxFiller}\nSummarize health in one line.` }], maxTokens: 64 }],
    },
    {
      label: "state3_gaming_qwen35_4b",
      modelPath: path.join(GGUF_DIR, "Qwen3.5-4B-IQ4_XS.gguf"),
      extraArgs: ["-c", "8192", "-ctk", "q8_0", "-ctv", "q8_0"],
      requests: [{ name: "gaming_ping", messages: [{ role: "user", content: "Give a one-line raid check." }], maxTokens: 64 }],
    },
  ];

  const voiceQwen06bOnly = process.argv.includes("--voice-qwen06b-only");
  const llmResults = [];
  if (!voiceQwen06bOnly) {
    for (const c of llmCases) {
      llmResults.push(await runLlamaServerCase(c));
    }
  }

  const wavTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mana-voice-shootout-"));
  const voicePrompts = [
    { id: "en1", language: "english", langCode: "en", text: "Good morning! All local tests passed and the GPU still has plenty of headroom." },
    { id: "en2", language: "english", langCode: "en", text: "Wait a second, let me check that diff before we merge it into main." },
    { id: "ja1", language: "japanese", langCode: "ja", text: "おはよう、お姉ちゃん。今日のビルドもテストも全部通ったよ。" },
    { id: "ja2", language: "japanese", langCode: "ja", text: "ちょっと待ってね、今のコードをもう少しだけ確認してみるよ。" },
  ];

  const allVoiceConfigs = [
    {
      id: "qwen3_tts_0.6b",
      pythonBin: "D:\\Mana\\tools\\qwen3-tts\\.venv\\Scripts\\python.exe",
      scriptPath: path.resolve(__dirname, "..", "..", "qwen3tts_service.py"),
      port: 15012,
      envVars: {
        QWEN3_TTS_URL: "http://127.0.0.1:15012",
        QWEN3_TTS_MODEL_DIR: "D:\\Mana\\tools\\qwen3-tts\\models\\Qwen3-TTS-12Hz-0.6B-Base",
        QWEN3_TTS_REF_AUDIO: REF_AUDIO,
        QWEN3_TTS_REF_TEXT: REF_TEXT,
      },
    },
    {
      id: "qwen3_tts_1.7b",
      pythonBin: "D:\\Mana\\tools\\qwen3-tts\\.venv\\Scripts\\python.exe",
      scriptPath: path.resolve(__dirname, "..", "..", "qwen3tts_service.py"),
      port: 15012,
      envVars: {
        QWEN3_TTS_URL: "http://127.0.0.1:15012",
        QWEN3_TTS_MODEL_DIR: "D:\\Mana\\tools\\qwen3-tts\\models\\Qwen3-TTS-12Hz-1.7B-Base",
        QWEN3_TTS_REF_AUDIO: REF_AUDIO,
        QWEN3_TTS_REF_TEXT: REF_TEXT,
      },
    },
    {
      id: "cosyvoice3_0.5b",
      pythonBin: "D:\\Mana\\tools\\cosyvoice\\env\\python.exe",
      scriptPath: "D:\\Mana\\tools\\cosyvoice3_service.py",
      port: 15013,
      envVars: {
        COSYVOICE3_TTS_URL: "http://127.0.0.1:15013",
        COSYVOICE3_TTS_MODEL_DIR: "D:\\Mana\\tools\\cosyvoice\\models\\Fun-CosyVoice3-0.5B-2512",
        COSYVOICE3_TTS_REF_AUDIO: REF_AUDIO,
        COSYVOICE3_TTS_REF_TEXT: REF_TEXT,
      },
    },
  ];
  const voiceConfigs = voiceQwen06bOnly ? [allVoiceConfigs[0]] : allVoiceConfigs;

  const voiceResults = [];
  for (const vc of voiceConfigs) {
    voiceResults.push(await runVoiceEngine({ ...vc, prompts: voicePrompts, sampleOutDir: wavTmpDir }));
  }

  console.log("\n[WHISPER] Scoring generated audio with ggml-large-v3-turbo-q5_0...");
  for (const vr of voiceResults) {
    if (!vr.ok) continue;
    let enWerSum = 0;
    let enCount = 0;
    let jaCerSum = 0;
    let jaCount = 0;
    let synthMsSum = 0;
    let rtfSum = 0;
    for (const clip of vr.clips) {
      const hyp = transcribeWav(clip.wavPath, clip.lang);
      clip.transcript = hyp;
      if (clip.lang === "en") {
        clip.wer = Number(computeWer(clip.expectedText, hyp).toFixed(4));
        enWerSum += clip.wer;
        enCount += 1;
      } else {
        clip.cer = Number(computeCer(clip.expectedText, hyp).toFixed(4));
        jaCerSum += clip.cer;
        jaCount += 1;
      }
      synthMsSum += clip.synthMs;
      if (clip.rtf != null) rtfSum += clip.rtf;
    }
    vr.summary = {
      avgSynthMs: Math.round(synthMsSum / vr.clips.length),
      avgRtf: Number((rtfSum / vr.clips.length).toFixed(3)),
      meanEnWer: enCount ? Number((enWerSum / enCount).toFixed(4)) : null,
      meanJaCer: jaCount ? Number((jaCerSum / jaCount).toFixed(4)) : null,
      passesWerGate: enCount ? enWerSum / enCount <= 0.045 : false,
      passesCerGate: jaCount ? jaCerSum / jaCount <= 0.03 : false,
    };
  }

  fs.rmSync(wavTmpDir, { recursive: true, force: true });
  const endGpu = sampleGpuMemory();

  const report = {
    generatedAt: new Date().toISOString(),
    idleGpu,
    endGpu,
    llmResults,
    voiceResults,
  };
  const outFile = voiceQwen06bOnly
    ? "live-rtx5080-voice-verify-2026-11-29.json"
    : "live-rtx5080-2026-11-29.json";
  const outPath = path.join(__dirname, "results", outFile);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");

  console.log("\n=== LIVE RTX 5080 BENCHMARK SUMMARY ===");
  for (const r of llmResults) {
    if (!r.ok) {
      console.log(`LLM ${r.label}: FAILED (${r.error})`);
    } else {
      const reqs = r.requests.map((q) => `${q.name}[prompt=${q.promptMs}ms,cache=${q.cacheTokens},gen=${q.predictedTokPerSec}tok/s]`).join(" | ");
      console.log(`LLM ${r.label}: load=${r.loadMs}ms peak=${r.peakUsedMiB}MiB(free=${r.minFreeMiB}MiB) ${reqs}`);
    }
  }
  for (const v of voiceResults) {
    if (!v.ok) {
      console.log(`VOICE ${v.id}: FAILED (${v.error})`);
    } else {
      console.log(
        `VOICE ${v.id}: start=${v.startupMs}ms vramDelta=+${v.vramDeltaMiB}MiB peak=${v.peakUsedMiB}MiB ` +
          `avgSynth=${v.summary.avgSynthMs}ms rtf=${v.summary.avgRtf} enWER=${(v.summary.meanEnWer * 100).toFixed(2)}% jaCER=${(v.summary.meanJaCer * 100).toFixed(2)}%`,
      );
    }
  }
  console.log(`END_GPU: used=${endGpu.usedMiB}MiB free=${endGpu.freeMiB}MiB`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
