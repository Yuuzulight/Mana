Building Mana's desktop releases

Mana has two desktop apps. Each has its own release script and GitHub Actions
workflow. Both releases are unsigned for now; see
[docs/code_signing_setup.md](docs/code_signing_setup.md).

v1: Windows native launcher (Velopack)

- **What it builds:** `windows-native-launcher/`, a .NET 10 WinForms app,
  packaged with Velopack into an installer and a portable zip.
- **Locally:** `powershell -File scripts/build-release.ps1`.
  - It reads the version from `ManaNativeLauncher.csproj`; `-Version` overrides it.
  - `-Runtime win-arm64` builds for ARM.
  - `-SkipVpk` stops before packaging.
- **In CI:** `.github/workflows/release.yml` builds and publishes the GitHub
  release from a tag.
- **Before publishing:** run [docs/release-acceptance.md](docs/release-acceptance.md).

v2: Tauri desktop app (`mana-desktop/`)

- **Develop:** see the README's "Quick Start (Build From Source)".
- **Package for Windows:**
  `powershell -File scripts/build-v2-release.ps1 -Target x86_64-pc-windows-msvc`
  (or `aarch64-pc-windows-msvc`). It builds the NSIS/MSI installer and a
  portable bundle.
- **Package for macOS or Linux:** `bash scripts/build-v2-release.sh <target>`.
- **In CI:** `.github/workflows/v2-release.yml` packages every platform.

The Electron desktop client this guide used to describe was removed in #479.
It's archived on the `archive/electron-launcher` branch; see
[docs/legacy_launcher.md](docs/legacy_launcher.md).
