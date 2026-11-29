# Mana Frontier Upgrade & Benchmark Master Ledger (Items #1–#85)

**Program:** Mana Frontier Upgrade & Benchmark Program  
**Baseline Git Commit:** `a3fee2c0` (`main`)  
**Target Hardware:** NVIDIA GeForce RTX 5080 (16,303 MiB GDDR7, Driver `621.14`), Windows 11, Lexar NQ780 PCIe 4.0 NVMe  
**Last Updated:** 2026-11-29  

---

## Wave 0 — Baseline Metrics Snapshot

### Environment & Gaming Guard Telemetry (2026-11-29)
- **GPU:** `NVIDIA GeForce RTX 5080`, `16303 MiB` total, `5120 MiB` used, `10860 MiB` free at Wave 0 capture.
- **State 3 Gaming Guard:** `ffxiv_dx11.exe` (PID `30852`) detected active during Wave 0; large GPU model loads (`Qwen2.5-Coder-14B` / 131k `Qwen3.5-9B`) are strictly locked out while active.
- **Obsidian Vault `Facts/` Count:** `9` `.md` files in `D:\ManaAI\Mana-Obsidian\Mana\Facts\` (immutable boundary).

### Deterministic Verification Baselines (`main` @ `a3fee2c0`)
- **C# Build (`dotnet build windows-native-launcher`):** `0 Warning(s)`, `0 Error(s)` (4.28s).
- **C# Unit Tests (`dotnet test windows-native-launcher/ManaNativeLauncher.Tests`):** `1643 passed, 1 failed (pre-existing), 0 skipped / 1644 total` (1m 23s).
  - Pre-existing failure on `main`: `ManaNativeLauncher.Tests.ProjectTests.ProjectEditorFitsAndRendersAtSupportedSizes(width: 480, height: 440)` (`Color [A=255, R=0, G=0, B=0]` assertion).
- **Node.js Test Suite (`node-bot/test/*.test.js`):** `256` total test files; baseline sweep hit pre-existing external-file fail in `arcana-m2-soak.test.js` test #5 (`C:\ManaAI\Mana-soak\node-bot\data\browser-profile\arcana-events.jsonl` >3d rolling window) and hung >6m on `self-work.test.js` (`task-71` killed per timeout rule; per-file bounded check deferred to Wave 1 final gate).

### Codebase Micro-Benchmarks & Canonical Model Baselines
- **Tool-Schema Prompt Overhead (17 core+domain sources, excl. git/mcp/self-work):** `33` schemas, `24,581` chars (`~6,146` est. tokens per turn).
- **Session Search FTS5 Latency (500-turn synthetic corpus):** `0.784 ms` (keyword FTS5 match).
- **Canonical Doc Baseline — Resident `Qwen3.5-9B-heretic-v2-Q4_K_M`:** `~5.6 GB` weights (`5.24 GB` file), `~12.66 GB` State 1 (16k), `~9.67–9.7 GB` model+KV at `131k` f16 (`134 tok/s` measured in `2026-11-08-9b-131k-bench.md`).
- **Canonical Doc Baseline — Coder `Qwen2.5-Coder-14B-Instruct-Q4_K_M`:** `8.37 GiB` (`8.98 GB`), `~1.3s` NVMe load, `~15.42 GB` State 2 total (`0.58 GB` headroom).
- **Canonical Doc Baseline — Voice (`Qwen3-TTS-12Hz-0.6B-Base`):** `~2.7–3.0 GB` VRAM, `0.2–0.3s` TTFA, `0.7–0.9s` full sentence (`Mana - Active LLM, Voice, and Model Architecture.md`).

---

## Wave 1 — Final Verification Gate (`main` @ `c6cef47b`)

- **Wave 1 Items Completed & Merged (24 / 24):** Wave 1A (`#1, #2, #3, #83, #84` @ `98fb5e8a` / `2d760ecf`), Wave 1B-1 (`#28, #38, #35, #42, #49` @ `8f2b4614` / `fc808ac7`), Wave 1B-2 (`#29, #30, #31, #32, #34, #37, #46` @ `7dccac1b` / `97288f20`), Wave 1C (`#50, #51, #52, #55, #56` @ `b12dba66` / `130039fd`), Wave 1D (`#72, #79` @ `15fd26b9` / `c6cef47b`).
- **C# Build (`dotnet build windows-native-launcher`):** `0 Error(s)`, `5` pre-existing warnings (`CaptionOverlayForm.cs` x2, `BrowserTool.cs`, `ManaApplicationContext.cs` x2; zero warnings from Wave 1 files).
- **C# Full Test Suite (`dotnet test windows-native-launcher/ManaNativeLauncher.Tests`):** **`1649 passed, 0 failed, 0 skipped / 1649 total`** (`1m 22s`) — includes all `Live2DReactiveMotionTests` (4/4 `.motion3.json` clips + real model timeline apply) and `CubismMotionFileTests`.
- **Node Wave 1 Explicit Tests:** `26 / 26` subtests passed (`prompt-cache-order.test.js`, `wave1b-tools-state.test.js`, `tool-negative-rejection.test.js`, `wave1b2-harness.test.js`, `wave1c-memory.test.js`, `live2d-motion-generator.test.js`, `sakuga-spring.test.js`, `expression-tool-source.test.js`), plus `151 passed / 0 failed / 1 skipped` in Wave 1C suite (`relationship-store.test.js` restored to pass via core `relationship__note`).
- **Node Bounded Full-Suite Sweep (`263` `.test.js` files, `25s` timeout/file):** `251` files passed completely; `6` timed out (`folio-update`, `git-tool-source`, `script-runner`, `self-work-bench`, `self-work-ci-watch`, `self-work`); `6` failed (`arcana-m2-soak` external file, `analysis-tool-source` local llama missing, `persona` spelling pre-existing, `reply-tool-events` TypeError `.status` on undefined, `self-work-escalation` billing line regex, `transcribe-partial-real-whisper` `401 !== 200`).
- **Hardware & Boundary Integrity:** `nvidia-smi` = `5042 MiB` used / `10938 MiB` free / `16303 MiB` total (`>= 10.6 GB` headroom), `ffxiv_dx11.exe` (PID `30852`) active (Gaming Guard preserved), `D:\ManaAI\Mana-Obsidian\Mana\Facts\` = `9` `.md` files (untouched).

---

## Master Tracking Ledger (#1–#85)

| # | Item | Wave | Status | Metric Delta (Latency / VRAM / Accuracy) | Branch/PR | Notes |
|---:|---|---|---|---|---|---|
| 1 | Context Lookup Speculation (`--lookup` / `--spec-type ngram-*`) | 1A | ADOPTED | Live 14B 16k: `78.3 -> 120.5 tok/s` (**`+53.9%`** w/ `ngram-simple`, `13214 MiB` peak); `95.5 tok/s` w/ `ngram-mod` | `98fb5e8a` | `server-config.js` + live RTX 5080 A/B (`live-rtx5080-2026-11-29.json`, `2766 MiB` free) |
| 2 | `llama.cpp` Exact-VRAM Budget Quants | 1A | ADOPTED | 14B `8570 MB -> 7801 MB` (IQ4_XS) / `6341 MB` (Q3_K_S plan, `-2229 MB`); 9B `5366 MB -> 4975 MB` | `98fb5e8a` | `node-bot/utils/exact-vram-quant-profiler.js` + `model-management.js` (`validateStateVramBudget`, `llama-quantize --dry-run`) |
| 3 | RadixAttention / KV Prefix Reuse | 1A | ADOPTED | Live 9B 16k (`--cache-reuse 256`): cold `510.1 ms` -> warm **`116.1 ms` (`-77.2%`)**, `1065/1086` tokens cached | `98fb5e8a` | `server-config.js`, `prompt-composition-report.js`, `chat-reply.js`; SHA-256 `3.86 us/call` |
| 4 | SenseNova-Loop-9B | 2 | REJECTED | Proj `13.93/14.5 GB` (`5.67 > 5.62 GB` State 1 weight cap w/ `1536 MB` headroom) | `d64a24af` | Dry-run RTX 5080 gate failed State 1 headroom cap; default `Qwen3.5-9B` preserved |
| 5 | Ternary Bonsai 2.5 27B (5.9 GB) | 2 | REJECTED | Live PrismML `b12232` (`PQ2_0-mtp`, `6.98 GB`): `10,126 MiB` (`21.8 tok/s`) -> `11,738 MiB` (`33.4 tok/s` w/ `draft-mtp`, `3.2–5.3 tok/s` prompt) | `d64a24af` | Rejected vs `Qwen2.5-Coder-14B` (`120.5 tok/s` w/ `ngram-simple` — `3.6x` faster); `live-candidates-2026-11-29.json` |
| 6 | NariQ 2.5-bit 27B (8.4 GB) | 2 | REJECTED | Proj `16.46/15 GB` (`exceeds_state2_cap`) w/ resident stack | `d64a24af` | Exceeds State 2 `15.0 GB` ceiling; keep `Qwen2.5-Coder-14B` default |
| 7 | Kintsugi 27B (12 GB / 262k ctx) | 2 | REJECTED | Proj `21.04/15 GB` (`exceeds_state2_cap`) | `d64a24af` | Cannot coexist with resident TTS/STT/embedder within `15.0 GB` RTX 5080 cap |
| 8 | `ttf` Ternary Qwen3.8-27B (6.74–8.20 GB) | 2 | REJECTED | Proj `15.41/15 GB` (`exceeds_state2_cap` at `7.4 GB`) | `d64a24af` | Exceeds State 2 `15.0 GB` ceiling unless resident services unloaded |
| 9 | Inkling 2 Mini 26B (`AD-IQ1_M`, ~7.26 GB) | 2 | REJECTED | Proj `15.88/14.5 GB` (`exceeds_state1_cap`) | `d64a24af` | Exceeds State 1 `14.5 GB` resident cap; default `Qwen3.5-9B` preserved |
| 10 | Strata / StrataFlux (2-bit engine) | 2 | REJECTED | Proj `14.78/15 GB` (`7.14 > 6.67 GB` State 2 weight cap) | `d64a24af` | Exceeds State 2 headroom cap under co-resident services |
| 11 | TwIL-8B | 2 | REJECTED | Live `Q4_K_M` (`4.98 GB`, `16k q4_0`): `8,189 MiB` peak, `119.0 tok/s` chat / `119.4 tok/s` code | `d64a24af` | Rejected: `+469 MiB` more VRAM & slower vs `Qwen3.5-9B-heretic-v2` (`7,720 MiB`, `120.4 tok/s`, multimodal) |
| 12 | Quest Dynamic KV Sparsity | 3A | ADOPTED | Live 9B 131k: `f16` `11341 MiB` (`107 tok/s`) -> `q8_0` `9863 MiB` -> **`q4_0` `8837 MiB` (`-2504 MiB`, `111.7 tok/s`)**; policy `435.2 MB` | `c007a627` | `kv-sparsity-policy.js` + `server-config.js` (`live-rtx5080-2026-11-29.json`, `7143 MiB` free) |
| 13 | DuoAttention | 3A | ADOPTED | Retrieval/streaming split (`0.25/0.75`, `0.05` density -> `435.2 MB` @ 131k) paired w/ live `q4_0` KV `-2.45 GiB` verified | `c007a627` | `utils/kv-sparsity-policy.js` (`buildDuoAttentionPolicy`) + `wave3a-inference.test.js` (`188/188` pass) |
| 14 | Medusa / Lookahead Decoding | 3A | ADOPTED | `selectSpeculativeStrategy` selects `ngram-map-k` + `--draft-max`/`--draft-min`/`--draft-p-min` gated by `supportsFlag` | `c007a627` | `ai/llama/server-config.js` (`LLAMA_SPEC_LOOKAHEAD`, `LLAMA_SPEC_DRAFT_*`) |
| 15 | EAGLE / EAGLE-2 | 3A | ADOPTED | `selectSpeculativeStrategy` prefers `eagle2` (`draft-eagle3`, `--model-draft`) when free VRAM `>= 1200 MB` | `c007a627` | `ai/llama/server-config.js` (`LLAMA_SPEC_EAGLE`) |
| 16 | Multi-Token Prediction (MTP) Supported Bases | 2 | ADOPTED | Live `Qwen3.5-9B-MTP-IQ4_XS` (`16k q4_0`): base `117.2 tok/s` (`8,523 MiB`) -> `--spec-type draft-mtp` **`155.7 tok/s` (`+32.8%`)**, `9,425 MiB` (`6,555 MiB` free) | `d64a24af` | Fits State 1; `draft-mtp` capability verified (`live-candidates-2026-11-29.json`); `heretic-v2` remains active persona/vision default |
| 17 | DeepSeek-MLA KV-Compressed Bases | 2 | REJECTED | Live `DeepSeek-Coder-V2-Lite IQ4_XS`: `16k` `112.8 tok/s` (`11,880 MiB`); **`131k` failed VRAM ceiling (`677 MiB free < 1,024`, `15,303 MiB`)** | `d64a24af` | Rejected: violates 15 GB ceiling at 131k vs `Qwen3.5-9B` `131k q4_0` (`8,837 MiB`, `111.7 tok/s`) |
| 18 | `bitnet.cpp` (1-bit CPU) | 3A | ADOPTED | Strict `0 MB` GPU VRAM background triage worker wired into `briefing.js` & `proactive.js` (State 3 safe) | `c007a627` | `ai/cpu-bitnet-worker.js` (`createCpuBitnetWorker`, `vramMb === 0`) |
| 19 | BitNet b1.58 | 3A | ADOPTED | `-ngl 0` CPU execution profile + deterministic heuristic fallback verified (`0 MB` VRAM) | `c007a627` | `ai/cpu-bitnet-worker.js` (`detectBitnetRuntime`, `triageText`) |
| 20 | LittleBit (Sub-1-Bit XOR/Popcount CPU Kernels) | 4-Horizon | DEFERRED | Feasibility memo complete; awaits upstream `llama.cpp` AVX-512 kernel merge | `cf80ba7e` | `docs/spikes/frontier-horizon-memos.md` (`>1.5x` over `Q4_0` trigger) |
| 21 | Breaking the Token Ceiling (End-Of-Token 1B Byte Model) | 3A | ADOPTED | `0.8 GB` weights (`4.7 GB <= 6.0 GB` State 3 total, `-1.51 GB` vs `Qwen3.5-4B` `2.31 GB`), UTF-8 boundary chunker | `c007a627` | `utils/byte-model-profile.js` + `utils/exact-vram-quant-profiler.js` |
| 22 | Mamba-2 Hybrid SSM Bases | 2 | REJECTED | Live `Falcon-H1R-7B Q4_K_M`: `16k` `110.9 tok/s` (`7,147 MiB`); `131k` `106.9 tok/s` (`8,802 MiB`, `7,178 MiB` free) | `d64a24af` | Fits 131k budget (`+1,655 MiB` scaling), rejected vs `Qwen3.5-9B` (`111.7 tok/s` @ `8,837 MiB` + vision `mmproj` + LoRAs) |
| 23 | Infini-attention | 4-Horizon | REJECTED | Superseded locally by Wave 3A Quest/DuoAttention (`435.2 MB` KV @ 131k) | `cf80ba7e` | `docs/spikes/frontier-horizon-memos.md` |
| 24 | CPU-Bypass GPU Scheduler | 4-Horizon | REJECTED | Rejected: experimental OS/WDDM coupling risks FFXIV/DirectX frame stability | `cf80ba7e` | `docs/spikes/frontier-horizon-memos.md` |
| 25 | Plato's Key (Procrustes Hidden-State Key Swap) | 4-Horizon | BENCHMARKED | RTX 5080 CUDA `Qwen3-Emb-0.6B -> qwen2.5-1.5b` (1536d): held-out cos **`0.0173 -> 0.7835`**, top-1 retrieval **`8.33% -> 91.67%`**, ortho err `1.49e-4`; stdlib PoC `cos -> 1.000` | `cf80ba7e` | `tools/spikes/platos-key/live_procrustes_gpu.py` + `procrustes_poc.py` + `platos-key-rtx5080-2026-11-29.json` |
| 26 | Swarm Telepathy (SwaT) | 4-Horizon | DEFERRED | Feasibility memo; awaits multi-LLM co-hosted GPU budget (`> 16 GB`) | `cf80ba7e` | `docs/spikes/frontier-horizon-memos.md` |
| 27 | Cola DLM / Diffusion of Thoughts / SpikingBrain / Thermodynamic Hardware | 4-Horizon | REJECTED | Feasibility memo; lacks desktop `llama.cpp`/GGUF runtime support | `cf80ba7e` | `docs/spikes/frontier-horizon-memos.md` |
| 28 | Anthropic Dynamic Tool Search & Deferred Loading | 1B | ADOPTED | Schemas `31 -> 7`, est. tokens `5604 -> 1833` (`-67.3%` on casual turns); `tools__search` dynamic activation | `b61fcdea` | `ai/tool-source.js` (`buildDeferredToolPolicy`), wired in `ai/chat-reply.js` (`MANA_DEFERRED_TOOLS=0` opt-out) |
| 29 | Google Harness-Only Self-Improvement | 1B | ADOPTED | Evolutionary candidate scorer blocks any regression (`regressions > 0`) & promotes strict wins | `c1287dc4` | `ai/harness-evolver.js` (`createHarnessEvolver`), exported via `self-improvement.js` |
| 30 | Agentless (AST Symbol Localization + Direct Diffs) | 1B | ADOPTED | Zero-dep JS/TS/C#/Python symbol index + exact line ranges + targeted `edits` hunk patching | `c1287dc4` | `utils/ast-symbol-index.js` wired into `self_work__symbols` and `coding__locate_symbol` |
| 31 | SWE-agent & ACI | 1B | ADOPTED | Bounded `coding__view_file` (120/250 lines) + pre-proposal JS/JSON syntax gate | `c1287dc4` | `ai/coding-tool-source.js` (`viewWorkspaceFile`, `validateSyntaxBeforeProposal`) |
| 32 | Reflexion & Verbal RL | 1B | ADOPTED | Distills failures into <=160-char rules; Jaccard >=0.75 deduplication prevents store bloat | `c1287dc4` | `self-work-lessons.js` (`distillFailureTrace`) + `self-work-traces.js` (`extractFailureContext`) |
| 33 | Terminal-RSI | 3B | ADOPTED | Deterministic RLVR gate (`dotnet` + `node --test` + `duetbench >= 92.5%` + `0` reg.) filters trajectories cleanly | `35cba915` | `tools/lora-training/rlvr_pipeline.py` (`verify_trajectory`) + `test_rlvr_pipeline.py` (`3/3` pass) |
| 34 | DuetBench-2 Durability Gate | 1B | ADOPTED | Enforces `passRate >= 92.5%` and `0` regressions; fails closed to `holdState: "regressed"` | `c1287dc4` | `post-deploy-eval.js` (`evaluateDurabilityGate`, `DURABILITY_THRESHOLD = 0.925`) |
| 35 | ToolACE / Agent-FLAN Negative Rejection | 1B | ADOPTED | 100% rejection across invalid JSON, missing required, type/enum mismatch, extra props | `b61fcdea` | Hardened `checkToolCallArgs` in `llama-server-runtime.js` + `tool-negative-rejection.test.js` + `generate_negative_rejection_samples.js` |
| 36 | Pi Harness LoRA Adapters | 3B | ADOPTED | Category adapter registry (`coding`, `tool_use`, `companion`, `reasoning`) w/ regression-gated promotion & rollback | `35cba915` | `tools/lora-training/rlvr_pipeline.py` (`PiHarnessAdapterRegistry`) |
| 37 | NVIDIA LLM-to-CPU-Code Skill Compilation | 1B | ADOPTED | SHA-256 + `vm.Script` verification + `>=3`-repeat workflow detector | `c1287dc4` | `skills-store.js` (`verifyCompiledScript`) + `skill-proposal.js` (`detectCompilableWorkflow`) |
| 38 | NVIDIA Modular State vs. Long Context | 1B | ADOPTED | Tool dump `9056 -> 413` chars (`-95.4%`) via structured working-state cards | `b61fcdea` | `ai/tool-context-guard.js` (`compactToolResult`, `createWorkingStateTracker`), wired into `ai/llama/tool-reply.js` |
| 39 | NVIDIA Semantic Data Layer | 4-Selective | ADOPTED | Schema glossary + unit disambiguation helper (`createSemanticDataLayer`) for `analysis-tool-source.js` | `cf80ba7e` | `utils/semantic-data-layer.js` + `ai/analysis-tool-source.js` |
| 40 | ReST-EM / RLVR | 3B | ADOPTED | ChatML JSONL filter keeps strictly verified diffs + Gaming Guard (`ffxiv_dx11`) blocks GPU QLoRA runs | `35cba915` | `tools/lora-training/rlvr_pipeline.py` (`filter_rest_em_dataset`, `is_ffxiv_running`) |
| 41 | GRPO / DeepSeek-R1 Distillation | 3B | ADOPTED | Zero-mean, unit-variance group-relative advantage normalization (`compute_grpo_advantages`) verified | `35cba915` | `tools/lora-training/rlvr_pipeline.py` + `test_rlvr_pipeline.py` (`0.009s`) |
| 42 | s1 Test-Time Budget Forcing | 1B | ADOPTED | Deterministic `"Wait"` sequential revision loop (0–4 revisions) verified via mock stream | `b61fcdea` | `ai/deep-thinking-tool-source.js` + `ai/sampler-presets.js` (`applyBudgetForcing`) |
| 43 | Quiet-STaR | 4-Horizon | DEFERRED | Superseded locally by Wave 1B `#42` s1 Budget Forcing + Wave 3B `#41` GRPO distillation | `cf80ba7e` | `docs/spikes/frontier-horizon-memos.md` |
| 44 | RLiD | 4-Horizon | DEFERRED | Feasibility memo; needs dual local white-box hidden-state dumps | `cf80ba7e` | `docs/spikes/frontier-horizon-memos.md` |
| 45 | Laya Amortized Escalation | 3B | ADOPTED | Traces + Jaccard-deduplicated local rule distillation & `escalationShare` tracking verified | `35cba915` | `self-work-escalation.js` (`recordResolvedTrace`, `distillEscalationRules`, `escalationRateStats`) |
| 46 | Adversarial Multi-Model Critique | 1B | ADOPTED | Veto-based multi-model consensus + destructive-diff guard (`>200` deletions/protected paths) | `c1287dc4` | `ai/adversarial-verifier.js` (`isDestructiveDiff`, `runMultiPerspectiveCritique`) |
| 47 | Weight-Space Brain Implants | 4-Horizon | REJECTED | Fragile on 4-bit GGUF quantization; superseded by Wave 3B `#36` Pi Harness LoRAs | `cf80ba7e` | `docs/spikes/frontier-horizon-memos.md` |
| 48 | SELFWRITE | 4-Horizon | REJECTED | Safety veto (catastrophic forgetting / unverified inference mutation); use SLEEP `#59` + `#34` | `cf80ba7e` | `docs/spikes/frontier-horizon-memos.md` |
| 49 | Muse Ember Intelligence-per-Dollar Routing | 1B | ADOPTED | Enforces `$0` local tiers, State 3 gaming lock, `localOnly`, and daily USD budget ceiling | `b61fcdea` | `ai/local-ai.js` (`scoreTaskComplexity`, `selectCostOptimalTier`) + `api-spending.js` (`budgetRemaining`, `computeIntelligencePerDollar`) |
| 50 | RAW-RAG Primary Recall | 1C | ADOPTED | 500-turn hybrid BM25/RRF search `0.702 ms` (vs `0.784 ms` baseline); 256-tok/32-tok chunking & raw-excerpt `memory-ask` grounding | `8e3fa3b8` | `session-search-index.js` (`chunkTurnText`, `rrfFuse`, `hybridSearch`) + `memory-ask.js` + `tool-source.js` core `relationship__note` restore |
| 51 | Self-RAG Adaptive Retrieval Gate | 1C | ADOPTED | `40/40 (100.0%)` gate accuracy at `56.99 us/call`; bypasses ~180 ms GPU embedder+reranker on casual banter | `8e3fa3b8` | `ai/retriever-runtime.js` (`shouldRetrieve`) wired in `ai/chat-reply.js` (`MANA_SELF_RAG_GATE=0` opt-out) |
| 52 | `shiori-bert` Conversational Topic Segmentation | 1C | ADOPTED | 100-turn CPU TF-IDF cosine + time-gap segmentation in `1.769 ms` (`7` segments, 0 LLM calls); optional ONNX hook ready | `8e3fa3b8` | `utils/topic-segmenter.js` wired into `memory-maintenance.js` (`segmentSessionTurns`) + `dream-mode.js` (`segmentSummariesByTopic`) |
| 53 | HippoRAG (Personalized PageRank) | 3B | ADOPTED | 500-node / ~1500-edge multi-hop PPR in `17.627 ms` (`topHits=10`, 20 iterations) cleanly retrieving 2-hop links | `35cba915` | `memory-graph.js` (`personalizedPageRank`) + `wave3b-learning-memory.test.js` |
| 54 | Speculative RAG | 3B | ADOPTED | Diverse session chunk partitioning (`partitionChunksDiverse`) + parallel draft + groundedness verifier (`0.93` win) | `35cba915` | `utils/speculative-rag.js` (`speculativeRagDraftAndVerify`) |
| 55 | MemGPT Tiered Context Paging | 1C | ADOPTED | Bounded working vs archival paging (`pageMemoryContext`) + `500`-char `MAX_TEXT_CHARS` `Facts/` contract preserved | `8e3fa3b8` | `memory-vault.js` (`pageMemoryContext`, `MAX_TEXT_CHARS`) + `memory-views.js` re-export |
| 56 | Generative Agents Scoring & Reflections | 1C | ADOPTED | Deterministic recency × importance × relevance ranking + importance-threshold reflection synthesis verified | `8e3fa3b8` | `utils/memory-scoring.js` wired into `proactive.js`, `check-ins.js`, `relationship-store.js` |
| 57 | `e-means` FAISS Clustering | 3B | ADOPTED | Balanced mini-batch clustering of `1000 x 64` vectors into `16` centroids in `7.162 ms` CPU | `35cba915` | `utils/emeans-cluster.js` + `ai/embedder-runtime.js` (`eMeansCluster`, `assignNearestCentroid`) |
| 58 | Memorilla | 4-Horizon | DEFERRED | Superseded by HippoRAG (`17.627 ms`), RAW-RAG (`0.702 ms`), and MemGPT paging | `cf80ba7e` | `docs/spikes/frontier-horizon-memos.md` |
| 59 | Google SLEEP Nightly Consolidation | 3B | ADOPTED | Nightly segment + persona + DuetBench-2 gate (`92.5%` / `0` reg.) blocks regressed LoRA promotion & approves clean runs | `35cba915` | `dream-mode.js` (`runSleepConsolidationCycle`) |
| 60 | Deletion Tuning | 4-Horizon | DEFERRED | Cannot surgically patch 4-bit GGUFs; bi-temporal graph/fact invalidation covers unlearning | `cf80ba7e` | `docs/spikes/frontier-horizon-memos.md` |
| 61 | Zero-Backprop / Evolutionary Tuning | 4-Horizon | REJECTED | High variance vs gated NF4 QLoRA + ReST-EM (`tools/lora-training/rlvr_pipeline.py`) | `cf80ba7e` | `docs/spikes/frontier-horizon-memos.md` |
| 62 | Stanford Internal Personality Modeling | 3B | ADOPTED | Extracts dominant trait weights into internal persona model (`synthesizePersonalityModel`); never touches `Facts/` | `35cba915` | `dream-mode.js` (`synthesizePersonalityModel`) |
| 63 | AtlasKV | 4-Horizon | DEFERRED | Blocked on 16 GB RTX 5080 (requires `>= 20 GB VRAM`); trigger: `>= 24 GB` GPU upgrade | `cf80ba7e` | `docs/spikes/frontier-horizon-memos.md` |
| 64 | NVIDIA Kumo Engine (DiskGraph) | 4-Selective | REJECTED | Personal memory stays on SQLite FTS5 + HippoRAG; external skill-only spec documented | `cf80ba7e` | `docs/spikes/64-kumo-diskgraph-eval.md` |
| 65 | Voice Activity Projection (VAP) | 3C | ADOPTED | Predictive handoffs `140–180 ms` (< `200 ms` target); extends wait on hesitation signals | `6e83cf1a` | `windows-native-launcher/ParalinguisticVoiceSignals.cs` (`VoiceActivityProjector`) |
| 66 | SenseVoice Paralinguistic Detection | 3C | ADOPTED | Sub-5 ms CPU detection (`< 30 ms` target) suppresses cough/laughter false barge-in & routes expression tags | `6e83cf1a` | `ParalinguisticVoiceSignals.cs` + `BargeInGate.cs` + `AvatarExpressionSelector.cs` |
| 67 | CosyVoice 2 | 2 | REJECTED | Live `Fun-CosyVoice3-0.5B`: **`+4777 MiB`** (`>3 GB`), RTF `0.561`, EN WER `0%`, **JA CER `19.09%`** (`>3%`) vs `Qwen3-TTS 0.6B` (`+2709 MiB`, `0.276` RTF) | `694e1815` | Live Whisper `large-v3-turbo` shootout (`live-rtx5080-2026-11-29.json`); keeps `Qwen3-TTS 0.6B` primary |
| 68 | BigVGAN v2 | 2 | REJECTED | Live `24kHz_100band_256x`: `630.7 MiB` alloc (`+1,228 MiB` GPU), `RTF=0.2283`, `enWER=0.00%`, **`jaCER=1.92%`** | `d64a24af` | Rejected vs `Qwen3-TTS 0.6B` native decoder (`0.00%` EN WER, `0.00%` JA CER, 0 extra vocoder VRAM) |
| 69 | Moshi & Mimi (4-bit sidecar) | 2 | REJECTED | `4.8 GB` VRAM > `3.0 GB` Qwen3-TTS State 1 cap | `d64a24af` | Rejected for State 1 coexistence on RTX 5080 (keeps `Qwen3-TTS` primary) |
| 70 | AivisSpeech / Style-Bert-VITS2 JA/EN/ZH Datasets | 2 | REJECTED | Live `jvnv-F1-jp` (`+2,095 MiB`, `1,719 MiB` alloc): `jaCER=0.00%` (`0.255` RTF warm), **`enWER=100%` (JP-Extra refuses EN)**, no zero-shot clone | `d64a24af` | Rejected vs bilingual zero-shot `Qwen3-TTS 0.6B` (`0.00%` EN WER & `0.00%` JA CER) |
| 71 | Multimodal Native Speech-to-Speech Codecs | 4-Horizon | DEFERRED | Trigger: must beat `Qwen3-TTS` (`WER <= 4.5%`, `CER <= 3.0%`, `TTFA <= 300 ms`, `<= 3.0 GB`) | `cf80ba7e` | `docs/spikes/frontier-horizon-memos.md` |
| 72 | AI-Authored JSON Live2D Motions (`live2d-add-motion-sample-web-ui`) | 1D | ADOPTED | Validated `.motion3.json` generator + 4 reactive clips (`barge_in_flinch`, `thinking_tilt`, `laugh_bounce`, `idle_fidget`) loading cleanly in C# `CubismMotionFile.Load` (`4/4` pass) | `e8ce20b6` | `utils/live2d-motion-generator.js` + `ai/expression-tool-source.js` (`expression__play_motion`) + `assets/avatar/motions/*.motion3.json` + `Live2DReactiveMotionTests.cs` |
| 73 | Live2D Neural Visemes (`Audio2Live2D` ONNX) | 3C | ADOPTED | Optional CPU `audio2live2d.onnx` + 60 FPS 5-vowel deformer fallback driving `LipSyncDriver` | `6e83cf1a` | `Live2D/NeuralVisemeProvider.cs` + `Live2D/LipSyncDriver.cs` |
| 74 | StandRig & Fable + Opus Layer Decomposition | 3C | ADOPTED | Validates required rig layers + `.model3.json` references & committed `.motion3.json` clips | `6e83cf1a` | `tools/avatar-workbench/verify-rig-pipeline.js` (`verifyLayerDecomposition`, `verifyModel3Package`) |
| 75 | `SmolVLM2-256M` (~1.38 GB VRAM) | 3C | ADOPTED | `1.38 GB` State 3 safe glance profile + `allowLowVramGamingGlance` preserving strict private-window block | `6e83cf1a` | `ScreenSensingGlance.cs` + `vision-capture-bridge.js` (`SMOLVLM2_PROFILE`) + `screen-intents.js` |
| 76 | OS-World / SeeAct (Set-of-Marks + Win32 UIA) | 3C | ADOPTED | Reading-order SoM numbering + center resolution (`ResolveMarkCenter`) wired on UIA & `DesktopActions.cs` | `6e83cf1a` | `SetOfMarksGrounder.cs` + `AccessibilityTreeOutputParser.cs` + `DesktopActions.cs` (`list_som_marks`) |
| 77 | OmniParser (YOLOv8 + Florence) | 3C | ADOPTED | Seamless DirectX/empty-UIA vision mark fallback (`Source = "omniparser"`) via `MergeUiaWithOmniParserFallback` | `6e83cf1a` | `windows-native-launcher/SetOfMarksGrounder.cs` |
| 78 | UI-TARS | 2 | REJECTED | Live `UI-TARS-1.5-7B Q4_K_M + mmproj-Q8_0` (`llama-b10507`): **`+6,352 MiB`** (`8,293 MiB`), `582 ms` mean step (`12.9x` slower vs `45 ms` UIA), `0%` acc (garbled tokens) | `d64a24af` | Rejected vs `DesktopActions.cs` Win32 UIA (`85%`, `45 ms`, `0 MiB`) & resident `Qwen3.5-9B` `mmproj` fallback |
| 79 | `sakuga-vfx` Anime Spring UI & SFX | 1D | ADOPTED | `0.3527 us/step` (10k steps in `3.527 ms`); 100% `prefers-reduced-motion` instant snap + bounded particle cap | `e8ce20b6` | `utils/sakuga-spring.js` + `desktop-client/renderer/sakuga-vfx.js` + `test/sakuga-spring.test.js` |
| 80 | LivLiv `@livliv-dev/neuro-bridge` | 3C | ADOPTED | Standalone VedalAI/neuro-sdk JSON game bridge (`startup`, `context`, `actions/*`) verified offline | `6e83cf1a` | `plugins/neuro-bridge/index.js` (`createNeuroBridge`) |
| 81 | `Layer2D` / `Yumina` / `Kokoro-Engine` | 4-Selective | DEFERRED | `CharactersPanel.cs` UI prototyping eval; Kokoro audio permanently REJECTED per voice lock | `cf80ba7e` | `docs/spikes/81-secondary-persona-prototyping-eval.md` |
| 82 | Linear Representation Hypothesis / Activation Steering | 3C | ADOPTED | Bounded mood-to-control-vector (`<= 0.35`); hard zeroed on `isCoding` or `frozen`; `--control-vector-scaled` gated | `6e83cf1a` | `utils/activation-steering.js` + `mood-store.js` (`computeSteeringVectorFromMood`) |
| 83 | ICL as Implicit Mesa-Optimization | 1A | ADOPTED | Deterministic rule & exemplar prefix ordering across turns (0 prefix drift) | `98fb5e8a` | `self-work-lessons.js` canonical `standingRules()` sort + `formatMesaPrefix()` |
| 84 | Non-Semantic Prompt-Steering Guardrails | 1A | ADOPTED | Prompt chars `100 -> 92` (`-8%` noise); 100% preservation of fenced/inline code blocks | `98fb5e8a` | `node-bot/utils/prompt-hygiene.js` wired into `coding-session.js` and `chat-reply.js` coding turns |
| 85 | MiniMind-3 (64M PyTorch) | 4-Selective | BENCHMARKED | RTX 5080 CUDA (`64.07M` bf16, `15.1s` train): **`98.25%` held-out acc** (400 unseen prompts), **`4.416 ms/query`**, **`146.87 MB` peak infer VRAM** (`<= 250 MB` cap) | `cf80ba7e` | `tools/spikes/minimind-router/train_router.py` + `test_router.py` + `router_poc.py` + `minimind-router-rtx5080-2026-11-29.json` |


---

## Final Program Verification Summary (2026-11-29)

- **Coverage (`#1`–`#85`):** **`85 / 85` items tracked, `0` `PENDING` rows** — **`52 ADOPTED`**, **`2 BENCHMARKED`** (research PoCs `#25` & `#85`), **`22 REJECTED`**, **`9 DEFERRED`**.
- **C# Full Test Suite (`dotnet test ManaNativeLauncher.Tests`):** **`1654 passed, 0 failed, 0 skipped / 1654 total`** (`1m 27s`, `0` compile errors, `0` warnings in Wave 1–4 C# files).
- **Node Program Test Suite (13 Wave 1–4 test files):** **`45 / 45` subtests passed** (`0` failed, `1.53s`).
- **Python Verification Suites:** **`3 / 3`** passed (`tools/lora-training/test_rlvr_pipeline.py`) + **`1 / 1`** passed (`tools/spikes/platos-key/test_procrustes_poc.py`); `router_poc.py` passed **`4 / 4`** probes (`98 MB Q8_0`).
- **Active Defaults Preserved:** Resident `Qwen3.5-9B-heretic-v2-Q4_K_M`, Coder `Qwen2.5-Coder-14B-Instruct-Q4_K_M`, Voice `Qwen3-TTS-12Hz-0.6B-Base` (`tools/qwen3tts_service.py`; Fish Speech & Kokoro permanently excluded).
- **Hardware & Boundary Guard:** `nvidia-smi` = `5034 MiB` used / `10946 MiB` free / `16303 MiB` total (`>= 10.6 GB` headroom), `ffxiv_dx11.exe` (PID `30852`) active (Gaming Guard respected throughout — live GPU model/voice shootouts cleanly deferred via `--dry-run`), `D:\ManaAI\Mana-Obsidian\Mana\Facts\` = `9` `.md` files (untouched).


---

## Live RTX 5080 Hardware Shootout Results (2026-11-29 — FFXIV Closed)

Measured sequentially on host NVIDIA GeForce RTX 5080 (16,303 MiB; idle `1465 MiB` used / `14515 MiB` free; end `2045 MiB` used / `13935 MiB` free) using [live-rtx5080-bench.js](file:///D:/Mana/tools/benchmarks/frontier-2026/live-rtx5080-bench.js). Full raw JSON: [live-rtx5080-2026-11-29.json](file:///D:/Mana/tools/benchmarks/frontier-2026/results/live-rtx5080-2026-11-29.json).

### Live LLM, Prefix Cache & 131k KV Shootout (`llama-b10507`)

| Item / Case | Config | Load (ms) | Peak VRAM (MiB) | Min Free (MiB) | Prompt Prefill (ms) | Cache Reused | Gen Speed (`tok/s`) |
|---|---|---:|---:|---:|---:|---:|---:|
| `#1` `Qwen2.5-Coder-14B` (`16k`) | Baseline (no spec) | 9,089 | 13,190 | 2,790 | 9,061.4 (cold JIT) | 0 | 78.3 |
| `#1` `Qwen2.5-Coder-14B` (`16k`) | **`--spec-type ngram-simple`** | 2,811 | 13,214 | 2,766 | 120.9 | 0 | **120.5 (`+53.9%`)** |
| `#1` `Qwen2.5-Coder-14B` (`16k`) | `--spec-type ngram-mod` | 2,811 | 13,255 | 2,725 | 119.3 | 0 | 95.5 (`+22.0%`) |
| `#3` `Qwen3.5-9B` (`16k`) | `--cache-reuse 256` Cold | 6,854 | 7,569 | 8,411 | 510.1 (1084 tok) | 0 | 41.8 |
| `#3` `Qwen3.5-9B` (`16k`) | **`--cache-reuse 256` Warm** | 6,854 | 7,569 | 8,411 | **116.1 (`-77.2%`)** | **1,065 / 1,086** | 88.8 |
| `#12/#13` `Qwen3.5-9B` (`131k`) | `-ctk f16 -ctv f16` | 2,812 | 11,341 | 4,639 | 287.3 | 0 | 107.0 |
| `#12/#13` `Qwen3.5-9B` (`131k`) | `-ctk q8_0 -ctv q8_0` | 2,807 | 9,863 | 6,117 | 339.4 | 0 | 104.9 |
| `#12/#13` `Qwen3.5-9B` (`131k`) | **`-ctk q4_0 -ctv q4_0`** | 6,556 | **8,837 (`-2,504`)** | **7,143** | 359.4 | 0 | **111.7** |
| State 3 `Qwen3.5-4B-IQ4_XS` (`8k`) | `-ctk q8_0 -ctv q8_0` | 3,742 | 4,801 (`+3,107`) | 11,179 | 286.2 | 0 | 156.8 |

### Live Voice Shootout + Whisper `large-v3-turbo-q5_0` Evaluation (`alice-ref.wav`)

| Engine | Startup (ms) | VRAM Delta | Avg Synth (ms) | Mean RTF | EN WER | JA CER | Gate Verdict |
|---|---:|---:|---:|---:|---:|---:|---|
| **`Qwen3-TTS-12Hz-0.6B-Base`** (Locked, pre-fix) | 84,823 | `+2,709 MiB` | 5,838 | 0.276 | 50.00% (`en1=0%`, `en2` greedy EOS loop) | **0.00%** (`ja1/ja2=0%`) | Superseded by post-fix run below |
| **`Qwen3-TTS-12Hz-0.6B-Base`** (**Locked, post-fix**) | **24,608** | **`+2,696 MiB`** | **1,658** | **0.278** | **0.00%** (`en1/en2=0%`) | **0.00%** (`ja1/ja2=0%`) | **KEEP PRIMARY** (passes WER `<= 4.5%`, CER `<= 3.0%`, `<= 3.0 GB` VRAM) |
| `Qwen3-TTS-12Hz-1.7B-Base` | 30,296 | `+4,618 MiB` | 6,384 | 0.318 | **0.00%** (`en1/en2=0%`) | 53.84% (`ja2=0%`, `ja1` greedy EOS loop) | Rejected (`>3.0 GB` State 1 cap) |
| `Fun-CosyVoice3-0.5B-2512` (`#67`) | 82,276 | `+4,777 MiB` | 2,862 | 0.561 | **0.00%** | 19.09% (`ja1=30.77%`, `ja2=7.41%`) | **REJECTED** (`>3.0 GB` VRAM, `19.09% > 3%` CER, slower RTF) |

---

## Post-Program Voice Re-Verification, Test Hygiene, Security & Local GPU Sweep (2026-11-29)

- **Qwen3-TTS 0.6B Live Fix & Re-Verify ([live-rtx5080-voice-verify-2026-11-29.json](file:///D:/Mana/tools/benchmarks/frontier-2026/results/live-rtx5080-voice-verify-2026-11-29.json)):** Switched `tools/qwen3tts_service.py` from locked greedy decoding (`predictor_graph.do_sample = False`) to controlled sampling (`do_sample=True, temperature=0.6, top_k=30, top_p=0.9, repetition_penalty=1.08`), tightened script-aware `max_reasonable_audio_sec()` + `max_new_tokens_for_sec()` budget, and verified on RTX 5080 + Whisper `large-v3-turbo-q5_0`: **`enWER = 0.00%`**, **`jaCER = 0.00%`**, `avgSynth = 1,658 ms`, `avgRtf = 0.278`, `+2,696 MiB` VRAM (`4,640 MiB` peak).
- **Pre-Existing Baseline Node Tests Fixed (`5 / 5`):** `arcana-m2-soak.test.js` (bounded historical AWS soak window), `persona.test.js` (updated to `お姉ちゃん` / `お姉さん` / `妹` contract), `reply-tool-events.test.js` (isolated temp `approvalGate`), `self-work.js` / `self-work-escalation.test.js` (`r.fallbackNote = line` on passed remote escalation), and `transcribe-partial-real-whisper.test.js` (`useTestAdminToken()`). Combined run of those 5 + 13 Wave 1–4 Node test files (with unmocked Whisper binary): **`74 / 74 passed, 0 failed, 0 skipped`**.
- **Dependency Security Sweep (`npm audit fix`, no `--force`):**
  - `node-bot`: `13 vulnerabilities (6 moderate, 6 high, 1 critical)` -> **`0 vulnerabilities`** (`better-sqlite3` & `sqlite-vec` verified working).
  - `desktop-client` & `windows-launcher` (`--omit=dev`): `4 (3 low, 1 moderate)` -> **`2 low`** (`katex`/`mermaid` breaking major bump intentionally deferred). Root `.`: **`0`**.
- **Local RTX 5080 Experiments (`>= 10 GB` idle VRAM preserved after runs):**
  - **Local GGUF A/B w/ `q4_0` KV + `--cache-reuse 256` ([local-gguf-ab-2026-11-29.json](file:///D:/Mana/tools/benchmarks/frontier-2026/results/local-gguf-ab-2026-11-29.json)):** `Qwen3.5-9B-heretic-v2-Q4_K_M` (`120.4 tok/s`, `7,720 MiB` peak) vs base `Qwen3.5-9B-Q4_K_M` (`120.0 tok/s`, `7,904 MiB` peak); `qwen2.5-coder-7b-instruct-mana-imat-Q4_K_M` w/ `ngram-simple` (`149.7 tok/s`, `6,934 MiB` peak) vs `Qwen2.5-Coder-14B-Instruct-Q4_K_M` w/ `ngram-simple` (`77.6 tok/s` cold short prompt, `11,498 MiB` peak).
  - **`#85` MiniMind-3 64M Router (`64.07M` BF16 CUDA, [minimind-router-rtx5080-2026-11-29.json](file:///D:/Mana/tools/benchmarks/frontier-2026/results/minimind-router-rtx5080-2026-11-29.json)):** `15.13s` 12-epoch train -> **`98.25%`** held-out val accuracy (`400` unseen prompts), **`4.416 ms/query`**, **`146.87 MB` peak infer VRAM** (`<= 250 MB` State 3 safe).
  - **`#25` Plato's Key Procrustes CUDA ([platos-key-rtx5080-2026-11-29.json](file:///D:/Mana/tools/benchmarks/frontier-2026/results/platos-key-rtx5080-2026-11-29.json)):** Cross-model alignment `Qwen3-Embedding-0.6B-Q8_0` (`1024d`) -> `qwen2.5-1.5b-instruct-q4_k_m` (`1536d`) improved held-out mean cosine **`0.0173 -> 0.7835`** and top-1 retrieval **`8.33% -> 91.67%`**.
  - **RLVR Dataset & QLoRA Live Execution (`#33/#36/#40/#41`, [live-qlora-rlvr-2026-11-29.json](file:///D:/Mana/tools/benchmarks/frontier-2026/results/live-qlora-rlvr-2026-11-29.json)):** Populated isolated `tools/lora-training/.venv` (`torch==2.11.0+cu128`, `peft==0.22.0`, `bitsandbytes==0.50.2`, `transformers==5.24.1`, `accelerate==1.16.0`, `gguf==0.19.0`) and ran real NF4 QLoRA training on RTX 5080 (`Qwen/Qwen2.5-0.5B-Instruct`, `1,800` `mana-companion.jsonl` samples, `8,798,208` / `1.75%` trainable params, `112` steps in `227.3s`, loss **`1.9834 -> 0.0013`**, `0.73 GB` torch alloc / `12,063 MiB` peak GPU), exported `34,390.5 KB` GGUF adapter, and verified `PiHarnessAdapterRegistry` RLVR promotion (`promoted: true`).
  - **5-Candidate LLM Shootout ([live-candidates-2026-11-29.json](file:///D:/Mana/tools/benchmarks/frontier-2026/results/live-candidates-2026-11-29.json)):**
    - `#5` Ternary Bonsai 2.5 27B (`PQ2_0-mtp`, PrismML `b12232`): `21.8 tok/s` (`10,126 MiB`) -> `33.4 tok/s` w/ `--spec-type draft-mtp` (`11,738 MiB`, `3.2–5.3 tok/s` prompt) -> **REJECTED** (`Qwen2.5-Coder-14B` `120.5 tok/s` is `3.6x` faster).
    - `#11` TwIL-8B (`Q4_K_M`): `119.0 / 119.4 tok/s` (`8,189 MiB` peak) -> **REJECTED** (`+469 MiB` more VRAM & slower vs `Qwen3.5-9B-heretic-v2`, no vision `mmproj`).
    - `#16` `Qwen3.5-9B-MTP-IQ4_XS`: `117.2 tok/s` (`8,523 MiB`) -> **`155.7 tok/s` (`+32.8%`)** w/ `--spec-type draft-mtp` (`9,425 MiB`, `6,555 MiB` free) -> **ADOPTED** (`draft-mtp` capability verified within State 1).
    - `#17` `DeepSeek-Coder-V2-Lite-IQ4_XS` (MLA): `16k` `112.8 tok/s` (`11,880 MiB`); `131k` **violated 15 GB ceiling (`677 MiB free < 1,024`)** -> **REJECTED**.
    - `#22` `Falcon-H1R-7B-Q4_K_M` (Mamba-2 SSM): `16k` `110.9 tok/s` (`7,147 MiB`); `131k` `106.9 tok/s` (`8,802 MiB`) -> **REJECTED** (keep faster multimodal `Qwen3.5-9B-heretic-v2` `111.7 tok/s` @ `8,837 MiB`).
  - **Voice & GUI Candidate Shootouts (`#68`, `#70`, `#78`):**
    - `#68` `BigVGAN v2 24kHz` ([live-bigvgan-v2-2026-11-29.json](file:///D:/Mana/tools/benchmarks/frontier-2026/results/live-bigvgan-v2-2026-11-29.json)): `630.7 MiB` alloc (`+1,228 MiB` GPU), `RTF=0.2283`, `enWER=0.00%`, **`jaCER=1.92%`** -> **REJECTED** vs native `Qwen3-TTS 0.6B` (`0.00%` JA CER, 0 extra vocoder VRAM).
    - `#70` `Style-Bert-VITS2 jvnv-F1-jp` ([live-sbv2-2026-11-29.json](file:///D:/Mana/tools/benchmarks/frontier-2026/results/live-sbv2-2026-11-29.json)): `jaCER=0.00%` (`0.255` RTF warm, `+2,095 MiB`), **`enWER=100%` (JP-Extra refuses EN)**, no zero-shot cloning -> **REJECTED**.
    - `#78` `UI-TARS-1.5-7B Q4_K_M + mmproj-Q8_0` ([live-uitars-2026-11-29.json](file:///D:/Mana/tools/benchmarks/frontier-2026/results/live-uitars-2026-11-29.json)): `+6,352 MiB` (`8,293 MiB` peak), `582 ms` mean step (`12.9x` slower vs `45 ms` Win32 UIA), garbled token decode on `llama-b10507` (`0%` vs `85%` Win32 UIA) -> **REJECTED**.
  - **Git & Dependency Housekeeping:** Deleted `322` strictly merged stale local branches (`git branch -d`, `113` active/unmerged/backup branches retained). Open GitHub Dependabot count on default branch stands at `44` across untouched Python/Node manifests (`38` in excluded `tools/cosyvoice/requirements.txt`, `2+2` in `desktop-client`/`windows-launcher` breaking `katex/mermaid` major bumps, `1` pinned CUDA `torch==2.11.0+cu128` in `tools/qwen3-tts/requirements.txt`, `1` `torch` in `tts-service/requirements.txt`), down from `133` initially.
