# Mana v2.0.0 — Feature Parity & Frontier Upgrade Preservation Matrix

**Baseline:** Mana `v1.0.0` (`eda289b6`) — `windows-native-launcher` + `node-bot` + `plugins`  
**Target:** Mana `v2.0.0` — Unified Tauri 2.x Desktop (`mana-desktop/`) + `node-bot` + `plugins`

Status Legend:
- `BASELINE` — Verified present in v1.0.0
- `PLANNED` — Scheduled in target v2.0.0 phase
- `ADOPTED_PRESERVED` — Implemented & verified in v2.0.0
- `PLATFORM_SCOPED` — Supported with documented OS-level adaptation (e.g., Wayland global positioning)

---

## 1. Core Desktop Surfaces & Controls (`windows-native-launcher` -> `mana-desktop`)

| v1.0.0 Component / Form | Purpose | v2.0.0 Tauri Target | Phase | Status |
|---|---|---|---|---|
| `Program.cs` / `SingleInstance.cs` | App entrypoint, single-instance lock, DPI (`PerMonitorV2`) | `src-tauri/src/main.rs` + `tauri-plugin-single-instance` | P2 | `BASELINE` |
| `ManaPaths.cs` | Read-only binary vs user data dir split, dev repo detection | `src-tauri/src/platform/paths.rs` (`%LOCALAPPDATA%\Mana`, macOS AppSupport, Linux XDG) | P2 | `BASELINE` |
| `ManaApplicationContext.cs` | Tray icon, lifecycle, shortcuts, window orchestration | `src-tauri/src/platform/startup.rs` + `services/mod.rs` | P2 | `BASELINE` |
| `ManaProcessManager.cs` | Local `node-bot` supervision, per-run `MANA_LAUNCHER_KEY`, TTS/embedder/retriever health | `src-tauri/src/services/mod.rs` + `platform/process.rs` (Job Objects / pgid) | P2 | `BASELINE` |
| `StartupOverlayForm.cs` | Live per-service startup & graceful shutdown overlay | `src/components/StartupOverlay.tsx` | P3 | `BASELINE` |
| `SessionListForm.cs` | 3-pane shell: session list, search (title+content), pins, unread, folders/projects | `src/components/Sidebar.tsx` + `src/App.tsx` | P3 | `BASELINE` |
| `ChatView.cs` / `ChatMarkdownParser.cs` | Markdown chat, step groups, task cards, edit/regenerate/branch/versioning, attachments, queue | `src/components/ChatPane.tsx` + `ChatMessage.tsx` | P3 | `BASELINE` |
| `QuickEntryForm.cs` | Global-hotkey compact quick prompt bar | `quick-entry` Tauri window (`src/windows/QuickEntryWindow.tsx`) | P3 | `BASELINE` |
| `DarkTheme.cs` / `GlassSurface.cs` | 6 theme presets (`mana`, `manaNight`, `violet`, `neutral`, `light`, `highContrast`), custom accent, glass | `src/theme/presets.ts` + CSS variables + Tauri vibrancy/backdrop | P3 | `BASELINE` |
| `SettingsPanel.cs` (9 groups) | General, Voice, Check-ins, Memory, Models, Permissions, Privacy, Connections, Advanced + Search + Ctrl+Z Undo | `src/components/SettingsView.tsx` | P3 | `BASELINE` |
| `ArtifactViewerForm.cs` (Folio) | Versioned HTML/Markdown/Mermaid/Code artifacts, View Source, Save As, Browser fallback | `ArtifactSandbox.tsx` (`sandbox="allow-scripts"`, no `allow-same-origin`) + `artifact-viewer` window | P3 | `BASELINE` |
| `BrowserTool.cs` / `BrowserAutomationPanel.cs` / `ReaderView.cs` | Arcana browser rail tool, live screenshot, Take Over/Done input forwarding, Give File, Connect Chrome, Reader | `src/components/BrowserToolPanel.tsx` + `ReaderView.tsx` | P3 | `BASELINE` |
| `MemoryGraphForm.cs` / `SessionMemoryForm.cs` | Hebbian graph view, session memory, facts browser, Dream Mode controls | `src/components/MemoryPanel.tsx` | P3 | `BASELINE` |
| `ResearchForm.cs` | Deep Research runner & cited report viewer | `src/components/ResearchPanel.tsx` | P3 | `BASELINE` |
| `DoctorPanelForm.cs` / `BackendLogBuffer.cs` | `/doctor` checks, resource monitor, live backend log tail | `src/components/DoctorPanel.tsx` | P3 | `BASELINE` |
| `SelfWorkForm.cs` / `ProposalsForm.cs` / `SnapshotsForm.cs` / `BackgroundTasksPanel.cs` / `TaskTranscriptForm.cs` | Background tasks, task transcripts, coding diff proposals, snapshots | `src/components/TasksAndProposalsPanel.tsx` | P3 | `BASELINE` |
| `CompareModeForm.cs` | Side-by-side model/reply compare | `src/components/ComparePanel.tsx` | P3 | `BASELINE` |
| `AvatarOverlayForm.cs` / `LiveAvatarPanel.cs` | Transparent always-on-top draggable click-through Live2D companion + sidebar mini-card | `companion` Tauri window (`src/companion/CompanionApp.tsx`) + `LiveAvatarCard.tsx` | P4 | `BASELINE` |
| `CaptionOverlayForm.cs` / `ChatBubblesForm.cs` | Spoken captions & floating clickable chat bubbles near avatar | `captions` Tauri window (`src/companion/CaptionApp.tsx`) | P4 | `BASELINE` |
| `Live2D/*` / `Live2DZipImporter.cs` | Cubism Core import, DeepSeek-chan UTF-8 ZIP import, expressions, `.motion3.json`, physics, gaze, blink | `src-tauri/src/live2d/importer.rs` + `src/companion/live2dEngine.ts` + `mana-avatar://` protocol | P2/P4 | `BASELINE` |
| `VoiceLoop.cs` / `StreamingReplyPlayer.cs` / `LipSyncDriver.cs` | Mic capture, Silero VAD/RMS, wake word, barge-in, 1-ahead streaming TTS, MFCC/5-vowel lip-sync | `src/voice/voicePipeline.ts` + `lipSync.ts` + `src-tauri/src/voice/mod.rs` | P4 | `BASELINE` |
| `FirstRunWizardForm.cs` | Guided setup for GGUF, Whisper/TTS, Cubism Core, DeepSeek-chan ZIP drag-and-drop | `src/onboarding/FirstRunWizard.tsx` (extended with HW detection + v1.0.0 migration) | P6 | `BASELINE` |
| `VelopackUpdateService.cs` / `build-release.ps1` | Standalone installer & delta updater | `tauri-plugin-updater` + `scripts/build-v2-release.{ps1,sh}` + `v2-release.yml` | P7 | `BASELINE` |

