#!/usr/bin/env node
"use strict";

const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { isGamingActive, sampleGpuMemory } = require("./vram-guard");

const MAIN_TOOLS = "D:\\Mana\\tools";
const LLAMA_SERVER_BIN = path.join(MAIN_TOOLS, "llama", "llama-b10507-bin-win-cuda-12.4-x64", "llama-server.exe");
const GGUF_DIR = path.join(MAIN_TOOLS, "llama", "gguf-models");
const PORT = 18092;
const MIN_FREE_MIB = 1024;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

function killTree(child) {
  if (!child || !child.pid) return;
  try {
    child.kill("SIGKILL");
  } catch {}
  try {
    execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 5000 });
  } catch {}
}

function attachTracker(child) {
  const tracker = { exited: false, exitCode: null, tail: "" };
  child.stdout?.on("data", (d) => { tracker.tail = (tracker.tail + d.toString()).slice(-1500); });
  child.stderr?.on("data", (d) => { tracker.tail = (tracker.tail + d.toString()).slice(-1500); });
  child.on("close", (code) => { tracker.exited = true; tracker.exitCode = code; });
  return tracker;
}

async function pollHealth(url, timeoutMs, tracker, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (tracker.exited) throw new Error(`${label} exited (${tracker.exitCode}): ${tracker.tail.slice(-300)}`);
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (resp.ok) return;
    } catch {}
    await pause(250);
  }
  throw new Error(`${label} health timeout`);
}

async function benchModel({ label, modelPath, extraArgs = [], messages, maxTokens = 160 }) {
  if (isGamingActive()) throw new Error(`Gaming Guard active during ${label}`);
  if (!fs.existsSync(modelPath)) return { label, ok: false, error: `Missing ${modelPath}` };
  const preGpu = sampleGpuMemory();
  if (preGpu.available && preGpu.freeMiB < MIN_FREE_MIB) throw new Error(`VRAM low before ${label}`);

  const args = [
    "-m", modelPath,
    "--host", "127.0.0.1",
    "--port", String(PORT),
    "--no-webui",
    "--reasoning", "off",
    "--no-mmap",
    "-ngl", "99",
    "-t", "4",
    "-fa", "on",
    "-c", "16384",
    ...extraArgs,
  ];

  console.log(`[GGUF-AB] Running ${label}...`);
  const t0 = Date.now();
  const child = spawn(LLAMA_SERVER_BIN, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const tracker = attachTracker(child);
  let peakUsedMiB = preGpu.usedMiB || 0;
  let minFreeMiB = preGpu.freeMiB || 16303;
  try {
    await pollHealth(`http://127.0.0.1:${PORT}/health`, 90000, tracker, label);
    const loadMs = Date.now() - t0;
    const gLoad = sampleGpuMemory();
    if (gLoad.available) {
      peakUsedMiB = Math.max(peakUsedMiB, gLoad.usedMiB);
      minFreeMiB = Math.min(minFreeMiB, gLoad.freeMiB);
    }

    const tReq = Date.now();
    const resp = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "local", messages, max_tokens: maxTokens, temperature: 0, stream: false }),
      signal: AbortSignal.timeout(90000),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
    const data = await resp.json();
    const gReq = sampleGpuMemory();
    if (gReq.available) {
      peakUsedMiB = Math.max(peakUsedMiB, gReq.usedMiB);
      minFreeMiB = Math.min(minFreeMiB, gReq.freeMiB);
      if (gReq.freeMiB < MIN_FREE_MIB) throw new Error(`VRAM cap violated (${label}): free=${gReq.freeMiB}`);
    }
    const t = data.timings || {};
    return {
      label,
      ok: true,
      model: path.basename(modelPath),
      loadMs,
      wallMs: Date.now() - tReq,
      peakUsedMiB,
      vramDeltaMiB: preGpu.usedMiB != null ? peakUsedMiB - preGpu.usedMiB : null,
      minFreeMiB,
      promptTokens: t.prompt_n ?? data.usage?.prompt_tokens ?? null,
      promptMs: t.prompt_ms != null ? Number(t.prompt_ms.toFixed(1)) : null,
      predictedTokens: t.predicted_n ?? data.usage?.completion_tokens ?? null,
      genTokPerSec: t.predicted_per_second != null ? Number(t.predicted_per_second.toFixed(1)) : null,
    };
  } finally {
    killTree(child);
    await pause(1800);
  }
}

async function main() {
  if (isGamingActive()) {
    console.error("ABORT: watched game active");
    process.exit(2);
  }
  const chatMessages = [
    { role: "system", content: "You are Mana, an engineering and desktop companion on RTX 5080. Keep replies crisp." },
    { role: "user", content: "Give a three-bullet status check on CUDA headroom, prefix caching, and voice latency." },
  ];
  const coderMessages = [
    { role: "system", content: "You are a precise code editor. Return only the updated JS function." },
    {
      role: "user",
      content: "Update parseJsonSafe(raw) to trim input, guard JSON.parse in try/catch, and return { ok, value, error }.",
    },
  ];
  const cases = [
    { label: "resident_qwen35_9b_heretic_v2", modelPath: path.join(GGUF_DIR, "Qwen3.5-9B-heretic-v2-Q4_K_M.gguf"), extraArgs: ["--cache-reuse", "256", "-ctk", "q4_0", "-ctv", "q4_0"], messages: chatMessages },
    { label: "resident_qwen35_9b_base", modelPath: path.join(GGUF_DIR, "Qwen3.5-9B-Q4_K_M.gguf"), extraArgs: ["--cache-reuse", "256", "-ctk", "q4_0", "-ctv", "q4_0"], messages: chatMessages },
    { label: "coder_7b_mana_imat_ngram", modelPath: path.join(GGUF_DIR, "qwen2.5-coder-7b-instruct-mana-imat-Q4_K_M.gguf"), extraArgs: ["--cache-reuse", "256", "-ctk", "q4_0", "-ctv", "q4_0", "--spec-type", "ngram-simple"], messages: coderMessages },
    { label: "coder_14b_q4km_ngram", modelPath: path.join(GGUF_DIR, "Qwen2.5-Coder-14B-Instruct-Q4_K_M.gguf"), extraArgs: ["--cache-reuse", "256", "-ctk", "q4_0", "-ctv", "q4_0", "--spec-type", "ngram-simple"], messages: coderMessages },
  ];

  const idleGpu = sampleGpuMemory();
  const results = [];
  for (const c of cases) {
    results.push(await benchModel(c));
  }
  const endGpu = sampleGpuMemory();
  const outPath = path.join(__dirname, "results", "local-gguf-ab-2026-11-29.json");
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify({ generatedAt: new Date().toISOString(), idleGpu, endGpu, results }, null, 2) + "\n", "utf8");
  for (const r of results) {
    console.log(r.ok ? `${r.label}: load=${r.loadMs}ms peak=${r.peakUsedMiB}MiB free=${r.minFreeMiB}MiB gen=${r.genTokPerSec}tok/s` : `${r.label}: ERR ${r.error}`);
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
