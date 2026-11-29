# Mana v2.0.0 — Platform & Hardware Compatibility Matrix

This matrix explicitly distinguishes verification levels so no unverified target is misrepresented.

**Verification Legend:**
- **Compiled:** Built cleanly on the target OS/architecture.
- **Unit Tested:** Automated unit/integration tests executed and passing on target.
- **Runtime Tested:** Launched and verified interactively on real hardware.
- **Implemented — Unverified:** Cross-platform code & CI workflows implemented and unit-tested via mocks; awaits physical hardware/OS runner verification.
- **Blocked (External):** Requires external signing certificates or hardware not present on this Windows build host.

---

## 1. Operating Systems & Architectures

| OS | Architecture | WebView | Build & Test Status | Known Limitations |
|---|---|---|---|---|
| **Windows 10/11** | `x86_64` | WebView2 (Chromium) | **Compiled + Unit Tested + Release Built** (`cargo test` 11/11, `cargo build --release`, Vitest 6/6, Node 112/112, Arcana 151/151) | Unsigned installer unless Authenticode cert secrets supplied |
| **Windows 11** | `aarch64` (ARM64) | WebView2 (Chromium) | **Configured in `build-v2-release.ps1`** (Unverified on physical ARM64 Windows) | Native CUDA unavailable on ARM64; uses CPU/Vulkan fallback |
| **macOS 12+** | `aarch64` (Apple Silicon) | WKWebView (WebKit) | **Implemented — Unverified on hardware** (CI matrix configured in `.github/workflows/v2-ci.yml`; Metal/Keychain/paths unit-tested via mocks) | Signing & notarisation require Apple Developer ID secrets |
| **macOS 12+** | `x86_64` (Intel) | WKWebView (WebKit) | **Implemented — Unverified on hardware** (CI matrix configured in `v2-ci.yml`) | Signing & notarisation require Apple Developer ID secrets |
| **Linux (X11)** | `x86_64` | WebKitGTK 4.1 | **Implemented — Unverified on hardware** (CI matrix configured in `v2-ci.yml`; XDG paths, `ps`, `secret-tool`, browser paths unit-tested) | Requires `libwebkit2gtk-4.1-0`, `libsecret-1`, `libasound2` |
| **Linux (Wayland)** | `x86_64` | WebKitGTK 4.1 | **Implemented — Unverified on hardware** | Wayland restricts global window coordinates and click-through; `platform/mod.rs` detects Wayland & degrades gracefully |

---

## 2. Inference Hardware Backends

| Accelerator | Supported OS | Detection Method | Status | Notes |
|---|---|---|---|---|
| **NVIDIA CUDA** | Windows, Linux | `nvidia-smi` (`name`, `memory.total`, `memory.free`, `driver`) | **Hardware Detected & Verified** (RTX 5080 16,303 MiB); live heavy GPU model shootout deferred due to Gaming Guard (`ffxiv_dx11.exe` active) — anchored to v1.0.0 RTX 5080 ledger | Full `-ngl 99`, `q4_0` KV, `--cache-reuse 256`, `ngram-simple` |
| **Apple Metal** | macOS (`aarch64` / `x86_64`) | `os` + `arch` + unified memory (`75%` RAM budget on Apple Silicon) | **Unit Tested (Rust + Node)**; physical macOS verification pending | Unified memory model sizing prevents OOM swaps |
| **AMD ROCm / HIP** | Linux, Windows | `rocm-smi` | **Unit Tested**; physical AMD GPU verification pending | Falls back to Vulkan/CPU if ROCm unavailable |
| **Vulkan** | Windows, Linux | `vulkaninfo` / WMI / Linux DRM sysfs (`0x1002`, `0x8086`, `0x10de`) | **Unit Tested**; physical AMD/Intel iGPU verification pending | Covers AMD, Intel Arc/iGPU, and fallback NVIDIA |
| **Universal CPU** | Windows, macOS, Linux | `sysinfo` / `os.totalmem()` | **Unit Tested (Rust + Node)** | `-ngl 0`, selects 1.7B/4B tier based on system RAM |

---

## 3. Reproducible Verification Checklist for macOS & Linux Runners

1. **macOS Apple Silicon (`aarch64-apple-darwin`):**
   - Run `cd mana-desktop && npm ci && npm run build && npm test`
   - Run `cd mana-desktop/src-tauri && cargo test && npx tauri build`
   - Verify `hardware/mod.rs` reports `backend: "metal"`, `unifiedMemory: true`.
   - Verify `companion` window transparency & click-through with `macos-private-api`.
2. **Linux X11 & Wayland (`ubuntu-22.04`+):**
   - Install `libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf libasound2-dev libsecret-1-dev`.
   - Run `cd mana-desktop && npm ci && npm run build && npm test && cd src-tauri && cargo test`.
   - On X11: verify `companion` transparency & click-through; on Wayland: verify `get_platform_info` reports `displayServer: "wayland"` and graceful non-fatal handling.
