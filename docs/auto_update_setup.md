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

The app checks a signed feed and installs from it (#1610).

**In the app**
- **Settings > General > Check for Updates.** When a check finds an update,
  the button becomes **Install … and restart**: it downloads (with progress),
  installs and relaunches.
- **The tray's Check for Updates** opens Settings and runs the same check.
- **At startup**, with `autoCheckUpdates` on (the default), it checks and opens
  Settings only if there's something to install.
- **`MANA_AUTO_UPDATE_ENABLED=0`** turns checks off.

**The feed**
- The updater reads
  `https://github.com/Yuuzulight/Mana/releases/download/v2-updates/latest.json`.
  It doesn't use the repo's Latest release, which is v1's Velopack release.
- `v2-release.yml` (run by hand with a tag) packages every platform, then:
  - fails if the tag doesn't match `mana-desktop/package.json`'s version (the
    app's only version source);
  - builds `latest.json` from the `.sig` files with
    `scripts/make-updater-manifest.mjs`;
  - publishes the release as a pre-release, so v1's Latest stays put;
  - uploads `latest.json` to the `v2-updates` release, creating it the first
    time. Don't delete that release.
- To ship an update, bump `mana-desktop/package.json`'s version and run the
  workflow with the matching tag (e.g. `v2.0.0-rc.2`). The app offers it only
  when that version is newer than the installed one.

**Signing.** Every update bundle must be signed; the app refuses anything
that doesn't match the public key in `tauri.conf.json` (`plugins.updater.pubkey`).
- The private key and its password are the `TAURI_SIGNING_PRIVATE_KEY` and
  `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` secrets. Keep a backup of both.
- If the key or password is lost, installed apps can't update again. You'd
  have to ship a new key in a release people install by hand.
- This isn't code signing, so it doesn't remove SmartScreen warnings; see
  [code_signing_setup.md](code_signing_setup.md).

## Electron client (removed)

The old `desktop-client` updater (electron-updater, issue #120) went away with
the Electron client in #479. See [legacy_launcher.md](legacy_launcher.md).
