"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  DEFAULT_SEMANTIC_GLOSSARY,
  createSemanticDataLayer,
} = require("../ai/analysis-tool-source");

test("#39 NVIDIA Semantic Data Layer resolves known telemetry/benchmark schema columns cleanly", () => {
  assert.ok(DEFAULT_SEMANTIC_GLOSSARY.wer);
  const layer = createSemanticDataLayer();
  layer.registerColumn("kv_cache_mb", { unit: "MB", meaning: "KV cache allocation at configured context" });
  const ctx = layer.formatGlossaryContext(["vram_mib", "wer", "kv_cache_mb", "unknown_col"]);
  assert.match(ctx, /vram_mib \(MiB\)/);
  assert.match(ctx, /wer \(ratio \[0\.\.1\]\)/);
  assert.match(ctx, /kv_cache_mb \(MB\)/);
  assert.doesNotMatch(ctx, /unknown_col/);
});

test("Wave 4 selective/horizon spike memos and Python PoCs exist on disk", () => {
  const root = path.resolve(__dirname, "../..");
  const expected = [
    "docs/spikes/64-kumo-diskgraph-eval.md",
    "docs/spikes/81-secondary-persona-prototyping-eval.md",
    "docs/spikes/85-minimind3-64m-router.md",
    "docs/spikes/frontier-horizon-memos.md",
    "tools/spikes/minimind-router/router_poc.py",
    "tools/spikes/platos-key/procrustes_poc.py",
    "tools/spikes/platos-key/test_procrustes_poc.py",
  ];
  for (const rel of expected) {
    assert.equal(fs.existsSync(path.join(root, rel)), true, `Missing Wave 4 artifact: ${rel}`);
  }
});
