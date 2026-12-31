# Mana (Runelle 1.2 Native Rewrite — Draft)

Standalone native **Runelle `1.2`** + portable C11 rewrite of the Mana local-first AI companion orchestrator, uniting all 5 native Runelle ecosystem binaries (`Aether`, `Elysia`, `Arcana`, `Folio`, `Sylphira`) inside **11.70 MB combined RSS**.

> **Note:** Built cleanly on branch `draft/runelle-1.2-rewrite` strictly inside `runelle/`. No existing JS, React, Rust, docs, config, or lock files on `main` were modified.

## Architecture

| File | Responsibility |
| --- | --- |
| [`runelle.pkg`](runelle.pkg), [`build.sh`](build.sh) | Package manifest (`mana 1.2.0`, `edition = 2026`, `min_runelle = 1.1.0`), static check, native build (`rc4opt_3` + portable C11 runtimes), unit tests, and 4-target cross-check. Links `runtime-stage4-portable.c` + `runtime-stage4-durable.c` + `runtime-stage4-synergy.c` + `mana_http_bridge.c` (never `runtime-stage4-agent-portable.c`). |
| [`runtime/mana_http_bridge.c`](runtime/mana_http_bridge.c) | Portable C11 (POSIX + Win32) loopback/host HTTP/1.1 + SSE server socket helpers, TCP client with non-blocking poll timeout, chunked request decoding, recursive `mkdir -p`, append I/O, binary/UTF-8 stdio helpers, signal handlers (`SIGINT`/`SIGTERM`, `SIGPIPE` ignored), and RSS probe (`-std=c11 -O2 -Wall -Wextra -Werror`). |
| [`src/util.runelle`](src/util.runelle) | Zero-leak string/buffer helpers, URL parser, HTTP/1.1 client, `proc_ipc` capture/framing helpers, BLAKE3 u31 digest helper. |
| [`src/config.runelle`](src/config.runelle) | `.env` + environment loader with local-first fail-closed defaults (`MANA_HOST=127.0.0.1`, `MANA_PORT=5005`, `MANA_ALLOW_REMOTE_AI=0`, `MANA_TOOL_APPROVAL=smart`, `MANA_INFERENCE_ENGINE=aether`). Refuses non-loopback binds without `MANA_ADMIN_SECRET` and refuses non-loopback AI endpoints unless `MANA_ALLOW_REMOTE_AI=1`. |
| [`src/approval.runelle`](src/approval.runelle) | Risk-tiered approval gate (`low`/`medium`/`high`/`destructive`), `smart`/`ask`/`auto` modes (`destructive` **always** requires explicit approval in all modes), pending queue, decision handling, Guardian audit log (in-memory ring + optional JSONL append), and gaming/resource state. |
| [`src/memory.runelle`](src/memory.runelle) | Durable sessions, turns, facts, persona/mood overrides, and `?q=` search backed directly by Runelle `Elysia` via `proc_ipc` (`put`/`get`/`status` with deterministic numeric `u64` keys: `1`=schema, `2`=total turns, `3`=sessions, `4`=persona digest, `1000000+seq`=turn BLAKE3 digest, `2000000+seq`=fact digest) plus `mana_index.json` synced via `dir_lock()` + `atomic_write_sync()`. |
| [`src/inference.runelle`](src/inference.runelle) | Local-first orchestrator calling Runelle `Aether` loopback HTTP `/v1/chat/completions` (both non-streaming and streaming SSE), enforcing `MANA_ALLOW_REMOTE_AI=0`, parsing `<think>...</think>`, `[mood:...]` / `[emotion:...]`, and `<tool_call>{...}</tool_call>`. |
| [`src/browser.runelle`](src/browser.runelle) | Browser orchestrator calling Runelle `Arcana` + `Folio` Page API v1 (`MANA_ARCANA_URL` + `MANA_ARCANA_TOKEN`), enforcing `MANA_ARCANA_ALLOWED_ORIGINS`, tracking bounded activity history. |
| [`src/avatar.runelle`](src/avatar.runelle) | Live avatar orchestrator driving Runelle `Sylphira` via Embed Protocol v1 binary stdio (4-byte LE length + JSON + premultiplied BGRA bytes over `proc_ipc`), probing `"shm":true` for optional zero-copy `shm_ring` fast-path with automatic stdio fallback, mapping moods to Sylphira's 12 `AvatarState` values and speech RMS to `open`/`form` lip-sync. |
| [`src/doctor.runelle`](src/doctor.runelle) | `mana doctor [--json]` and `GET /doctor` returning `{ ok, checks, summary: { pass, warn, fail } }`, verifying local-AI policy, loopback bind safety, MCP opt-in status, Elysia directory, and live versions of all 5 native binaries. |
| [`src/mcp.runelle`](src/mcp.runelle) | Native Runelle MCP JSON-RPC 2.0 stdio server (`mana mcp`) with zero stray stdout bytes, exposing `mana_doctor`, `mana_memory_search`, `mana_browser_snapshot`, `mana_aether_status`, and `mana_avatar_state`. |
| [`src/server.runelle`](src/server.runelle), [`src/main.runelle`](src/main.runelle) | Loopback HTTP/1.1 + SSE server (`mana serve`) and CLI (`serve`, `doctor`, `mcp`, `version`, `help`). |

