# Mana v2.0.0 — Final Cross-Platform Migration Report

**Branch:** `feat/v2-tauri-migration` (branched from `v1.0.0` tag `eda289b6`)  
**Release Candidate:** `v2.0.0-rc.1` (ready for owner review; **not merged** into `main` and **not published**)  
**Date:** 2026-11-29

---

## 1. Executive Summary

Mana has been migrated from a Windows-only .NET 10 WinForms launcher + legacy Electron apps to a unified, lightweight, cross-platform **Tauri 2.x (Rust) + React 18 / TypeScript** desktop application (`mana-desktop/`), paired with the preserved `node-bot/` AI backend and `plugins/` ecosystem extended with cross-platform OS/hardware/browser adapters. **Electron is completely absent** from the active codebase, dependencies, build pipelines, and release artifacts.

---

## 2. Deliverables Checklist (23 / 23 Addressed)

| # | Deliverable | Location / Status | Verification |
|---:|---|---|---|
| 1 | Functioning Tauri-based Mana app | `mana-desktop/` (`src-tauri/` + `src/`) | `cargo build --release` succeeded (`17.91 MB` exe); `cargo test` `11/11` pass |
| 2 | Unified cross-platform desktop architecture | `docs/migration/v2-architecture.md`, `src-tauri/src/platform/*` | Win/macOS/Linux abstractions compiled & unit-tested |
| 3 | Complete shared frontend | `mana-desktop/src/` (3-pane UI, 6 themes, 9-group Settings) | `tsc --noEmit && vite build` (`4.21 MB`); Vitest `6/6` pass |
| 4 | Integrated Live2D desktop companion | `CompanionApp.tsx`, `CaptionApp.tsx`, `live2d/importer.rs` | DeepSeek-chan UTF-8 ZIP + traversal tests pass; WebGL2 + PNG fallback |
| 5 | Preserved Folio functionality & isolation | `ArtifactSandbox.tsx`, `ArtifactsPanel.tsx`, `artifact-viewer.json` | Opaque `sandbox="allow-scripts"` + `connect-src 'none'` tested |
| 6 | Preserved Arcana functionality | `BrowserToolPanel.tsx`, `plugins/browser-automation/index.js` | `151/151` plugin unit tests pass (`9` live-browser skipped) |
| 7 | Preserved AI backend functionality | `node-bot/` + `ServiceManager` (`MANA_LAUNCHER_KEY`) | Loopback auth, sessions, memory, TTS, MCP preserved |
| 8 | Preserved Frontier Upgrade Program (85 items) | `docs/migration/v2-feature-parity-matrix.md` | All `52 ADOPTED` upgrades preserved; `112/112` Node tests pass |
| 9 | Hardware-aware inference management | `src-tauri/src/hardware/mod.rs`, `node-bot/utils/platform-adapter.js` | CUDA, Metal unified mem, ROCm, Vulkan, CPU unit-tested |
| 10 | Cross-platform onboarding | `src/onboarding/FirstRunWizard.tsx` | HW detect, GGUF scan/validate, Cubism Core & DeepSeek-chan import |
| 11 | Safe migration from v1.0.0 | `src-tauri/src/migration/mod.rs` | Non-destructive backup + DPAPI decrypt + portable ZIP tested |
| 12 | Cross-platform packaging configs | `scripts/build-v2-release.{ps1,sh}`, `tauri.conf.json` | Excludes AGPL-3.0 `searxng` & proprietary Live2D assets |
| 13 | Application update infrastructure | `tauri-plugin-updater` + `check_for_updates_cmd` | Respects `MANA_AUTO_UPDATE_ENABLED=0` |
| 14 | Updated automated tests | Rust (`11`), Vitest (`6`), Node (`112`), Arcana (`151`) | Zero failures across all automated suites run |
| 15 | Updated CI/CD workflows | `.github/workflows/v2-ci.yml`, `v2-release.yml` | Matrix for Windows, macOS (Apple Silicon & Intel), Linux |
| 16 | Updated technical & user documentation | `docs/v2-architecture-guide.md`, `README.md`, `CHANGELOG.md` | Complete architecture, setup, security, troubleshooting |
| 17 | Before-and-after measurements | `docs/migration/v2-performance-comparison.md` | Release exe `17.91 MB`, `dist/` `4.21 MB`, Sakuga `0.58 us/step` |
| 18 | Feature parity report | `docs/migration/v2-feature-parity-matrix.md` | Complete mapping of UI, backend, and 85 Frontier items |
| 19 | Platform & hardware compatibility matrix | `docs/migration/v2-platform-compatibility-matrix.md` | Explicitly separates tested vs implemented-unverified targets |
| 20 | Security & dependency audit | `docs/migration/v2-security-audit.md` | `0` prod npm vulnerabilities (`mana-desktop` & `node-bot`) |
| 21 | Complete migration summary | `docs/migration/v2-migration-report.md` (this report) | Complete |
| 22 | Limitations, blockers & unverified items | Listed in Section 3 below | Documented transparently |
| 23 | Release candidate ready for owner review | Branch `feat/v2-tauri-migration` (`v2.0.0-rc.1`) | Clean git history; `main` and `v1.0.0` untouched |

---

## 3. Remaining Limitations, Unverified Targets & External Blockers

1. **macOS (`aarch64`/`x86_64`) & Linux (X11/Wayland) Runtime Execution:** Cross-platform code, paths, Keychain/SecretService, Metal/ROCm/Vulkan probes, and browser discovery are unit-tested on Windows via mocks, and CI workflows are configured, **but have not yet been executed on physical macOS or Linux hardware**.
2. **Code Signing & Notarisation:** Blocked on external owner secrets (`TAURI_SIGNING_PRIVATE_KEY`, Windows Authenticode certificate, Apple Developer ID + notarisation credentials).
3. **Live Heavy GPU LLM/TTS Benchmarks During Session:** State 3 Gaming Guard (`ffxiv_dx11.exe` active) prevented loading large GPU models; live RTX 5080 throughput remains anchored to the verified `v1.0.0` ledger (`docs/evals/master-upgrade-ledger.md`).
4. **Interactive Cold/Warm Startup & WebView2 Idle RAM:** Not measured in an automated headless GUI run; reproducible steps are documented in `docs/v2-architecture-guide.md`.
5. **Windows-Only Subsystems Isolated:** Win32 UIA (`DesktopActions.cs` / Set-of-Marks `#76`) and Windows `python.exe` portable embeddable prep remain Windows-specific; macOS/Linux degrade cleanly without blocking the main app.