---

## 2. Backend (`node-bot/`) & Plugins (`plugins/`)

| Subsystem | v1.0.0 Implementation | v2.0.0 Migration Action |
|---|---|---|
| Core API Server (`node-bot/server.js`) | Express + WS on loopback `127.0.0.1:5005`, `MANA_LAUNCHER_KEY` auth | **Preserved verbatim**; supervised by Rust `ServiceManager` |
| Memory & Vault (`acp-memory-store.js`, `memory-graph.js`, `session-search-index.js`, `dream-mode.js`, `memory-vault.js`) | SQLite FTS5 + `sqlite-vec` + Hebbian graph + Obsidian Vault sync + Dream Mode | **Preserved verbatim** |
| Local AI (`ai/llama/*`, `model-management.js`, `ai/local-ai.js`) | `llama.cpp` server runtime, profile routing, context & KV management | **Preserved** + extended with cross-platform GPU/VRAM/Metal/ROCm/Vulkan/CPU adapter (`P5`) |
| Voice & TTS (`tts-runtime.js`, `kokoro-runtime.js`, `whisper-discovery.js`, `tools/qwen3tts_service.py`) | `whisper.cpp`, `Qwen3-TTS 0.6B`, `Kokoro`, `GPT-SoVITS`, `Fish Speech` | **Preserved** + cross-platform binary/GPU discovery (`P5`) |
| Arcana (`plugins/browser-automation/*`, `tools/arcana.lock.json`) | Persistent browser profile, ad-host block, Take-Over, site test, Playwright/Arcana | **Preserved** + cross-platform Edge/Chrome/Chromium discovery (`P5`) |
| Credentials (`node-bot/dpapi.js`, `load-env.js`) | Windows DPAPI + Credential Manager + `op://` | **Preserved on Windows** + macOS Keychain & Linux Secret Service adapters (`P5`) |
| External Plugins (`plugins/*` — 21 directories) | Telegram, Discord, Matrix, Obsidian, FFXIV Market, Neuro-Bridge, Cron, Docs, Stock, etc. | **Preserved verbatim** (OS-specific features gated gracefully per platform) |

