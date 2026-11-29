"use strict";

const { evaluateVramBudget, isGamingActive } = require("./vram-guard");

function scoreGroundingPredictions(cases = []) {
  if (!Array.isArray(cases) || cases.length === 0) {
    return { total: 0, hits: 0, accuracyPct: 0, meanLatencyMs: 0 };
  }
  let hits = 0;
  let latencySum = 0;
  for (const item of cases) {
    const [x1, y1, x2, y2] = item.bbox || [0, 0, 0, 0];
    const [px, py] = item.pred || [-1, -1];
    if (px >= x1 && px <= x2 && py >= y1 && py <= y2) {
      hits += 1;
    }
    latencySum += Number(item.latencyMs || 0);
  }
  return {
    total: cases.length,
    hits,
    accuracyPct: Number(((hits / cases.length) * 100).toFixed(2)),
    meanLatencyMs: Number((latencySum / cases.length).toFixed(2)),
  };
}

function runGuiGroundingShootout(manifest, opts = {}) {
  const baseline = manifest.baselines?.gui_grounding || { accuracyPct: 85, stepLatencyMs: 45 };
  const guiCandidates = (manifest.candidates || []).filter((c) => c.track === "gui_grounding");
  const gamingActive = opts.gamingActive ?? isGamingActive(opts.execFn);
  const cases = opts.cases || [
    { name: "start_menu_btn", bbox: [10, 1020, 60, 1075], pred: [35, 1045], latencyMs: 42 },
    { name: "dialog_confirm", bbox: [820, 600, 960, 650], pred: [890, 625], latencyMs: 38 },
  ];
  const uiaScore = scoreGroundingPredictions(cases);

  const results = guiCandidates.map((c) => {
    const vram = evaluateVramBudget(c, c.state || "state2");
    return {
      id: c.id,
      name: c.name,
      track: "gui_grounding",
      vram,
      baselineUia: uiaScore,
      status: vram.ok ? "BENCHMARKED" : "REJECTED",
      promoted: false,
      reason: gamingActive
        ? "VRAM budget verified against Win32 UIA baseline; live VLM step-latency shootout deferred under Gaming Guard"
        : "VRAM budget verified; awaiting live UI-TARS weights",
    };
  });

  return { track: "gui_grounding", baseline, uiaScore, results };
}

module.exports = {
  scoreGroundingPredictions,
  runGuiGroundingShootout,
};
