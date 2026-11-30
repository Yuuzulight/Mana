# Mana v2.0.0 — Cross-Platform Tauri 2.x Target Architecture

**Status:** Approved for Implementation (Phase 1)  
**Target Framework:** Tauri 2.x (Rust) + React 18 / TypeScript / Vite / Tailwind CSS  
**Backend:** Preserved `node-bot/` (Node.js 22) + `plugins/`  
**Prohibition:** **Zero Electron** anywhere in the active codebase, dependencies, fallbacks, or build pipelines.

---

## 1. High-Level System Architecture

```mermaid
flowchart TD
    subgraph TauriShell["Tauri 2.x Desktop Shell (mana-desktop/src-tauri)"]
        RustCore["Rust Core: Lifecycle, Tray, Shortcuts, SingleInstance"]
        Platform["Platform Abstraction Layer (Win / macOS / Linux)"]
        Hardware["Hardware Detector (CUDA / Metal / ROCm / Vulkan / CPU)"]
        ServiceMgr["ServiceManager (Process Tree Supervision + Health)"]
        Live2DImp["Live2DZipImporter + Scoped mana-avatar:// Protocol"]
        Migrator["v1.0.0 -> v2.0.0 Safe Data Migrator & Backup"]
        Caps["Least-Privilege Capabilities (main / companion / artifact)"]
    end

    subgraph Windows["Unified Multi-Window Frontend (React 18 + TS)"]
        MainWin["main Window (3-Pane Chat, Settings, Doctor, Arcana, Memory)"]
        CompanionWin["companion Window (Transparent Always-on-Top Live2D + PNG Fallback)"]
        CaptionWin["captions Window (Spoken Captions + Clickable Chat Bubbles)"]
        QuickWin["quick-entry Window (Global Hotkey Prompt)"]
        ArtifactWin["artifact-viewer Window (Zero Privileged IPC)"]
    end

    subgraph Sandboxes["Security Isolation Boundaries"]
        FolioIframe["Folio Opaque Sandbox (iframe sandbox='allow-scripts', CSP connect-src 'none')"]
        ArcanaBrowser["Arcana Controlled Browser (Isolated Profile + Ad-Host Block)"]
    end

    subgraph Backend["Preserved Local AI Backend (127.0.0.1:5005)"]
        NodeBot["node-bot/server.js (Auth: per-run MANA_LAUNCHER_KEY)"]
        Memory["SQLite FTS5 + sqlite-vec + Hebbian Graph + Dream Mode"]
        Inference["llama.cpp Server (CUDA / Metal / ROCm / Vulkan / CPU)"]
        Voice["whisper.cpp + Qwen3-TTS 0.6B / Kokoro"]
        Plugins["plugins/ (21 Modular Integrations + Arcana)"]
    end

    MainWin -->|"Validated IPC"| RustCore
    CompanionWin -->|"Companion-scoped IPC"| Live2DImp
    ArtifactWin -.->|"No __TAURI__ IPC"| FolioIframe
    MainWin -->|"Loopback HTTP/WS + x-admin-token"| NodeBot
    ServiceMgr -->|"Job Object / pgid + env"| NodeBot
    NodeBot --> Memory
    NodeBot --> Inference
    NodeBot --> Voice
    NodeBot --> Plugins
    Plugins --> ArcanaBrowser
```

---

## 2. Architectural Decision Records (ADRs)

### ADR-001: Tauri 2.x Desktop Shell (`mana-desktop/`)
- **Decision:** Use Tauri 2.x (`tauri` v2 + `tauri-plugin-*`) instead of Electron or WinForms.
- **Rationale:** Native OS WebViews (WebView2 on Windows, WKWebView on macOS, WebKitGTK on Linux) eliminate Chromium bundling overhead (~150+ MB), share one codebase across all three OSes, and support multi-window lifecycle, tray icons, global shortcuts, autostart, and Ed25519 signed updates natively in Rust.

### ADR-002: Frontend Stack — React 18 + TypeScript + Vite + Tailwind CSS
- **Decision:** Build the shared UI in React 18 + TypeScript + Vite + Tailwind CSS with semantic CSS tokens ported verbatim from `windows-native-launcher/DarkTheme.cs`.
- **Rationale:** Best compatibility across WebView2, WKWebView, and WebKitGTK; first-class ecosystem support for `pixi.js` / `pixi-live2d-display`, `mermaid`, `dompurify`, `marked`, `lucide-react`, accessible ARIA patterns, and fast Vitest + React Testing Library coverage.

