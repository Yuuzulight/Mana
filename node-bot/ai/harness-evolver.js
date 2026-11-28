"use strict";

// Wave 1B #29: Google Harness-Only Self-Improvement.
// Proposes bounded prompt / tool-description mutations and promotes a variant
// ONLY when DuetBench-2 / behavior-eval passRate improves (or stays equal with
// lower token cost) with zero regressions — without modifying model weights.

function createHarnessEvolver({ evaluate, baselineConfig = {}, maxCandidates = 5 } = {}) {
  if (typeof evaluate !== "function") {
    throw new Error("evaluate function is required");
  }

  let activeConfig = { ...baselineConfig };
  const history = [];

  async function evolve(mutations = []) {
    const baseline = await evaluate(activeConfig);
    const basePass = Number(baseline?.passRate ?? 0);
    const baseTokens = Number(baseline?.avgTokens ?? Infinity);
    let best = null;

    for (const candidate of (Array.isArray(mutations) ? mutations : []).slice(0, maxCandidates)) {
      const nextConfig = { ...activeConfig, ...candidate.patch };
      const metrics = await evaluate(nextConfig);
      const passRate = Number(metrics?.passRate ?? 0);
      const regressions = Array.isArray(metrics?.regressions) ? metrics.regressions : [];
      const avgTokens = Number(metrics?.avgTokens ?? Infinity);
      const strictlyBetter =
        regressions.length === 0 &&
        (passRate > basePass || (passRate === basePass && avgTokens < baseTokens));

      const record = {
        id: candidate.id || `cand-${history.length + 1}`,
        passRate,
        avgTokens,
        regressions,
        accepted: strictlyBetter,
      };
      history.push(record);

      if (strictlyBetter && (!best || passRate > best.metrics.passRate || (passRate === best.metrics.passRate && avgTokens < best.metrics.avgTokens))) {
        best = { candidate, nextConfig, metrics: record };
      }
    }

    if (best) {
      const previousConfig = activeConfig;
      activeConfig = best.nextConfig;
      return { promoted: true, config: activeConfig, previousConfig, winner: best.metrics, baseline };
    }
    return { promoted: false, config: activeConfig, winner: null, baseline };
  }

  function rollback(previousConfig) {
    if (previousConfig && typeof previousConfig === "object") {
      activeConfig = { ...previousConfig };
    }
    return activeConfig;
  }

  return {
    evolve,
    rollback,
    getConfig: () => ({ ...activeConfig }),
    getHistory: () => [...history],
  };
}

module.exports = { createHarnessEvolver };
