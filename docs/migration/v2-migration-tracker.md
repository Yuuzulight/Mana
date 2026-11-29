# Mana v2.0.0 — Migration Progress Tracker

**Target:** Unified Cross-Platform Tauri 2.x Desktop Architecture (Windows, macOS, Linux)  
**Baseline Release:** `v1.0.0` (`eda289b625b2c4ed99c568b41b0369c30a43a597` on `main`)  
**Migration Branch:** `feat/v2-tauri-migration`  
**Non-Negotiable Constraint:** **Zero Electron** in active application code, dependencies, build scripts, or installers.

---

## Milestone Status

| Phase | Name | Status | Scope & Notes | Commit |
|---:|---|---|---|---|
| 0 | Repository Audit & Baseline | `IN_PROGRESS` | Branch `feat/v2-tauri-migration` created from `v1.0.0`; Node 106/106 baseline green; C# suite running; parity & baseline docs authored | — |
| 1 | Architecture & Technical Validation | `PENDING` | ADRs 001–007, Tauri 2.x shell design, WebView parity notes, Live2D WebGL2 + scoped protocol, Folio sandbox, Arcana cross-platform design | — |
| 2 | Application Foundation (`mana-desktop/`) | `PENDING` | Tauri 2.x Rust backend, least-privilege capabilities, `ManaPaths`, `ServiceManager`, `hardware`, `live2d/importer`, `migration`, `settings`, `voice` | — |
| 3 | UI, Folio & Arcana Migration | `PENDING` | React 18 + TS + Tailwind design system (all 6 `DarkTheme` presets), 3-pane chat, 9-group Settings, Folio sandboxed viewer, Arcana Browser Tool | — |
| 4 | Live2D Companion & Voice Pipeline | `PENDING` | Transparent always-on-top `companion` window, `captions`, `pixi-live2d-display` + PNG fallback, WebAudio VAD/barge-in, 1-ahead streaming TTS, MFCC/5-vowel lip-sync | — |
| 5 | Cross-Platform Inference & `node-bot` | `PENDING` | `platform-adapter.js`, macOS/Linux Keychain/SecretService, CUDA/Metal/ROCm/Vulkan/CPU detection, cross-platform process/browser/gaming adapters | — |
| 6 | Onboarding & Safe v1.0.0 Migration | `PENDING` | Hardware-aware `FirstRunWizard`, GGUF validator, Live2D SDK/DeepSeek-chan importer, versioned resumable v1.0.0 -> v2.0.0 migration + backup/restore | — |
| 7 | Packaging, Updater & CI/CD | `PENDING` | Windows/macOS/Linux release scripts, `tauri-plugin-updater`, multi-OS GitHub Actions CI & release workflows, AGPL-3.0/Live2D exclusion checks | — |
| 8 | Validation, Benchmarks & Security Audit | `PENDING` | Full Rust/UI/Node/C# regression runs, startup/RAM/size comparison vs v1.0.0, security boundary audit, platform compatibility matrix | — |
| 9 | Cleanup & Release Candidate Prep | `PENDING` | Retire active Electron refs safely (preserving v1.0.0 buildability or relocating helpers), update README/CHANGELOG/guides, final migration report | — |

---

## Active Decisions & Risks Log

- **Gaming Guard Active During Execution:** `ffxiv_dx11.exe` (PID `34684`) is running on the RTX 5080 host; heavy live GPU model/TTS benchmarks are deferred/respected per State 3 Gaming Guard (`>= 10 GB` VRAM headroom preserved). Deterministic/unit/build/startup/RAM measurements run cleanly.
- **Rust / MSVC Toolchain Verified:** `rustc 1.99.0` (`stable-x86_64-pc-windows-msvc`), Visual Studio 18 BuildTools (`VC.Tools.x86.x64`), `node v22.23.4`, `dotnet 10.0.403`, `cmake 4.4.4`.
- **Untracked User Files Guard:** Workspace contains local untracked files (`assets/`, `marketing/`, `docs/plans/`, etc.). All git commits MUST use explicit file paths (`git add <paths>`), never `git add -A` or `git clean`.
- **Electron Helper Coupling:** `windows-native-launcher/ManaNativeLauncher.csproj` line 158 references `../desktop-client/scripts/prepare-portable-python.js`. Phase 9 cleanup must relocate or preserve this helper before retiring `desktop-client/`.
