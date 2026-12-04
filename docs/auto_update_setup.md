# Auto-Update

## v1: Windows native launcher (Velopack)

An installed launcher (packaged with Velopack, see
[BUILD_DESKTOP.md](../BUILD_DESKTOP.md)) checks this repo's GitHub Releases
when you click **Check for updates** in its tray menu (#692).

- **If there's a newer version,** it asks before downloading anything.
- **When you accept,** it stops Mana's child services cleanly, swaps in the
  new version and relaunches.
- **Settings:**
  - `MANA_AUTO_UPDATE_ENABLED=0` turns update checks off.
  - `MANA_UPDATE_PRERELEASE=1` includes pre-releases.
  - `MANA_UPDATE_REPO_URL` points it at another repo (default
    `https://github.com/Yuuzulight/Mana`).
- **From a repo checkout,** Velopack is inactive. The tray offers **Update
  now** instead (#995). It runs `windows-native-launcher/update-mana.ps1`,
  which pulls and rebuilds.

The installer is unsigned, so installs and updates still show a SmartScreen
"Unknown Publisher" warning. See [code_signing_setup.md](code_signing_setup.md).

## v2: Tauri app (`mana-desktop/`)

`mana-desktop/src-tauri/tauri.conf.json` points Tauri's updater at
`https://github.com/Yuuzulight/Mana/releases/latest/download/latest.json`.
`v2-release.yml` signs the update bundles with the
`TAURI_SIGNING_PRIVATE_KEY` secret.

The updater isn't usable yet: its `pubkey` is still empty, so the app has no
key to check those signatures against. Set it to the public half of that
signing key to turn updates on.

## Electron client (removed)

The old `desktop-client` updater (electron-updater, issue #120) went away with
the Electron client in #479. See [legacy_launcher.md](legacy_launcher.md).
