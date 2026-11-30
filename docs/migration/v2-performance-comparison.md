# Mana v2.0.0 vs. v1.0.0 — Performance & Resource Comparison

**Captured:** 2026-11-29  
**Host:** Windows 11 (`x86_64`), NVIDIA GeForce RTX 5080 (16,303 MiB, Driver `621.14`)  
**Gaming Guard State:** `ffxiv_dx11.exe` (PID `34684`) active during validation.

---

## 1. Desktop Shell Footprint (Measured)

| Metric | v1.0.0 (`windows-native-launcher` .NET 10) | Retired Electron (`desktop-client`) | v2.0.0 (`mana-desktop` Tauri 2.x) | Notes |
|---|---|---|---|---|
| Self-contained Launcher / Shell Binary | `ManaNativeLauncher.exe` (175.5 KB framework-dep; self-contained .NET 10 + Folio host runtime) | Electron ~150+ MB unpacked Chromium + Node | **`mana-desktop.exe` = 17.91 MB (`18,777,088` bytes)** | Single native Rust binary with embedded `dist/` (`4.21 MB`) |
| Embedded Frontend Assets (`dist/`) | N/A (WinForms + Folio) | Bundled Electron renderer | **`4.21 MB` (`4,416,802` bytes)** | Includes React 18, PixiJS, Mermaid, Marked, DOMPurify, Tailwind |
| Cross-Platform OS Coverage | Windows only (`net10.0-windows`) | Retired | **Windows, macOS (`aarch64`/`x64`), Linux (X11/Wayland)** | Shared single Rust + React/TS codebase |
| Production npm Vulnerabilities | `0` (`node-bot`) | Retired | **`0` (`mana-desktop`) + `0` (`node-bot`)** | Verified via `npm audit --omit=dev` |

---

## 2. Frontier Upgrade & Micro-Benchmark Preservation

Because `ffxiv_dx11.exe` (PID `34684`) was active on the RTX 5080 host, State 3 Gaming Guard properly prevented loading heavy GPU LLM/TTS models during this session. Live GPU LLM/TTS throughput remains anchored to the verified `v1.0.0` RTX 5080 shootout (`docs/evals/master-upgrade-ledger.md`), while CPU/backend micro-benchmarks and regression suites were re-executed directly:

| Benchmark / Suite | v1.0.0 Baseline | v2.0.0 Measured | Verdict |
|---|---|---|---|
| `#79` Sakuga Spring (`10,000` steps) | `0.353 us/step` (`3.53 ms`) | **`0.580 us/step` (`5.80 ms`)** | **Preserved** (`< 50 us/step` gate) |
| Node.js Frontier + Core + Cross-Platform (16 suites) | `106 / 106` pass | **`112 / 112` pass (`21.22s`)** | **Zero regressions** (+6 new adapter tests) |
| Arcana Browser Automation (`plugins/browser-automation`) | `151` pass (`9` live skipped) | **`151 / 151` pass (`2.10s`, `9` live skipped)** | **Zero regressions** |
| Rust Native Core (`mana-desktop/src-tauri`) | N/A | **`11 / 11` pass (`0.06s`)** | **New baseline established** |
| React / TypeScript UI Parity (`mana-desktop`) | N/A | **`6 / 6` pass (`0.26s` tests)** | **New baseline established** |
| Live GPU LLM (`#1`, `#3`, `#12`, `#16`) & Qwen3-TTS (`0.6B`) | `120.5 tok/s` 14B, `111.7 tok/s` 9B 131k `q4_0`, `0.00%` EN/JA TTS | Anchored to v1.0.0 (`ffxiv_dx11` Gaming Guard active) | Backend inference args (`server-config.js`) untouched |

---

## 3. Unmeasured / Pending Interactive Runtime Metrics

- **Interactive Cold/Warm Startup Time & Idle WebView2/WKWebView/WebKitGTK RAM:** Not measured in an automated headless GUI launch on this run; reproducible launch measurement checklist is included in `docs/v2-architecture-guide.md`.