### ADR-003: Preserve `node-bot/` & `plugins/` with Targeted Platform Adapters
- **Decision:** Keep `node-bot/` (Node.js 22 Express + WS + SQLite FTS5/vec) as a managed child process supervised by Rust `ServiceManager` with a fresh 32-byte hex `MANA_LAUNCHER_KEY` per run.
- **Rationale:** Rewriting 268 test files' worth of AI routing, Hebbian graph, Dream Mode, MCP, and all 52 adopted Frontier upgrades into Rust would introduce high regression risk without user benefit. Only OS-coupled modules (DPAPI/keyring, GPU/VRAM detection, process tree kill, gaming process detection, binary discovery, browser path resolution) receive clean cross-platform adapters in Phase 5.

### ADR-004: Unified Live2D Companion Window & Scoped `mana-avatar://` Protocol
- **Decision:** Host the companion in a dedicated frameless, transparent, always-on-top Tauri window (`companion`) using WebGL2 (`pixi.js` + `pixi-live2d-display`, MIT) plus user-imported Cubism Core (`live2dcubismcore.min.js`), served exclusively via a canonicalized, root-confined `mana-avatar://` custom protocol. Provide an animated PNG/WebP fallback when Cubism Core or a Live2D model is absent.
- **WebView & Compositor Notes:**
  - **Windows (WebView2):** Full per-pixel alpha transparency, `set_ignore_cursor_events(true)` click-through, and global screen positioning.
  - **macOS (WKWebView + `macos-private-api`):** Transparent window (`NSWindow` `isOpaque = false`, `backgroundColor = clear`), always-on-top, click-through (`ignoresMouseEvents`).
  - **Linux (X11 vs Wayland):** X11 compositors (Mutter/KWin/Picom) support transparency, always-on-top, and `XShape` click-through. Wayland intentionally restricts clients from reading or setting global screen coordinates (`outer_position` / `set_position`) and some compositors restrict click-through; Mana detects `XDG_SESSION_TYPE=wayland` and degrades gracefully (allowing compositor-managed drag/float and warning in Diagnostics without crashing).

### ADR-005: Folio Security & Isolated Artifact Rendering
- **Decision:** Render untrusted HTML/Markdown/Mermaid/Code artifacts inside `<iframe sandbox="allow-scripts">` (NO `allow-same-origin`) with injected `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:;">`, and give the standalone `artifact-viewer` window an empty-privilege Tauri capability (`artifact-viewer.json`).
- **Rationale:** Untrusted LLM-generated or web-derived artifacts must never reach `__TAURI__` IPC, local credentials, or `127.0.0.1:5005`. Static HTML is sanitized with `DOMPurify`, Mermaid uses `securityLevel: 'strict'`, and unsupported features open via a CSP-wrapped temp file in the user's browser (matching `HtmlArtifact.OpenInBrowser`).

### ADR-006: Arcana Browser Automation Preservation
- **Decision:** Preserve `plugins/browser-automation/` (`tools/arcana.lock.json`, ad-host blocking, persistent profile, Take-Over interactive frames, site test reports) and extend `resolveExecutablePath` to discover Edge/Chrome/Chromium/Brave across Windows, macOS, and Linux.

### ADR-007: Tauri 2 Bundler & Ed25519 Updater
- **Decision:** Use Tauri 2's native bundler (NSIS/MSI on Windows, `.app`/`.dmg` on macOS, AppImage/`.deb`/`.rpm` on Linux) + `tauri-plugin-updater` for v2.0.0 releases, paired with safe v1.0.0 `%LOCALAPPDATA%\Mana` migration on Windows. Exclude AGPL-3.0 `tools/searxng`, proprietary Live2D SDKs, and third-party model weights from all bundles.

---

## 3. WebView Cross-Platform Compatibility Matrix

| Concern | Windows (WebView2) | macOS (WKWebView) | Linux (WebKitGTK) | Mana Mitigation |
|---|---|---|---|---|
| Transparent companion window | Full alpha | Requires `macos-private-api` + clear bg | X11 compositor OK; Wayland compositor-dependent | Detect Wayland; clean opaque/rounded fallback toggle if compositor lacks alpha |
| Click-through (`ignoreCursorEvents`) | Native WS_EX_TRANSPARENT | Native `ignoresMouseEvents` | Supported on X11; limited on Wayland | Catch unsupported error gracefully; expose toggle status in Companion menu |
| WebGL2 (`pixi-live2d-display`) | ANGLE/D3D11 | Metal-backed ANGLE | Mesa/EGL (hardware or llvmpipe) | Detect WebGL context loss; auto-fallback to animated PNG/WebP companion |
| Web Audio mic capture + AEC | WASAPI via WebView2 | CoreAudio via WKWebView | PipeWire/PulseAudio via WebKitGTK | `cpal` device discovery in Rust + explicit mic permission/error handling |
| Frosted Glass Backdrop | Win11 Mica/Acrylic + CSS blur | NSVisualEffectView + CSS blur | CSS translucent fallback | Theme tokens apply clean solid/translucent fallbacks per OS |
