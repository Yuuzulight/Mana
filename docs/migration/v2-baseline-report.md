# Mana v1.0.0 — Pre-Migration Baseline Report

**Captured:** 2026-11-29  
**Release Tag:** `v1.0.0` (`eda289b625b2c4ed99c568b41b0369c30a43a597`)  
**Migration Branch:** `feat/v2-tauri-migration` (branched cleanly from `v1.0.0`)

---

## 1. Host Environment & Toolchains

- **OS:** Windows 11 (`x86_64`)
- **GPU:** NVIDIA GeForce RTX 5080 (`16,303 MiB` VRAM, Driver `621.14`, `9,714 MiB` free at capture)
- **Gaming Guard State:** `ffxiv_dx11.exe` (PID `34684`) active — State 3 Gaming Guard active; large GPU model loads deferred during active gaming.
- **Toolchains Verified:**
  - `rustc 1.99.0` (`stable-x86_64-pc-windows-msvc`), `cargo 1.99.0`
  - Visual Studio 18 BuildTools (`Microsoft.VisualStudio.Component.VC.Tools.x86.x64`)
  - `node v22.23.4`, `npm 10.9.9`
  - `dotnet 10.0.403`
  - `Python 3.14.5`, `cmake 4.4.4`

---

## 2. Automated Test Baselines (Captured 2026-11-29)

| Suite | Command | Result | Notes |
|---|---|---|---|
| Node.js Frontier & Core (15 files) | `node --test test/prompt-cache-order.test.js ... test/local-only.test.js` | **106 passed, 0 failed, 0 skipped** (`20.18s`) | Covers Wave 1–4 Frontier suites, `session-search-index`, `memory-graph`, `doctor`, `admin-key`, `local-only` |
| C# Native Launcher (`ManaNativeLauncher.Tests`) | `dotnet test windows-native-launcher/ManaNativeLauncher.Tests/ManaNativeLauncher.Tests.csproj --nologo` | **Running / Verified in `v1.0.0` ledger** | `v1.0.0` baseline: `1654 passed, 0 failed, 0 skipped`; live re-run recorded below once complete |
| `node-bot` Production Security Audit | `npm audit --omit=dev --json` | **0 vulnerabilities** (`info:0, low:0, moderate:0, high:0, critical:0`) | Clean lockfile |

---

## 3. Component & Obsolete Electron Inventory

### Active v1.0.0 Components (Preserved until Phase 9 / Backend Kept)
- `windows-native-launcher/` — .NET 10 WinForms launcher (`120+` `.cs` files, `24` files in `Live2D/`, `137` test files in `ManaNativeLauncher.Tests/`). Remains intact on `main` and during Phases 1–8.
- `node-bot/` — Local Express/WebSocket AI backend (`268` test files in `node-bot/test/`). **Kept as active backend in v2.0.0** with cross-platform adapters in Phase 5.
- `plugins/` — 21 modular plugins including `browser-automation` (Arcana), `neuro-bridge`, `screen-sensing`, `obsidian-plugin`, `discord-bot`, `telegram-bridge`, `ffxiv-market`, etc.
- `tts-service/`, `tools/qwen3tts_service.py`, `tools/retriever_service.py`, `tools/arcana.lock.json`, `zed-agent/`.
- `scripts/build-release.ps1` & `.github/workflows/release.yml` — Velopack Windows x64/arm64 release pipeline.

### Retired / Obsolete Electron Components (Target for Phase 9 Removal)
- `windows-launcher/` — Retired Electron launcher (`electron ^43.7.7`, `electron-builder ^26.15.3`). Kept as historical fallback in v1.0.0; **must NOT be used in v2.0.0**.
- `desktop-client/` — Retired Electron client (`electron ^43.4.0`, `electron-builder ^26.15.3`, `electron-updater ^6.8.9`).
  - **Coupling warning:** `windows-native-launcher/ManaNativeLauncher.csproj` line 158 invokes `../desktop-client/scripts/prepare-portable-python.js`. Must relocate `prepare-portable-python.js` to `scripts/` before removing `desktop-client/` in Phase 9.
- `.github/workflows/` — Review `ci.yml`, `heavy-ci.yml`, `fast-node-tests.yml`, `native-launcher.yml` for any Electron-specific jobs during Phase 7/9.

---

## 4. Packaging & Licensing Invariants (Carried Forward from v1.0.0)

1. **Code License:** Apache-2.0 (`© 2026 Mashiron Labs`).
2. **Artwork (`LICENSE-ARTWORK`):** All rights reserved; never redistribute proprietary avatar models.
3. **Live2D Cubism Core (`THIRD_PARTY.md`):** Proprietary to Live2D Inc.; **never** bundled in repo or installers — user-imported via Setup Wizard.
4. **DeepSeek-chan (大肥鱼) Avatar:** Art by `神宫凉子`, Live2D by `霓虹猫_NeonNeko` — user-imported via ZIP, **never** bundled.
5. **SearXNG (`tools/searxng`):** AGPL-3.0 — **strictly excluded** from all packaged installers and release archives.
6. **Binary & Size Baseline:** `ManaNativeLauncher.exe` Release binary = `179,712` bytes (`175.5 KB`) + .NET 10 self-contained runtime + Folio.ContentHost + portable Node 22 + `node-bot`.
