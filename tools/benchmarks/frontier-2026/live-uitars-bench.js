#!/usr/bin/env node
"use strict";

const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { isGamingActive, sampleGpuMemory } = require("./vram-guard");

const MAIN_LLAMA_SERVER = "D:\\Mana\\tools\\llama\\llama-b10507-bin-win-cuda-12.4-x64\\llama-server.exe";
const MODEL_PATH = "D:\\cache\\frontier-weights\\UI-TARS-1.5-7B.Q4_K_M.gguf";
const MMPROJ_PATH = "D:\\cache\\frontier-weights\\UI-TARS-1.5-7B.mmproj-Q8_0.gguf";
const PYTHON_BIN = "D:\\Mana\\tools\\qwen3-tts\\.venv\\Scripts\\python.exe";
const PORT = 18096;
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

async function pollHealth(url, timeoutMs, tracker) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (tracker.exited) throw new Error(`UI-TARS server exited (${tracker.exitCode}): ${tracker.tail.slice(-300)}`);
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (resp.ok) return;
    } catch {}
    await pause(300);
  }
  throw new Error("UI-TARS server health timeout");
}

function generateTestScreenshots(outDir) {
  const cases = [
    { id: "save_btn", targetLabel: "Save Config", bbox: [980, 610, 1180, 670], bg: [24, 28, 36], boxColor: [56, 139, 253] },
    { id: "run_tests_btn", targetLabel: "Run Tests", bbox: [80, 90, 260, 145], bg: [18, 22, 28], boxColor: [46, 160, 67] },
    { id: "search_input", targetLabel: "Search box", bbox: [380, 35, 900, 85], bg: [30, 34, 42], boxColor: [210, 218, 230] },
    { id: "settings_gear", targetLabel: "Settings icon in top right", bbox: [1190, 25, 1250, 75], bg: [20, 24, 30], boxColor: [240, 180, 41] },
    { id: "approve_pr", targetLabel: "Approve PR button", bbox: [520, 340, 760, 405], bg: [22, 27, 34], boxColor: [35, 134, 54] },
    { id: "close_modal", targetLabel: "Close X button", bbox: [860, 150, 910, 195], bg: [28, 32, 40], boxColor: [218, 54, 51] },
  ];
  const py = `
import json, pathlib, zlib, struct
out_dir = pathlib.Path(${JSON.stringify(outDir)})
cases = json.loads(${JSON.stringify(JSON.stringify(cases))})

def write_png(path, width, height, rgb_fn):
    rows = []
    for y in range(height):
        row = bytearray([0])
        for x in range(width):
            r, g, b = rgb_fn(x, y)
            row.extend((r, g, b))
        rows.append(bytes(row))
    raw = b"".join(rows)
    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xffffffff)
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    png = b"\\x89PNG\\r\\n\\x1a\\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw, 1)) + chunk(b"IEND", b"")
    path.write_bytes(png)

for c in cases:
    x1, y1, x2, y2 = c["bbox"]
    bg = tuple(c["bg"])
    fg = tuple(c["boxColor"])
    def px(x, y):
        if x1 <= x <= x2 and y1 <= y <= y2:
            return fg
        if x1 - 4 <= x <= x2 + 4 and y1 - 4 <= y <= y2 + 4:
            return (255, 255, 255)
        if 40 <= y <= 44:
            return (70, 76, 86)
        return bg
    write_png(out_dir / f"{c['id']}.png", 1280, 720, px)
print("GENERATED", len(cases))
`;
  execFileSync(PYTHON_BIN, ["-c", py], { encoding: "utf8", windowsHide: true, timeout: 60000 });
  return cases;
}

