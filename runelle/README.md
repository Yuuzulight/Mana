# Mana (Runelle 1.2 Native Full-Parity Rewrite — Draft)

Standalone native **Runelle `1.2`** + portable C11 full-parity rewrite of the Mana local-first AI companion orchestrator, uniting all 5 upgraded native Runelle ecosystem binaries (`Aether`, `Elysia`, `Arcana`, `Folio`, `Sylphira`) inside **12.62 MB combined RSS**.

> **Note:** Built strictly on branch `draft/runelle-1.2-rewrite` inside `runelle/`. No existing JS, React, Rust, docs, config, or lock files on `main` were modified.

## Architecture

| File | Responsibility |
| --- | --- |
| [`runelle.pkg`](runelle.pkg), [`build.sh`](build.sh) | Package manifest (`mana 1.2.0`, `edition = 2026`, `min_runelle = 1.1.0`), static check, native build (`rc4opt_3` + portable C11 runtimes), unit tests, and 4-target cross-check. Links `runtime-stage4-portable.c` + `runtime-stage4-durable.c` + `runtime-stage4-synergy.c` + `runtime-stage4-gui.c` + `mana_http_bridge.c` (never `runtime-stage4-agent-portable.c`). |
| [`runtime/mana_http_bridge.c`](runtime/mana_http_bridge.c) | Portable C11 (POSIX + `#if defined(_WIN32)`) HTTP/1.1 + SSE socket bridge, chunked request decoder, `mana_list_dir`, `mana_realpath`, `mana_remove_file`, `mana_file_size`, `mana_platform_name`, Win32 UI Automation stub / fail-closed Linux policy (`mana_desktop_ui_action`), signals, and RSS probe (`-std=c11 -O2 -Wall -Wextra -Werror`). |
| [`src/util.runelle`](src/util.runelle) | Zero-leak string/buffer helpers, FIPS 180-4 `sha256_hex` (`crypto.runelle`), Base64 codec, milli-float formatters, strict path-traversal guards (`safe_rel_path_ok`, `path_within_root`), URL parser, HTTP/1.1 client, `proc_ipc` capture helpers, webhook secret redaction, and BLAKE3 u31 digest helper. |
| [`src/config.runelle`](src/config.runelle) | `.env` + environment loader with local-first fail-closed defaults (`MANA_HOST=127.0.0.1`, `MANA_PORT=5005`, `MANA_ALLOW_REMOTE_AI=0`, `MANA_TOOL_APPROVAL=smart`, `TTS_PROVIDER=synth`, `MANA_SYLPHIRA_SHM=1`). Refuses non-loopback binds without `MANA_ADMIN_SECRET` and non-loopback AI/embedder/TTS/webhook endpoints unless `MANA_ALLOW_REMOTE_AI=1`. |
| [`src/approval.runelle`](src/approval.runelle) | Risk-tiered approval gate (`low`/`medium`/`high`/`destructive`), `smart`/`ask`/`auto` modes (`destructive` always requires explicit approval in all modes), approved-ID single-use consumption ring, `appr_queue_forced` mandatory human gate (used by `self-work`), Guardian audit log, and gaming/resource state. |
| [`src/memory.runelle`](src/memory.runelle) | Durable sessions, turns, facts, and persona/mood overrides backed directly by Runelle `Elysia` via `proc_ipc` (`put`/`get`/`status` with deterministic numeric `u64` keys) plus `mana_index.json` synced via `dir_lock()` + `atomic_write_sync()`. |
| [`src/retriever.runelle`](src/retriever.runelle) | BM25 (`k1=1.2, b=0.75`) + TF-IDF hybrid inverted index over sessions, durable notes, and ingested document chunks using overflow-safe scaled integer arithmetic, persisted atomically via `atomic_write_sync()`. Optional `RETRIEVER_EMBEDDER_URL` enforces loopback when `MANA_ALLOW_REMOTE_AI=0`. Powers ranked `GET /sessions?q=...` and `GET /api/memory/search?q=...`. |
| [`src/inference.runelle`](src/inference.runelle) | Local-first orchestrator calling Runelle `Aether` loopback HTTP (`/v1/chat/completions` sync + SSE, `/health`, `/props`, `/lora-adapters`), enforcing `MANA_ALLOW_REMOTE_AI=0`, parsing `<think>...</think>`, `[mood:...]` / `[emotion:...]`, and `<tool_call>{...}</tool_call>`. |
| [`src/browser.runelle`](src/browser.runelle) | Browser orchestrator calling Runelle `Arcana` + `Folio` Page API v1 (`MANA_ARCANA_URL` + `MANA_ARCANA_TOKEN`), enforcing `MANA_ARCANA_ALLOWED_ORIGINS`, exposing `/panel` integration and bounded activity history. |
| [`src/avatar.runelle`](src/avatar.runelle) | Live avatar orchestrator driving Runelle `Sylphira` via Embed Protocol v1 binary stdio with zero-copy `shm_ring` negotiation (`"shmName"` on `open`, automatic stdio fallback on error, clean `shm_unlink` on close). Caches latest premul BGRA frame (up to 256 KB) for live Web UI `<canvas>` rendering (`/avatar/frame?includePixels=1` and `?raw=1`) and accepts DSP `LipSync` visemes. |
| [`src/audio_voice.runelle`](src/audio_voice.runelle) | Local Voice/Audio/STT/TTS subsystem built on `gui.runelle` (`r4_audio_*` RIFF/WAVE PCM16 writer) and `audio_dsp.runelle` (`dsp_rms_q16`, `dsp_lipsync_step` FFT spectral centroid). Built-in deterministic PCM WAV synthesizer (`synth`/`local`), optional local `piper` / `qwen3-tts` (loopback enforced), live Sylphira viseme streaming, and fail-closed local Whisper CLI adapter (`WHISPER_BIN`/`WHISPER_MODEL`, returns `503` with `remoteFallback: false` when missing). |
| [`src/plugins.runelle`](src/plugins.runelle) | Native 7-plugin suite: `cron-scheduler` (`mana_cron.json` atomic persistence), `document-reader` (MD/TXT/HTML/JSON/CSV chunker -> Retriever + Elysia), `obsidian-vault` (traversal-guarded, approval-gated writes; sibling default dir keeps Elysia store pure), `editor-workspace` (traversal-guarded files, proposals, atomic snapshots, SHA-256 stale `409` restore guard), `self-work` (mandatory human approval gate even in `auto` mode), `desktop-control` (allowlist + Win32 UIA stub / fail-closed Linux policy), and `bridges` (Discord/Telegram/Matrix with loopback guard and secret redaction). |
| [`src/migrate.runelle`](src/migrate.runelle) | Fail-closed legacy Elysia primary migration CLI (`mana migrate-memory <legacy_dir> <elysia_dir> <device_id>`). Strictly parses JSON, computes FIPS SHA-256 backup manifest digest (`crypto.runelle`), writes sibling backup `<elysia_dir>.backup_<sha8>/`, preflights key budget (10,000 max), imports into live `Elysia`, re-scans and verifies every single record via `elysia scan`, and atomically writes `.elysia-primary-v1.json`. |
| [`src/webui.runelle`](src/webui.runelle) | Embedded zero-Node, zero-React-build, responsive dark/light companion Web UI served at `GET /` (and `mana ui [--port=PORT]`). Strict CSP, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, XSS-safe `textContent` DOM updates only (zero `innerHTML`), and zero leaked `MANA_ADMIN_SECRET`. |
| [`src/doctor.runelle`](src/doctor.runelle), [`src/mcp.runelle`](src/mcp.runelle), [`src/server.runelle`](src/server.runelle), [`src/main.runelle`](src/main.runelle) | Diagnostics (`voice-whisper`, `voice-tts`, 5 ecosystem binaries, loopback safety), MCP JSON-RPC 2.0 stdio server (`mana mcp`), HTTP/1.1 + SSE server, and CLI (`serve`, `ui`, `migrate-memory`, `doctor`, `mcp`, `version`, `help`). |

