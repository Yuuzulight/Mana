# Mana v2.0.0 — Cross-Platform Architecture & User Guide

**Release Target:** `v2.0.0-rc.1` · **Framework:** Tauri 2.x (Rust) + React 18 / TypeScript + Node.js 22 (`node-bot/`)  
**License (Code):** Apache-2.0 (`© 2026 Mashiron Labs`) · **Electron:** **None (strictly prohibited and removed from active code)**

---

## 1. Architecture Overview

```mermaid
flowchart LR
    UI["React 18 + TS Shared UI (main, companion, captions, quick-entry, artifact-viewer)"]
    Rust["Tauri 2.x Rust Core (Lifecycle, Tray, Shortcuts, Hardware, Live2D Importer, Migrator)"]
    Folio["Folio Opaque Sandbox (iframe sandbox='allow-scripts', CSP connect-src 'none')"]
    NodeBot["node-bot/ (Loopback 127.0.0.1:5005, x-admin-token)"]
    Llama["llama.cpp (CUDA / Metal / ROCm / Vulkan / CPU)"]
    Voice["whisper.cpp + Fish Audio s3-pro-free (hosted) / local TTS"]
    Arcana["Arcana Browser Automation (Edge / Chrome / Chromium)"]

    UI -->|"Validated IPC"| Rust
    UI -->|"Isolated srcDoc"| Folio
    UI -->|"Loopback HTTP/WS"| NodeBot
    Rust -->|"JobObject / pgid"| NodeBot
    NodeBot --> Llama
    NodeBot --> Voice
    NodeBot --> Arcana
```

---

## 2. Supported Platforms & Hardware Backends

- **Operating Systems:**
  - **Windows 10/11 (`x86_64`, `aarch64`):** WebView2 runtime; CUDA, Vulkan, ROCm, CPU.
  - **macOS 12+ (`aarch64` Apple Silicon priority, `x86_64` Intel):** WKWebView; Apple Metal unified memory (`75%` RAM budget on Apple Silicon), CPU fallback.
  - **Linux (X11 & Wayland, `x86_64`):** WebKitGTK 4.1; CUDA, ROCm, Vulkan, CPU.
- **Data Storage Conventions (`src-tauri/src/platform/paths.rs`):**
  - **Windows:** `%LOCALAPPDATA%\Mana` (fully compatible with `v1.0.0`)
  - **macOS:** `~/Library/Application Support/Mana` (data/config), `~/Library/Caches/Mana`, `~/Library/Logs/Mana`
  - **Linux:** `$XDG_DATA_HOME/mana`, `$XDG_CONFIG_HOME/mana`, `$XDG_CACHE_HOME/mana`
  - **Dev Repo Checkout:** Detected via `.git` (unless `.installed` marker or `MANA_USER_DATA_DIR` is set).

---

## 3. Development Setup & Build Instructions

### Prerequisites
- **All OSes:** Rust (`stable`), Node.js 22 (`npm`)
- **Windows:** Visual Studio Build Tools (MSVC C++ x64/ARM64), WebView2 (pre-installed on Win 11)
- **macOS:** Xcode Command Line Tools (`xcode-select --install`)
- **Linux (Debian/Ubuntu):** `sudo apt-get install libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf libasound2-dev libsecret-1-dev`

### Run Tests & Build
```bash
# 1. Node backend tests
cd node-bot && npm ci
node --test test/cross-platform-adapters.test.js test/prompt-cache-order.test.js test/wave3a-inference.test.js

# 2. Frontend build & Vitest suite
cd ../mana-desktop && npm ci
npm run build && npm test

# 3. Rust Tauri tests & dev/release build
cd src-tauri && cargo test
cd .. && npx tauri dev
```

### Packaging
- **Windows:** `powershell -File scripts/build-v2-release.ps1` (NSIS/MSI + portable ZIP + `SHA256SUMS.txt`)
- **macOS / Linux:** `bash scripts/build-v2-release.sh` (`.dmg` / AppImage / `.deb` / `.rpm` + backend tarball + `SHA256SUMS.txt`)
- Signing requires CI secrets (`TAURI_SIGNING_PRIVATE_KEY`, Windows Authenticode, Apple Developer ID + notarisation credentials).

---

## 4. Data Migration, Backup & Restore (`v1.0.0` -> `v2.0.0`)

1. On first launch (or via **Settings > Advanced > Migrate v1.0.0 Data**), Mana inspects `%LOCALAPPDATA%\Mana\native-launcher-settings.json`, `mana.env`, `node-bot-data/`, `avatars/`, and `models/`.
2. A timestamped pre-migration backup is created in `<userData>/backups/v1-pre-v2-<timestamp>/`, and progress is journaled in `migration-state.json`.
3. Windows DPAPI `AdminTokenProtected` is decrypted into the OS secure keyring via `CryptUnprotectData` when running on the same Windows account.
4. **Original `v1.0.0` files are never deleted**; existing `.gguf` models and imported avatars are reused in place.
5. Use **Settings > Advanced > Export Backup... / Restore Backup...** to move settings, memories, and avatars across Windows, macOS, and Linux.

---

## 5. Security, Licensing & Platform Limitations

- **Zero Telemetry & Local-First:** Loopback-only `127.0.0.1:5005` binding with per-run 256-bit `MANA_LAUNCHER_KEY`.
- **Folio Sandbox:** Untrusted HTML runs in `<iframe sandbox="allow-scripts">` (no `allow-same-origin`, `connect-src 'none'`); `artifact-viewer` window has zero filesystem/shell/credential Tauri capabilities.
- **License Exclusions:** `tools/searxng` (AGPL-3.0), proprietary Live2D Cubism Core (`Live2DCubismCore.*`, `live2dcubismcore.min.js`), and third-party avatar/LLM weights are **never** bundled in installers.
- **Wayland Note:** Wayland prohibits clients from setting global screen coordinates and some compositors restrict click-through; `mana-desktop` detects `XDG_SESSION_TYPE=wayland` and degrades gracefully.

---

## 6. Interactive Runtime Startup & RAM Measurement Procedure

To measure cold/warm startup time and idle RAM on any target OS:
1. Build release (`cd mana-desktop && npx tauri build --no-bundle`).
2. Launch `mana-desktop` with a stopwatch/timestamp log and record time until `GET http://127.0.0.1:5005/health` returns `200`.
3. Measure private working set / RSS of `mana-desktop` + WebView2/WebKit renderer + `node` (`node-bot`) at idle before loading an LLM.
