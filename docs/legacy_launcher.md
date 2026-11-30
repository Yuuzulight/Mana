# Legacy launcher (Electron)

`windows-launcher` was the Electron desktop launcher. It was removed from main in #479, once the native launcher ([`windows-native-launcher`](native_launcher_plan.md)) had everything it did (#694). Its last version is kept on the `archive/electron-launcher` branch.

## Running the archived version

```powershell
git switch archive/electron-launcher
cd windows-launcher
npm install
npm start
```

## What didn't carry over

- **VRM (3D) avatars.** The native launcher is Live2D only, by design; see [issue #563](https://github.com/Yuuzulight/Mana/issues/563) and [vrm_avatar_setup.md](vrm_avatar_setup.md).

Editor review (`/editors/workspace`) moved to the native launcher in #579 and #580; see [editor_integration.md](editor_integration.md).
