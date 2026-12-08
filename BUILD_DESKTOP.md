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
- **Signing key:** packaging makes signed update bundles, so it needs
  `TAURI_SIGNING_PRIVATE_KEY` (the key, or its file path) and
  `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` set. Without them the build fails. For
  a build that skips packaging, use `npx tauri build --no-bundle`, as CI does.
- **In CI:** `.github/workflows/v2-release.yml` packages every platform and
  publishes the release and the updater feed; see
  [docs/auto_update_setup.md](docs/auto_update_setup.md).

### Sylphira avatar playback in v2

Build the renderer in a local Sylphira checkout containing `sylphira-embed`.
Use the same OS and architecture as the Mana build.

```sh
cd /path/to/Sylphira
cargo build --locked --release -p sylphira-embed
```

For a local debug run, set `MANA_SYLPHIRA_EMBED` to the absolute path of
the executable under Sylphira's `target/release` directory, then run
`npm run tauri -- dev` from `mana-desktop`. Use `sylphira-embed.exe` on Windows.

For an installer or the Windows portable ZIP, set `MANA_SYLPHIRA_BINARY`
to that executable and `MANA_SYLPHIRA_SHA256` to its expected SHA-256 before
running either v2 release script. The scripts validate the hash and stage the
binary as `sylphira/sylphira-embed` in the Tauri resource directory or
`sylphira/sylphira-embed.exe` next to `Mana.exe` in the portable ZIP. The
release build uses its packaged renderer. The debug override is for local
development only.

In Mana's Setup Wizard, choose **Import Live2D ZIP or VRM**. To check VRM with
the two local worktrees, use Sylphira's generated
`crates/sylphira-vrm/tests/fixtures/triangle-v0.vrm` and `triangle-v1.vrm`.
Verify that each import selects the avatar, shows its transparent frame in both
the chat sidebar and desktop companion, and moves the mouth during a spoken
reply. Reopen Mana to verify that the selected avatar persists. Users of Live2D
also import the licensed **Cubism SDK for Native** ZIP or the native Core in Setup.
Live2D uses a static preview while the native Core or Sylphira renderer is missing.

Before shipping a v2 release with avatar playback, publish the target-specific
Sylphira binaries, pin the source commit and each binary SHA-256 in release CI,
and verify installation and voice pose on a clean machine. Keep Cubism Core and
third-party avatars out of the package.

The Electron desktop client this guide used to describe was removed in #479.
It's archived on the `archive/electron-launcher` branch; see
[docs/legacy_launcher.md](docs/legacy_launcher.md).
