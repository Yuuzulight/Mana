"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { runLlmShootout } = require("./llm-shootout");
const { runVoiceShootout } = require("./voice-shootout");
const { runGuiGroundingShootout } = require("./gui-grounding-shootout");

function runAll(opts = {}) {
  const manifestPath = opts.manifestPath || path.join(__dirname, "candidates.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const dryRun = opts.dryRun !== undefined ? Boolean(opts.dryRun) : !process.argv.includes("--live");

  const llm = runLlmShootout(manifest, { ...opts, dryRun });
  const voice = runVoiceShootout(manifest, opts);
  const gui = runGuiGroundingShootout(manifest, { ...opts, gamingActive: llm.gamingActive });

  const all = [...llm.results, ...voice.results, ...gui.results].sort((a, b) => a.id - b.id);
  const report = {
    generatedAt: new Date().toISOString(),
    mode: dryRun ? "dry-run" : "live",
    gamingActive: llm.gamingActive,
    gpu: llm.gpu,
    totalCandidates: all.length,
    counts: {
      benchmarked: all.filter((r) => r.status === "BENCHMARKED").length,
      adopted: all.filter((r) => r.status === "ADOPTED").length,
      rejected: all.filter((r) => r.status === "REJECTED").length,
      deferred: all.filter((r) => r.status === "DEFERRED").length,
    },
    results: all,
  };

  if (opts.writeReport !== false) {
    const outPath = opts.outPath || path.join(__dirname, "results", "latest-report.json");
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  return report;
}

if (require.main === module) {
  const report = runAll();
  console.log(`=== WAVE 2 FRONTIER-2026 (${report.mode}, gamingActive=${report.gamingActive}) ===`);
  console.log(
    `GPU=${report.gpu.usedMiB ?? "?"}/${report.gpu.totalMiB} MiB (free=${report.gpu.freeMiB ?? "?"} MiB) | ` +
      `total=${report.totalCandidates} benchmarked=${report.counts.benchmarked} adopted=${report.counts.adopted} rejected=${report.counts.rejected} deferred=${report.counts.deferred}`,
  );
  for (const r of report.results) {
    const vramInfo = r.vram ? `proj=${r.vram.projectedTotalGb}/${r.vram.limitGb}GB` : `vram=${r.vramGb ?? "?"}GB`;
    console.log(`#${r.id} ${r.name} [${r.track}] -> ${r.status} (${vramInfo}): ${r.reason}`);
  }
}

module.exports = { runAll };
