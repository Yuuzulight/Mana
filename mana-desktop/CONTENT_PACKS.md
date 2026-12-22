# Companion content packs

Open Settings > General > Companion content packs. Create a folder such as
`winter` under the displayed content-packs directory. Save this UTF-8
`manifest.json` there, then enable the folder and select Apply.

```json
{
  "version": 1,
  "name": "Winter greeting",
  "actions": ["nod", "hop"]
}
```

Click the companion?s head or face to trigger the sequence on release.
Dragging the window or cancelling the gesture skips playback. Each step starts one
second after the previous one. Another click replaces the sequence. Disable
the active folder to return to the saved companion configuration.

Version 1 requires a name (1-80 UTF-8 bytes) and at least one of these fields.

| Field | Meaning |
| --- | --- |
| avatar | Slug of an already installed avatar, e.g. `"winter-outfit"`. Install outfit variants through the existing importer. |
| actions | Up to eight Mana2D actions drawn from `nod`, `shake`, `tilt`, `hop`. Live2D and PNG backends ignore these actions. |
| voice | Exactly `"reaction.wav"`. Include that file alongside the manifest for a click-triggered recording. Use 16 kHz mono 16-bit PCM WAV, standard 44-byte header without extra chunks, maximum 256 KiB including header. |

Use ASCII letters, digits, hyphens and underscores for folder IDs and avatar
slugs (1-64 characters). Keep at most 16 folders. Each folder accepts only
the manifest (8 KiB maximum) and the declared recording. Extra files, nested
folders, links, archives, scripts and unknown fields fail validation.

Settings and the companion poll while mounted, normally every 1.5 seconds.
Two matching scans 300 ms apart confirm a change. Removal or a validation
error clears the active choice. Reapply after fixing it. Enabled preferences
are stored by folder ID in the desktop webview. The saved base avatar,
character configuration and TTS voice are unaffected.
