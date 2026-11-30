# PNG avatar setup

Mana can show a simple PNG-style avatar overlay on the bottom-left of the primary monitor.

The overlay is:
- transparent
- always on top
- click-through
- positioned just above the Windows taskbar
- switched to `talking` while Mana's reply audio plays

## Use your own art

The launcher uses these two files (the repo ships Mana's own):

```text
windows-native-launcher/assets/avatar/idle.png
windows-native-launcher/assets/avatar/talking.png
```

Replace them with your own PNGs. They're used when no Live2D model is set up.

## Crop a Discord-reactive sheet

If you have one image with `Speaking` on the left and `Inactive` on the right, save it somewhere in the repo, then run:

```powershell
.\tools\crop_reactive_avatar.ps1 -Source ".\path\to\your-sheet.png"
```

This writes:

```text
windows-native-launcher/assets/avatar/talking.png
windows-native-launcher/assets/avatar/idle.png
```

## Position and size

The avatar defaults to:

```text
width: 260
height: 320
margin: 12
```

You can override those before starting Mana:

```powershell
$env:MANA_AVATAR_WIDTH = "320"
$env:MANA_AVATAR_HEIGHT = "420"
$env:MANA_AVATAR_MARGIN = "16"
```

Mana positions the avatar from the primary display work area, so it should sit above the taskbar rather than behind it.

## Current behavior

- Idle image shows when Mana is not speaking.
- Talking image shows while the TTS reply audio is playing.
- The overlay does not capture mouse input.
- The overlay closes when the main Mana window closes.