function parseCoords(text, width = 1280, height = 720) {
  const s = String(text || "");
  // Match UI-TARS formats: point='(x,y)', click(start_box='(x,y)'), [x, y], (x, y)
  const m =
    s.match(/\(\s*(\d{1,4}(?:\.\d+)?)\s*,\s*(\d{1,4}(?:\.\d+)?)\s*\)/) ||
    s.match(/\[\s*(\d{1,4}(?:\.\d+)?)\s*,\s*(\d{1,4}(?:\.\d+)?)\s*\]/);
  if (!m) return null;
  let x = Number(m[1]);
  let y = Number(m[2]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  // Normalize 0..1000 space vs pixel space only if values look normalized and clearly outside box? Check raw pixel first; if <=1000 note Qwen2.5-VL native is pixels for UI-TARS-1.5
  return { x: Math.round(x), y: Math.round(y), rawMatch: m[0] };
}

async function main() {
  if (isGamingActive()) {
    console.error("ABORT: watched game active");
    process.exit(2);
  }
  const tmpDir = fs.mkdtempSync(path.join("D:\\cache\\tmp", "uitars-bench-"));
  const cases = generateTestScreenshots(tmpDir);
  const preGpu = sampleGpuMemory();
  if (preGpu.available && preGpu.freeMiB < MIN_FREE_MIB) {
    throw new Error(`Low VRAM before UI-TARS: free=${preGpu.freeMiB}`);
  }

  const args = [
    "-m", MODEL_PATH,
    "--mmproj", MMPROJ_PATH,
    "--host", "127.0.0.1",
    "--port", String(PORT),
    "--no-webui",
    "--no-mmap",
    "--jinja",
    "-ngl", "99",
    "-c", "8192",
    "-t", "4",
    "-fa", "on",
    "-ctk", "q4_0",
    "-ctv", "q4_0",
  ];

  console.log("[UI-TARS] Starting UI-TARS-1.5-7B + mmproj on RTX 5080...");
  const tSpawn = Date.now();
  const child = spawn(MAIN_LLAMA_SERVER, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const tracker = { exited: false, exitCode: null, tail: "" };
  child.stdout?.on("data", (d) => { tracker.tail = (tracker.tail + d.toString()).slice(-2000); });
  child.stderr?.on("data", (d) => { tracker.tail = (tracker.tail + d.toString()).slice(-2000); });
  child.on("close", (code) => { tracker.exited = true; tracker.exitCode = code; });

  let peakUsedMiB = preGpu.usedMiB || 0;
  let minFreeMiB = preGpu.freeMiB || 16303;
  let loadMs = 0;

  try {
    await pollHealth(`http://127.0.0.1:${PORT}/health`, 120000, tracker);
    loadMs = Date.now() - tSpawn;
    const g0 = sampleGpuMemory();
    if (g0.available) {
      peakUsedMiB = Math.max(peakUsedMiB, g0.usedMiB);
      minFreeMiB = Math.min(minFreeMiB, g0.freeMiB);
    }

    const stepResults = [];
    for (const c of cases) {
      const b64 = fs.readFileSync(path.join(tmpDir, `${c.id}.png`)).toString("base64");
      const prompt = `This screenshot is 1280x720 pixels. Locate the highlighted UI element (${c.targetLabel}) and output ONLY its click coordinate as (x,y) in pixels.`;
      const tReq = Date.now();
      const resp = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "local",
          messages: [{
            role: "user",
            content: [
              { type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } },
              { type: "text", text: prompt },
            ],
          }],
          max_tokens: 48,
          temperature: 0,
        }),
        signal: AbortSignal.timeout(60000),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
      const data = await resp.json();
      const latencyMs = Date.now() - tReq;
      const gStep = sampleGpuMemory();
      if (gStep.available) {
        peakUsedMiB = Math.max(peakUsedMiB, gStep.usedMiB);
        minFreeMiB = Math.min(minFreeMiB, gStep.freeMiB);
      }
      const reply = String(data.choices?.[0]?.message?.content || "").trim();
      const pt = parseCoords(reply);
      const [x1, y1, x2, y2] = c.bbox;
      const inBox = Boolean(pt && pt.x >= x1 && pt.x <= x2 && pt.y >= y1 && pt.y <= y2);
      const in1000Box = Boolean(
        pt &&
          Math.round((pt.x / 1000) * 1280) >= x1 &&
          Math.round((pt.x / 1000) * 1280) <= x2 &&
          Math.round((pt.y / 1000) * 720) >= y1 &&
          Math.round((pt.y / 1000) * 720) <= y2,
      );
      stepResults.push({
        id: c.id,
        targetLabel: c.targetLabel,
        bbox: c.bbox,
        reply,
        parsed: pt,
        inPixelBox: inBox,
        inNorm1000Box: in1000Box,
        correct: inBox || in1000Box,
        latencyMs,
      });
    }

    const correctCount = stepResults.filter((s) => s.correct).length;
    const accuracyPct = Number(((correctCount / stepResults.length) * 100).toFixed(1));
    const meanLatencyMs = Math.round(stepResults.reduce((s, r) => s + r.latencyMs, 0) / stepResults.length);

    const report = {
      item: 78,
      model: path.basename(MODEL_PATH),
      mmproj: path.basename(MMPROJ_PATH),
      ok: true,
      loadMs,
      peakUsedMiB,
      vramDeltaMiB: preGpu.usedMiB != null ? peakUsedMiB - preGpu.usedMiB : null,
      minFreeMiB,
      accuracyPct,
      correctCount,
      totalCases: stepResults.length,
      meanLatencyMs,
      steps: stepResults,
      baselineComparison: {
        name: "DesktopActions.cs (Win32 UIA)",
        accuracyPct: 85.0,
        stepLatencyMs: 45,
        vramDeltaMiB: 0,
      },
    };
    const outPath = path.join(__dirname, "results", "live-uitars-2026-11-29.json");
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
    console.log(`UI-TARS: load=${loadMs}ms peak=${peakUsedMiB}MiB (+${report.vramDeltaMiB}MiB) acc=${accuracyPct}% meanLatency=${meanLatencyMs}ms`);
  } finally {
    killTree(child);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await pause(2000);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
