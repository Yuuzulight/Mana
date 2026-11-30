# Mana v2.0.0 — Migration Progress Tracker

**Target:** Unified Cross-Platform Tauri 2.x Desktop Architecture (Windows, macOS, Linux)  
**Baseline Release:** `v1.0.0` (`eda289b625b2c4ed99c568b41b0369c30a43a597` on `main`)  
**Migration Branch:** `feat/v2-tauri-migration`  
**Non-Negotiable Constraint:** **Zero Electron** in active application code, dependencies, build scripts, or installers.

---

## Milestone Status

| Phase | Name | Status | Scope & Verification |
|---:|---|---|---|
| 0 | Repository Audit & Baseline | `DONE` | Branch `feat/v2-tauri-migration` created from `v1.0.0`; C# `1664/1664` + Node `106/106` baselines recorded; `v2-baseline-report.md` & `v2-feature-parity-matrix.md` committed (`42cd7ddd`) |
| 1 | Architecture & Technical Validation | `DONE` | ADRs 001–007, WebView2/WKWebView/WebKitGTK matrix, security boundaries authored in `v2-architecture.md` (`093c6274`) |
| 2 | Application Foundation (`mana-desktop/`) | `DONE` | Tauri 2.x Rust shell, capabilities, `ManaPaths`, `ServiceManager`, `hardware`, `live2d/importer`, `migration`, `settings`, `voice` — `cargo test` `11/11` pass (`50abbe06`) |
| 3 | UI, Folio & Arcana Migration | `DONE` | React 18 + TS + Tailwind (all 6 `DarkTheme` presets), 3-pane chat, 9-group Settings, Folio opaque sandbox, Arcana Browser Tool — `vite build` + Vitest `6/6` pass (`a75f4219`) |
| 4 | Live2D Companion & Voice Pipeline | `DONE` | Transparent always-on-top `companion` & `captions` windows, `pixi-live2d-display` + PNG fallback, `AvatarStateArbiter`, 1-ahead streaming TTS, 60 FPS viseme lip-sync (`a75f4219`) |
| 5 | Cross-Platform Inference & `node-bot` | `DONE` | `platform-adapter.js`, macOS/Linux Keychain/SecretService, CUDA/Metal/ROCm/Vulkan/CPU detection, cross-platform Arcana/Whisper/Llama discovery — `112/112` Node tests pass (`13b9756b`) |
| 6 | Onboarding & Safe v1.0.0 Migration | `DONE` | Hardware-aware `FirstRunWizard`, GGUF validator, Live2D SDK/DeepSeek-chan importer, non-destructive `v1.0.0` -> `v2.0.0` migration + backup/restore (`a75f4219`) |
| 7 | Packaging, Updater & CI/CD | `DONE` | `scripts/build-v2-release.{ps1,sh}`, `tauri-plugin-updater`, `.github/workflows/v2-ci.yml`, `v2-release.yml` (`23d1f619`) |
| 8 | Validation, Benchmarks & Security Audit | `DONE` | `cargo build --release` (`17.91 MB` exe), Arcana `151/151`, `0` prod npm vulns, `v2-security-audit.md`, `v2-performance-comparison.md`, `v2-platform-compatibility-matrix.md` (`b33db58c`) |
| 9 | Cleanup & Release Candidate Prep | `DONE` | Relocated shared helpers, retired `windows-launcher/` & `desktop-client/`, updated `README.md`, `CHANGELOG.md`, `docs/v2-architecture-guide.md`, `v2-migration-report.md` |

---

## Verified Test Summary (Final)

- **Rust (`cargo test`):** `11 passed, 0 failed`
- **Rust Release Build (`cargo build --release`):** `Finished` (`mana-desktop.exe` = `17.91 MB`)
- **Frontend (`npm run build && npm test`):** `tsc --noEmit` + `vite build` (`4.21 MB`) + Vitest `6 passed, 0 failed`
- **Node.js Frontier + Core + Cross-Platform (16 suites):** `112 passed, 0 failed`
- **Node.js Decoupled Helper Tests (`sakuga-spring` + `analysis-runtime-provision`):** `5 passed, 0 failed`
- **Arcana Browser Plugin (`plugins/browser-automation`):** `151 passed, 0 failed, 9 skipped (live Chromium)`
- **C# Legacy Baseline (`ManaNativeLauncher.Tests`):** `1664 passed, 0 failed`; `dotnet build` (`0 Error(s)`) after decoupling `prepare-portable-python.js`
- **Production Security Audit (`npm audit --omit=dev`):** `0` vulnerabilities in `mana-desktop` and `node-bot`