---

## 3. Frontier Upgrade & Benchmark Program (All 85 Items from `docs/evals/master-upgrade-ledger.md`)

### A. `ADOPTED` Items (52 / 52 Must Remain Preserved)

| # | Item | Wave | Where Implemented | v2.0.0 Preservation Plan |
|---:|---|---|---|---|
| 1 | Context Lookup Speculation (`--lookup` / `ngram-simple` / `ngram-mod`) | 1A | `node-bot/ai/llama/server-config.js` | Preserved in `node-bot` (`P5` cross-platform `--spec-type` flag probing intact) |
| 2 | `llama.cpp` Exact-VRAM Budget Quants | 1A | `node-bot/utils/exact-vram-quant-profiler.js`, `model-management.js` | Preserved; extended for Apple unified memory & ROCm/Vulkan VRAM reporting (`P5`) |
| 3 | RadixAttention / KV Prefix Reuse (`--cache-reuse 256`) | 1A | `server-config.js`, `prompt-composition-report.js`, `chat-reply.js` | Preserved verbatim in `node-bot` |
| 12 | Quest Dynamic KV Sparsity (`q4_0` KV) | 3A | `kv-sparsity-policy.js`, `server-config.js` | Preserved verbatim in `node-bot` |
| 13 | DuoAttention | 3A | `utils/kv-sparsity-policy.js` | Preserved verbatim in `node-bot` |
| 14 | Medusa / Lookahead Decoding (`ngram-map-k`) | 3A | `ai/llama/server-config.js` | Preserved verbatim in `node-bot` |
| 15 | EAGLE / EAGLE-2 (`draft-eagle3`) | 3A | `ai/llama/server-config.js` | Preserved verbatim in `node-bot` |
| 16 | Multi-Token Prediction (`draft-mtp`) | 2 | `ai/llama/server-config.js` | Preserved verbatim in `node-bot` |
| 18 | `bitnet.cpp` (1-bit CPU) | 3A | `ai/cpu-bitnet-worker.js` | Preserved verbatim in `node-bot` |
| 19 | BitNet b1.58 | 3A | `ai/cpu-bitnet-worker.js` | Preserved verbatim in `node-bot` |
| 21 | Breaking the Token Ceiling (1B Byte Model) | 3A | `utils/byte-model-profile.js`, `exact-vram-quant-profiler.js` | Preserved verbatim in `node-bot` |
| 28 | Anthropic Dynamic Tool Search & Deferred Loading | 1B | `ai/tool-source.js`, `ai/chat-reply.js` | Preserved verbatim in `node-bot` |
| 29 | Google Harness-Only Self-Improvement | 1B | `ai/harness-evolver.js`, `self-improvement.js` | Preserved verbatim in `node-bot` |
| 30 | Agentless (AST Symbol Localization + Direct Diffs) | 1B | `utils/ast-symbol-index.js` | Preserved verbatim in `node-bot` |
| 31 | SWE-agent & ACI (`coding__view_file` + syntax gate) | 1B | `ai/coding-tool-source.js` | Preserved verbatim in `node-bot` |
| 32 | Reflexion & Verbal RL | 1B | `self-work-lessons.js`, `self-work-traces.js` | Preserved verbatim in `node-bot` |
| 33 | Terminal-RSI | 3B | `tools/lora-training/rlvr_pipeline.py` | Preserved verbatim |
| 34 | DuetBench-2 Durability Gate | 1B | `post-deploy-eval.js` | Preserved verbatim in `node-bot` |
| 35 | ToolACE / Agent-FLAN Negative Rejection | 1B | `llama-server-runtime.js` | Preserved verbatim in `node-bot` |
| 36 | Pi Harness LoRA Adapters | 3B | `tools/lora-training/rlvr_pipeline.py` | Preserved verbatim |
| 37 | NVIDIA LLM-to-CPU-Code Skill Compilation | 1B | `skills-store.js`, `skill-proposal.js` | Preserved verbatim in `node-bot` |
| 38 | NVIDIA Modular State vs. Long Context | 1B | `ai/tool-context-guard.js`, `ai/llama/tool-reply.js` | Preserved verbatim in `node-bot` |
| 39 | NVIDIA Semantic Data Layer | 4-Sel | `utils/semantic-data-layer.js`, `ai/analysis-tool-source.js` | Preserved verbatim in `node-bot` |
| 40 | ReST-EM / RLVR + Gaming Guard | 3B | `tools/lora-training/rlvr_pipeline.py` | Preserved + cross-platform Gaming Guard (`P5`) |
| 41 | GRPO / DeepSeek-R1 Distillation | 3B | `tools/lora-training/rlvr_pipeline.py` | Preserved verbatim |
| 42 | s1 Test-Time Budget Forcing | 1B | `ai/deep-thinking-tool-source.js`, `ai/sampler-presets.js` | Preserved verbatim in `node-bot` |
| 45 | Laya Amortized Escalation | 3B | `self-work-escalation.js` | Preserved verbatim in `node-bot` |
| 46 | Adversarial Multi-Model Critique | 1B | `ai/adversarial-verifier.js` | Preserved verbatim in `node-bot` |
| 49 | Muse Ember Intelligence-per-Dollar Routing | 1B | `ai/local-ai.js`, `api-spending.js` | Preserved verbatim in `node-bot` |
| 50 | RAW-RAG Primary Recall | 1C | `session-search-index.js`, `memory-ask.js` | Preserved verbatim in `node-bot` |
| 51 | Self-RAG Adaptive Retrieval Gate | 1C | `ai/retriever-runtime.js`, `ai/chat-reply.js` | Preserved verbatim in `node-bot` |
| 52 | `shiori-bert` Conversational Topic Segmentation | 1C | `utils/topic-segmenter.js`, `memory-maintenance.js`, `dream-mode.js` | Preserved verbatim in `node-bot` |
| 53 | HippoRAG (Personalized PageRank) | 3B | `memory-graph.js` | Preserved verbatim in `node-bot` |
| 54 | Speculative RAG | 3B | `utils/speculative-rag.js` | Preserved verbatim in `node-bot` |
| 55 | MemGPT Tiered Context Paging | 1C | `memory-vault.js`, `memory-views.js` | Preserved verbatim in `node-bot` |
| 56 | Generative Agents Scoring & Reflections | 1C | `utils/memory-scoring.js`, `proactive.js`, `check-ins.js`, `relationship-store.js` | Preserved verbatim in `node-bot` |
| 57 | `e-means` FAISS Clustering | 3B | `utils/emeans-cluster.js`, `ai/embedder-runtime.js` | Preserved verbatim in `node-bot` |
| 59 | Google SLEEP Nightly Consolidation | 3B | `dream-mode.js` | Preserved verbatim in `node-bot` |
| 62 | Stanford Internal Personality Modeling | 3B | `dream-mode.js` | Preserved verbatim in `node-bot` |
| 65 | Voice Activity Projection (VAP) | 3C | `ParalinguisticVoiceSignals.cs` -> `src/voice/paralinguistic.ts` | Ported to shared Tauri voice pipeline (`P4`) |
| 66 | SenseVoice Paralinguistic Detection | 3C | `ParalinguisticVoiceSignals.cs`, `BargeInGate.cs`, `AvatarExpressionSelector.cs` | Ported to shared Tauri voice & expression pipeline (`P4`) |
| 72 | AI-Authored JSON Live2D Motions | 1D | `utils/live2d-motion-generator.js`, `assets/avatar/motions/*.motion3.json` | Preserved in `node-bot` + played in Tauri Live2D engine (`P4`) |
| 73 | Live2D Neural Visemes (`Audio2Live2D` / 5-vowel fallback) | 3C | `NeuralVisemeProvider.cs`, `LipSyncDriver.cs` -> `src/voice/lipSync.ts` | Ported to Tauri 60 FPS viseme lip-sync driver (`P4`) |
| 74 | StandRig & Fable + Opus Layer Decomposition | 3C | `tools/avatar-workbench/verify-rig-pipeline.js` | Preserved verbatim |
| 75 | `SmolVLM2-256M` Low-VRAM Gaming Glance | 3C | `vision-capture-bridge.js`, `screen-intents.js` + `src-tauri` screen capture | Preserved in `node-bot` + cross-platform screen capture (`P5`) |
| 76 | OS-World / SeeAct (Set-of-Marks + UIA) | 3C | `SetOfMarksGrounder.cs`, `DesktopActions.cs` | Preserved on Windows (`P2/P5`), gated/documented on macOS/Linux |
| 77 | OmniParser Vision Mark Fallback | 3C | `SetOfMarksGrounder.cs`, `vision-capture-bridge.js` | Preserved in vision bridge + Tauri SoM adapter (`P5`) |
| 79 | `sakuga-vfx` Anime Spring UI & SFX | 1D | `utils/sakuga-spring.js` -> `src/utils/sakugaSpring.ts` | Preserved in `node-bot` + ported to Tauri UI with `prefers-reduced-motion` (`P3/P4`) |
| 80 | LivLiv `@livliv-dev/neuro-bridge` | 3C | `plugins/neuro-bridge/index.js` | Preserved verbatim |
| 82 | Linear Representation Hypothesis / Activation Steering | 3C | `utils/activation-steering.js`, `mood-store.js` | Preserved verbatim in `node-bot` |
| 83 | ICL as Implicit Mesa-Optimization | 1A | `self-work-lessons.js` | Preserved verbatim in `node-bot` |
| 84 | Non-Semantic Prompt-Steering Guardrails | 1A | `node-bot/utils/prompt-hygiene.js` | Preserved verbatim in `node-bot` |

