#!/usr/bin/env node
"use strict";

const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { isGamingActive, sampleGpuMemory } = require("./vram-guard");

const MAIN_LLAMA_SERVER = "D:\\Mana\\tools\\llama\\llama-b10507-bin-win-cuda-12.4-x64\\llama-server.exe";
const PRISM_LLAMA_SERVER = "D:\\cache\\frontier-weights\\prism-llama\\llama-server.exe";
const WEIGHTS_DIR = "D:\\cache\\frontier-weights";
const PORT = 18093;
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

function attachTracker(child) {
  const tracker = { exited: false, exitCode: null, tail: "" };
  child.stdout?.on("data", (d) => {
    tracker.tail = (tracker.tail + d.toString()).slice(-2000);
  });
  child.stderr?.on("data", (d) => {
    tracker.tail = (tracker.tail + d.toString()).slice(-2000);
  });
  child.on("close", (code) => {
    tracker.exited = true;
    tracker.exitCode = code;
  });
  return tracker;
}

async function pollHealth(url, timeoutMs, tracker, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (tracker.exited) {
      throw new Error(`${label} exited (${tracker.exitCode}): ${tracker.tail.slice(-400)}`);
    }
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (resp.ok) return;
    } catch {}
    await pause(300);
  }
  throw new Error(`${label} health timed out after ${timeoutMs}ms`);
}

async function runCase({ id, label, bin = MAIN_LLAMA_SERVER, useLoadMode = false, modelPath, extraArgs = [], messages, maxTokens = 160 }) {
  if (isGamingActive()) {
    throw new Error(`Gaming Guard active during ${label}`);
  }
  if (!fs.existsSync(bin)) {
    return { id, label, ok: false, error: `Missing binary: ${bin}` };
  }
  if (!fs.existsSync(modelPath)) {
    return { id, label, ok: false, error: `Missing weights: ${modelPath}` };
  }
  const preGpu = sampleGpuMemory();
  if (preGpu.available && preGpu.freeMiB < MIN_FREE_MIB) {
    throw new Error(`Insufficient VRAM before ${label}: free=${preGpu.freeMiB} MiB`);
  }

  const args = [
    "-m", modelPath,
    "--host", "127.0.0.1",
    "--port", String(PORT),
    "--no-webui",
    ...(useLoadMode ? ["--load-mode", "none"] : ["--no-mmap"]),
    "-ngl", "99",
    "-t", "4",
    "-fa", "on",
    "--reasoning", "off",
    ...extraArgs,
  ];

  console.log(`\n[CANDIDATE #${id}] Starting ${label} (${path.basename(modelPath)})...`);
  const t0 = Date.now();
  const child = spawn(bin, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const tracker = attachTracker(child);
  let peakUsedMiB = preGpu.usedMiB || 0;
  let minFreeMiB = preGpu.freeMiB || 16303;
  let loadMs = 0;

  const samplePeak = () => {
    const g = sampleGpuMemory();
    if (g.available) {
      peakUsedMiB = Math.max(peakUsedMiB, g.usedMiB);
      minFreeMiB = Math.min(minFreeMiB, g.freeMiB);
      if (g.freeMiB < MIN_FREE_MIB) {
        throw new Error(`VRAM ceiling violated (${label}): free=${g.freeMiB} MiB < ${MIN_FREE_MIB}`);
      }
    }
  };

  try {
    await pollHealth(`http://127.0.0.1:${PORT}/health`, 120000, tracker, label);
    loadMs = Date.now() - t0;
    samplePeak();

    const tReq = Date.now();
    const resp = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "local", messages, max_tokens: maxTokens, temperature: 0, stream: false }),
      signal: AbortSignal.timeout(120000),
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
    }
    const data = await resp.json();
    samplePeak();
    const t = data.timings || {};
    return {
      id,
      label,
      ok: true,
      model: path.basename(modelPath),
      fileSizeGb: Number((fs.statSync(modelPath).size / 1024 ** 3).toFixed(2)),
      loadMs,
      wallMs: Date.now() - tReq,
      peakUsedMiB,
      vramDeltaMiB: preGpu.usedMiB != null ? peakUsedMiB - preGpu.usedMiB : null,
      minFreeMiB,
      promptTokens: t.prompt_n ?? data.usage?.prompt_tokens ?? null,
      promptMs: t.prompt_ms != null ? Number(t.prompt_ms.toFixed(1)) : null,
      promptTokPerSec: t.prompt_per_second != null ? Number(t.prompt_per_second.toFixed(1)) : null,
      predictedTokens: t.predicted_n ?? data.usage?.completion_tokens ?? null,
      genTokPerSec: t.predicted_per_second != null ? Number(t.predicted_per_second.toFixed(1)) : null,
      preview: String(data.choices?.[0]?.message?.content || "").slice(0, 140),
    };
  } catch (err) {
    return { id, label, ok: false, error: err.message, loadMs, peakUsedMiB, minFreeMiB };
  } finally {
    killTree(child);
    await pause(2000);
  }
}