## Build, Test & Cross-Check

```bash
bash runelle/build.sh --check          # runelle check (12 files) + runelle-pkg resolve
bash runelle/build.sh                  # builds runelle/target/mana (214,328 bytes)
bash runelle/build.sh --test           # builds & runs target/mana_unit_test (7 suites + 1,200-iter stress loop)
bash runelle/build.sh --cross-check    # linux-x64, win64 COFF, linux-arm64 ELF, darwin-arm64 Mach-O
node --test --test-timeout=45000 runelle/tests/ecosystem_e2e.test.mjs
node runelle/tests/bench.mjs           # 7-trial benchmark + combined 6-binary RSS
```

## CLI Usage

```bash
./runelle/target/mana serve [--host 127.0.0.1] [--port 5005]
./runelle/target/mana doctor [--json]
./runelle/target/mana mcp
./runelle/target/mana version [--json]
./runelle/target/mana help
```

### Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `MANA_HOST` / `MANA_PORT` | `127.0.0.1` / `5005` | Bind host & port (non-loopback refused without `MANA_ADMIN_SECRET`) |
| `MANA_ALLOW_REMOTE_AI` | `0` | Must be `1` to allow non-loopback AI endpoints |
| `MANA_ADMIN_SECRET` | unset | Bearer / `X-Mana-Admin-Secret` guard for admin/mode routes and non-loopback binds |
| `MANA_TOOL_APPROVAL` | `smart` | `smart` / `ask` / `auto` (`destructive` always prompts) |
| `MANA_ELYSIA_DIR` / `MANA_ELYSIA_DEVICE` | `./mana-elysia-data` / `1` | Durable Elysia storage directory & device ID |
| `MANA_ARCANA_ALLOWED_ORIGINS` | unset | Comma-separated origin allowlist for browser navigation |
| `MANA_AETHER_BIN`, `MANA_ELYSIA_BIN`, `MANA_ARCANA_BIN`, `MANA_FOLIO_BIN`, `MANA_SYLPHIRA_BIN` | `/home/antigravity/Yuuzulight/*/runelle/target/*` | Paths to the 5 native Runelle ecosystem binaries |
| `MANA_AETHER_URL`, `MANA_AETHER_API_KEY`, `MANA_AETHER_MODEL_ID` | `http://127.0.0.1:8080`, unset, `local` | Local Aether HTTP endpoint & model ID |
| `MANA_ARCANA_URL`, `MANA_ARCANA_TOKEN` | unset | Local Arcana Page API v1 endpoint & bearer token |
| `MANA_SYLPHIRA_MODEL` | unset | Path to sprite/Live2D/VRM avatar asset |
| `MANA_MCP_SERVER_ENABLED` | `0` | Opt-in flag reported by `mana doctor` |

## HTTP API & MCP Routes

