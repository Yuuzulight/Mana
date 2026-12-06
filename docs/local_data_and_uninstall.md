# Local Data Storage And Uninstalling

Where Mana's local data lives, and what to do with it before uninstalling.

## Where data lives

**Installed Windows launcher** (Velopack, see
[BUILD_DESKTOP.md](../BUILD_DESKTOP.md)): user state goes under
`%LOCALAPPDATA%\Mana\` (#692):

```text
%LOCALAPPDATA%\Mana\node-bot-data\   chat/session memory, sign-in, presets, trackers, paired devices, approvals
%LOCALAPPDATA%\Mana\mana.env         settings
%LOCALAPPDATA%\Mana\logs\            launcher and backend logs
%LOCALAPPDATA%\Mana\models\          downloaded models
%LOCALAPPDATA%\Mana\venvs\           Python environments for the voice services
```

- `MANA_USER_DATA_DIR` moves all of this somewhere else.
- See `windows-native-launcher/ManaPaths.cs`.

**Repo checkout:** running from source (a folder with `.git`) keeps using
`node-bot/data/` and `node-bot/.env` in the repo.
`MANA_FORCE_REPO_LAYOUT=1` forces that layout.

**Tauri app (`mana-desktop/`):** its migrator can import and export
`node-bot-data`, settings and avatars from an older install
(`mana-desktop/src-tauri/src/migration/`).

## Uninstalling

Velopack installs the app into the same `%LOCALAPPDATA%\Mana\` folder
(pack ID `Mana`). Before uninstalling, copy `node-bot-data\` and `mana.env`
somewhere safe if you want to keep them. Don't rely on the uninstaller to
leave them in place.

## Electron client (removed)

The old `desktop-client` kept data in `%APPDATA%\Mana\node-bot-data\` and
had a "keep my data" uninstall checkbox (#121). It was removed in #479. If
you used it, your data may still be in that folder.