## Build, Test & Cross-Check

```bash
bash runelle/build.sh --check          # runelle check (17 files) + runelle-pkg resolve
bash runelle/build.sh                  # builds runelle/target/mana (360,008 bytes)
bash runelle/build.sh --test           # builds & runs target/mana_unit_test (11 suites + 1,200-iter stress loop)
bash runelle/build.sh --cross-check    # linux-x64, win64 COFF, linux-arm64 ELF, darwin-arm64 Mach-O
node --test --test-timeout=60000 runelle/tests/ecosystem_e2e.test.mjs
node runelle/tests/bench.mjs           # 7-trial benchmark + combined 6-binary RSS
```

## CLI Usage

```bash
./runelle/target/mana serve [--host 127.0.0.1] [--port 5005]
./runelle/target/mana ui [--host 127.0.0.1] [--port 5005]
./runelle/target/mana migrate-memory <legacy_dir> <elysia_dir> <device_id>
./runelle/target/mana doctor [--json]
./runelle/target/mana mcp
./runelle/target/mana version [--json]
./runelle/target/mana help
```

## HTTP API & MCP Routes

- **Web UI:** `GET /` (strict CSP, `nosniff`, `no-referrer`, zero secret leak, connects live to SSE chat, Sylphira canvas, sessions, memory/BM25, Arcana `/panel`, approvals, Aether, doctor, voice/TTS, workspace, self-work, plugins, gaming mode)
- **Core / Ops:** `GET /health`, `GET /doctor`, `GET /models/status` (includes Aether `/props` + `/lora-adapters`), `GET/POST /gaming/status`, `GET /resources/status`, `GET /telemetry`, `GET /perf/status`, `POST /admin/shutdown`
- **Inference:** `POST /reply`, `POST /reply/stream` (SSE)
- **Memory & BM25+TF-IDF Retriever:** `GET /sessions[?q=...]`, `GET /sessions/:id`, `GET /sessions/:id/turns`, `GET /api/memory`, `GET/POST /api/memory/notes`, `GET /api/memory/search?q=...`, `GET /admin/retriever/status`, `POST /admin/retriever/rebuild`, `POST /persona/override`, `POST /persona/override/clear`
- **Voice / Audio / STT / TTS:** `POST /tts/speak` (JSON with `wavBase64` + visemes, or raw `audio/wav`), `POST /transcribe`, `POST /transcribe-only`, `POST /transcribe-partial`, `GET/POST /speech`, `GET/POST /tts/override`
- **Approvals & Guardian:** `GET /approvals/pending`, `GET /approvals/guardian-audit[?limit=]`, `GET/POST /approvals/tool-mode`, `POST /approvals/request`, `POST /approvals/:id/decide`
- **Browser (Arcana + Folio):** `GET /browser-automation/activity`, `POST /browser-automation/navigate`, `POST /browser-automation/snapshot`, `POST /browser-automation/cdp`
- **Avatar (Sylphira + `shm_ring`):** `GET /avatar/status`, `POST /avatar/update`, `GET /avatar/frame[?includePixels=1|?raw=1]`
- **Plugins:** `GET/POST /briefing`, `GET/POST /cron`, `POST /documents/ingest`, `GET/POST /obsidian/notes`, `GET/POST /editors/workspace`, `GET /editors/workspace/files`, `GET /editors/workspace/file`, `GET/POST /editors/workspace/proposals`, `GET /editors/workspace/proposals/:id`, `POST /editors/workspace/proposals/:id/approve`, `GET /editors/workspace/snapshots`, `POST /editors/workspace/snapshots/:id/restore`, `GET /self-work`, `POST /self-work/start`, `POST /self-work/stop`, `GET /self-work/lessons`, `GET /desktop-control/status`, `POST /desktop-control/enable|allow-app|pause|resume|stop|action`, `GET/POST /bridges/status`
- **MCP (`mana mcp` over stdio):** `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`