### B. `BENCHMARKED` (2), `REJECTED` (22), and `DEFERRED` (9) Items

- **`BENCHMARKED` (2/2):** `#25` Plato's Key (`tools/spikes/platos-key/`), `#85` MiniMind-3 64M Router (`tools/spikes/minimind-router/`) — preserved as-is in `tools/spikes/`.
- **`REJECTED` (22/22 — MUST NOT be reintroduced):** `#4` SenseNova-Loop-9B, `#5` Bonsai 2.5 27B, `#6` NariQ 27B, `#7` Kintsugi 27B, `#8` ttf Qwen3.8-27B, `#9` Inkling 2 Mini 26B, `#10` Strata/StrataFlux, `#11` TwIL-8B, `#17` DeepSeek-MLA, `#22` Falcon-H1R-7B, `#23` Infini-attention, `#24` CPU-Bypass GPU Scheduler, `#27` Cola/DoT/SpikingBrain, `#47` Weight-Space Brain Implants, `#48` SELFWRITE, `#61` Zero-Backprop/Evolutionary, `#64` Kumo DiskGraph, `#67` CosyVoice 2/3, `#68` BigVGAN v2, `#69` Moshi & Mimi, `#70` AivisSpeech/SBV2, `#78` UI-TARS.
- **`DEFERRED` (9/9 — Kept documented, not forced into v2.0.0):** `#20` LittleBit, `#26` SwaT, `#43` Quiet-STaR, `#44` RLiD, `#58` Memorilla, `#60` Deletion Tuning, `#63` AtlasKV, `#71` Native S2S Codecs, `#81` Layer2D/Yumina/Kokoro-Engine (Kokoro TTS remains secondary fallback only; `Qwen3-TTS 0.6B` remains primary CUDA voice).
