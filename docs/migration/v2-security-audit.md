# Mana v2.0.0 — Security & Dependency Audit

**Date:** 2026-11-29  
**Branch:** `feat/v2-tauri-migration`

---

## 1. Electron Prohibition Verification

- `mana-desktop/package.json` & `mana-desktop/package-lock.json`: **0 Electron packages**, **0 `electron-builder`**, **0 `electron-updater`**.
- `mana-desktop/src-tauri/Cargo.toml`: Uses Tauri 2 (`tauri = "2"`), OS native WebViews (WebView2 / WKWebView / WebKitGTK).
- Active v2.0.0 release scripts (`scripts/build-v2-release.ps1`, `scripts/build-v2-release.sh`, `.github/workflows/v2-ci.yml`, `.github/workflows/v2-release.yml`) have **zero Electron dependencies**.

---

## 2. Dependency Vulnerability Audit

| Package Root | Command | Production Vulnerabilities | Notes |
|---|---|---|---|
| `mana-desktop` | `npm audit --omit=dev --json` | **0** (`info:0, low:0, moderate:0, high:0, critical:0`) | Added `overrides` for `gh-pages: ^6.3.0` and `katex: ^0.18.2` |
| `node-bot` | `npm audit --omit=dev --json` | **0** (`info:0, low:0, moderate:0, high:0, critical:0`) | Clean lockfile preserved from v1.0.0 |

---

## 3. Tauri 2.x Capability & Sandbox Boundaries

1. **Least-Privilege Window Capabilities (`mana-desktop/src-tauri/capabilities/`):**
   - `main-window.json`: Scoped strictly to `main` and `quick-entry` windows. No unrestricted shell plugin (`tauri-plugin-shell` is NOT enabled).
   - `companion-window.json`: Scoped strictly to `companion` and `captions` (window geometry/transparency/events only).
   - `artifact-viewer.json`: **Zero privileged shell, filesystem, dialog, opener, or updater permissions** (`core:window:allow-show/hide/set-title`, `core:event:allow-listen` only).
2. **Folio Untrusted Artifact Isolation (`ArtifactSandbox.tsx`):**
   - Untrusted HTML artifacts execute exclusively inside `<iframe sandbox="allow-scripts" referrerPolicy="no-referrer">` (**NO `allow-same-origin`**).
   - `buildCspWrappedHtml` injects `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none';">`, blocking outbound network exfiltration and access to `__TAURI_INTERNALS__` or `127.0.0.1:5005`.
   - Mermaid diagrams use `securityLevel: "strict"` + `DOMPurify` SVG sanitization.
3. **Scoped Custom Protocol (`mana-avatar://`):**
   - `resolve_scoped_avatar_asset` in `src-tauri/src/live2d/importer.rs` rejects `..` / `:` / leading slashes and verifies `canonicalize()` paths stay strictly within `<userData>/avatars/` or `<userData>/native/cubism-core/` (tested via `scoped_asset_resolver_blocks_traversal`).
4. **Live2D ZIP Import Security (`Live2DZipImporter` in Rust):**
   - Enforces 512 MB uncompressed ZIP cap, 32 MB Cubism Core cap, rejects path traversal (`rejects_zip_traversal_paths`), and validates PE (`MZ`), Mach-O, and ELF headers for native libraries.
5. **Backend & Credential Security:**
   - `ServiceManager` generates a fresh 256-bit (64 hex char) `MANA_LAUNCHER_KEY` per run passed via environment (`x-admin-token` header).
   - `node-bot` binds loopback (`127.0.0.1:5005`) by default.
   - OS secrets use `keyring` (Windows Credential Manager, macOS Keychain, Linux Secret Service).
   - `tools/searxng` (AGPL-3.0), proprietary Live2D Cubism Core, and third-party avatar/LLM weights remain strictly excluded from all installers and git.