## Verification Matrix

| Suite | Result | Verified Scope |
| --- | --- | --- |
| `build.sh --check` | **17/17 OK** | `runelle check` on all `src/` + `tests/unit_test.runelle`, plus `runelle-pkg resolve` |
| `build.sh` | **PASS** | `target/mana` **360,008 B** ELF, zero warnings under `-std=c11 -O2 -Wall -Wextra -Werror` |
| `build.sh --test` | **PASS** | 11 unit suites (config safety, SHA-256/Base64, approval gate, BM25 ranking, WAV+LipSync+Whisper 503, Web UI security, traversal/chunking/self-work/desktop/bridges redaction, parser, MCP/doctor, avatar mapping, 1,200-iter zero-leak stress loop) |
| `build.sh --cross-check` | **4/4 PASS** | `linux-x64` ELF (471K), `win64` COFF (718K), `linux-arm64` ELF (742K), `darwin-arm64` Mach-O (635K) |
| `ecosystem_e2e.test.mjs` | **1/1 PASS** (1,296 ms) | Live all-6 upgraded native binaries: Web UI (CSP, zero secret leak, `vm.Script`), `mana ui` CLI, `shm_ring` Sylphira frames, `/tts/speak` WAV + LipSync + `audio/wav`, Whisper `503`, `/documents/ingest` -> BM25 rebuild -> ranked search, `editor-workspace` proposal/approve/restore/`409`/`403`, `self-work` gate, `obsidian` gate, `desktop-control`, `cron` persistence, `migrate-memory` + direct `elysia scan` + corrupt JSON fail-closed, Arcana `/panel` + Folio multi-resource, Aether `/props` + `/lora-adapters`, `mana mcp` stdio, fail-closed `0.0.0.0` refusal |

## 7-Trial Benchmark (`node runelle/tests/bench.mjs`)

| Metric | Median | Min | Max |
| --- | ---: | ---: | ---: |
| `mana` binary size | **360,008 B** (351.6 KB) | — | — |
| Cold `mana doctor --json` | **19.883 ms** | 17.902 ms | 25.500 ms |
| `GET /health` | **2.490 ms** | 2.209 ms | 6.260 ms |
| BM25 `GET /api/memory/search` | **1.510 ms** | 1.280 ms | 2.992 ms |
| `POST /tts/speak` (WAV + LipSync + Sylphira `shm_ring`) | **41.719 ms** | 39.181 ms | 44.381 ms |
| Full `/reply` pipeline (`mana` → `aether` → `elysia` → `sylphira` `shm_ring`) | **112.989 ms** | 106.330 ms | 290.618 ms |
| `mana` peak RSS (`VmHWM`) | **1,352 KB** (1.32 MB) | — | — |

### Simultaneous 6-Binary Native Ecosystem RSS

| Binary | Live `VmRSS` |
| --- | ---: |
| `mana` | 1,352 KB |
| `aether` | 1,420 KB |
| `elysia` | 828 KB |
| `arcana` | 1,156 KB |
| `folio` | 7,004 KB |
| `sylphira` | 1,164 KB |
| **Combined (all 6 live)** | **12,924 KB (12.62 MB)** |