- **Core / Ops:** `GET /health`, `GET /doctor`, `GET /models/status`, `GET/POST /gaming/status`, `GET /resources/status`, `GET /telemetry`, `GET /perf/status`, `POST /admin/shutdown`
- **Inference:** `POST /reply`, `POST /reply/stream` (SSE `text/event-stream` forwarding live Aether deltas + `final` event + `[DONE]`)
- **Durable Memory (Elysia):** `GET /sessions[?q=...]`, `GET /sessions/:id`, `GET /sessions/:id/turns[?before=&limit=]`, `GET /api/memory`, `GET/POST /api/memory/notes`, `POST /persona/override`, `POST /persona/override/clear`
- **Approvals & Guardian:** `GET /approvals/pending`, `GET /approvals/guardian-audit[?limit=]`, `GET/POST /approvals/tool-mode`, `POST /approvals/request`, `POST /approvals/:id/decide`
- **Browser (Arcana + Folio):** `GET /browser-automation/activity`, `POST /browser-automation/navigate`, `POST /browser-automation/snapshot`, `POST /browser-automation/cdp`
- **Avatar & Speech (Sylphira):** `GET /avatar/status`, `POST /avatar/update`, `GET /avatar/frame`, `GET/POST /speech`, `GET/POST /tts/override`
- **MCP (`mana mcp` over stdio):** `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call` (`mana_doctor`, `mana_memory_search`, `mana_browser_snapshot`, `mana_aether_status`, `mana_avatar_state`)

## 6-Binary Integration Matrix

| Suite | Result | Verified Scope |
| --- | --- | --- |
| `build.sh --check` | **12/12 OK** | `runelle check` on all `src/` + `tests/unit_test.runelle`, plus `runelle-pkg resolve` |
| `build.sh` | **PASS** | `target/mana` **214,328 B** ELF, zero warnings under `-std=c11 -O2 -Wall -Wextra -Werror` |
| `build.sh --test` | **PASS** | 7 unit suites (config fail-closed, approval gate & destructive lock, memory search, think/mood/tool-call parser, MCP & doctor, avatar state mapping, 1,200-iter zero-leak stress loop) |
| `build.sh --cross-check` | **4/4 PASS** | `linux-x64` (265K), `win64` COFF (422K), `linux-arm64` ELF (437K), `darwin-arm64` Mach-O (371K) |
| `ecosystem_e2e.test.mjs` | **1/1 PASS** (486 ms) | Live `mana` + `aether` (tiny MoE GGUF) + `elysia` (verified via direct `elysia scan`) + `arcana` + `folio` (local HTML fixture) + `sylphira` (BGRA frame bytes > 0 & BLAKE3 hash); `/reply`, `/reply/stream` SSE, `/sessions?q=`, navigate/snapshot, destructive approval block + Guardian audit + approve, `mana mcp` stdio JSON-RPC 2.0, fail-closed `0.0.0.0` bind refusal |

## 7-Trial Benchmark (`node runelle/tests/bench.mjs`)

| Metric | Median | Min | Max |
| --- | ---: | ---: | ---: |
| `mana` binary size | **214,328 B** (209.3 KB) | — | — |
| Cold `mana doctor --json` (probes all 5 binaries) | **16.182 ms** | 14.849 ms | 18.469 ms |
| `GET /health` | **2.106 ms** | 1.911 ms | 4.810 ms |
| Full `/reply` pipeline (`mana` → `aether` → `elysia` → `sylphira`) | **75.744 ms** | 70.281 ms | 252.674 ms |
| `mana` peak RSS (`VmHWM`) | **1,064 KB** (1.04 MB) | — | — |

### Simultaneous 6-Binary Native Ecosystem RSS

| Binary | Live `VmRSS` |
| --- | ---: |
| `mana` | 1,064 KB |
| `aether` | 1,136 KB |
| `elysia` | 828 KB |
| `arcana` | 1,112 KB |
| `folio` | 6,776 KB |
| `sylphira` | 1,060 KB |
| **Combined (all 6 live)** | **11,976 KB (11.70 MB)** |