async function main() {
  if (isGamingActive()) {
    console.error("ABORT: watched game active");
    process.exit(2);
  }

  const codingMessages = [
    { role: "system", content: "You are a precise code editor. Return only the updated JS function." },
    {
      role: "user",
      content: "Update parseJsonSafe(raw) to trim raw input, wrap JSON.parse in try/catch, and return { ok, value, error }.",
    },
  ];
  const chatMessages = [
    { role: "system", content: "You are Mana, an engineering and desktop companion on RTX 5080. Keep replies concise." },
    { role: "user", content: "Give a three-bullet status check on CUDA headroom, prefix caching, and voice latency." },
  ];
  const longCtxFiller = "Session telemetry event: latency=12ms vram_free=10900MiB status=ok. ".repeat(40);
  const ctxMessages = [{ role: "user", content: `${longCtxFiller}\nSummarize health in one short line.` }];

  const cases = [
    {
      id: 5,
      label: "#5 bonsai25_27b_pq2_base",
      bin: PRISM_LLAMA_SERVER,
      useLoadMode: true,
      modelPath: path.join(WEIGHTS_DIR, "Ternary-Bonsai-2.5-27B-PQ2_0-mtp.gguf"),
      extraArgs: ["-c", "16384", "-ctk", "q4_0", "-ctv", "q4_0"],
      messages: codingMessages,
    },
    {
      id: 5,
      label: "#5 bonsai25_27b_pq2_mtp",
      bin: PRISM_LLAMA_SERVER,
      useLoadMode: true,
      modelPath: path.join(WEIGHTS_DIR, "Ternary-Bonsai-2.5-27B-PQ2_0-mtp.gguf"),
      extraArgs: ["-c", "16384", "-ctk", "q4_0", "-ctv", "q4_0", "--spec-type", "draft-mtp"],
      messages: codingMessages,
    },
    {
      id: 11,
      label: "#11 twil_8b_chat_16k",
      modelPath: path.join(WEIGHTS_DIR, "TwIL-8B.Q4_K_M.gguf"),
      extraArgs: ["-c", "16384", "-ctk", "q4_0", "-ctv", "q4_0", "--cache-reuse", "256"],
      messages: chatMessages,
    },
    {
      id: 11,
      label: "#11 twil_8b_code_16k",
      modelPath: path.join(WEIGHTS_DIR, "TwIL-8B.Q4_K_M.gguf"),
      extraArgs: ["-c", "16384", "-ctk", "q4_0", "-ctv", "q4_0", "--spec-type", "ngram-simple"],
      messages: codingMessages,
    },
    {
      id: 16,
      label: "#16 qwen35_9b_mtp_base_16k",
      modelPath: path.join(WEIGHTS_DIR, "Qwen3.5-9B-MTP-IQ4_XS.gguf"),
      extraArgs: ["-c", "16384", "-ctk", "q4_0", "-ctv", "q4_0"],
      messages: codingMessages,
    },
    {
      id: 16,
      label: "#16 qwen35_9b_mtp_draft_16k",
      modelPath: path.join(WEIGHTS_DIR, "Qwen3.5-9B-MTP-IQ4_XS.gguf"),
      extraArgs: ["-c", "16384", "-ctk", "q4_0", "-ctv", "q4_0", "--spec-type", "draft-mtp"],
      messages: codingMessages,
    },
    {
      id: 17,
      label: "#17 deepseek_v2_lite_16k",
      modelPath: path.join(WEIGHTS_DIR, "DeepSeek-Coder-V2-Lite-Instruct-IQ4_XS.gguf"),
      extraArgs: ["-c", "16384", "-ctk", "q4_0", "-ctv", "q4_0"],
      messages: codingMessages,
    },
    {
      id: 17,
      label: "#17 deepseek_v2_lite_131k",
      modelPath: path.join(WEIGHTS_DIR, "DeepSeek-Coder-V2-Lite-Instruct-IQ4_XS.gguf"),
      extraArgs: ["-c", "131072", "-ctk", "q4_0", "-ctv", "q4_0"],
      messages: ctxMessages,
      maxTokens: 64,
    },
    {
      id: 22,
      label: "#22 falcon_h1r_7b_16k",
      modelPath: path.join(WEIGHTS_DIR, "Falcon-H1R-7B-Q4_K_M.gguf"),
      extraArgs: ["-c", "16384", "-ctk", "q4_0", "-ctv", "q4_0"],
      messages: codingMessages,
    },
    {
      id: 22,
      label: "#22 falcon_h1r_7b_131k",
      modelPath: path.join(WEIGHTS_DIR, "Falcon-H1R-7B-Q4_K_M.gguf"),
      extraArgs: ["-c", "131072", "-ctk", "q4_0", "-ctv", "q4_0"],
      messages: ctxMessages,
      maxTokens: 64,
    },
  ];

  const only5 = process.argv.includes("--only-5");
  const outPath = path.join(__dirname, "results", "live-candidates-2026-11-29.json");
  const idleGpu = sampleGpuMemory();
  const activeCases = only5 ? cases.filter((c) => c.id === 5) : cases;
  const freshResults = [];
  for (const c of activeCases) {
    freshResults.push(await runCase(c));
  }
  let results = freshResults;
  if (only5 && fs.existsSync(outPath)) {
    const prev = JSON.parse(fs.readFileSync(outPath, "utf8"));
    results = [...freshResults, ...(prev.results || []).filter((r) => r.id !== 5)];
  }
  const endGpu = sampleGpuMemory();

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify({ generatedAt: new Date().toISOString(), idleGpu, endGpu, results }, null, 2) + "\n", "utf8");

  console.log("\n=== CANDIDATE LLM BENCHMARK SUMMARY ===");
  for (const r of results) {
    console.log(
      r.ok
        ? `${r.label}: load=${r.loadMs}ms peak=${r.peakUsedMiB}MiB free=${r.minFreeMiB}MiB prompt=${r.promptMs}ms gen=${r.genTokPerSec}tok/s`
        : `${r.label}: FAILED (${r.error})`,
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
