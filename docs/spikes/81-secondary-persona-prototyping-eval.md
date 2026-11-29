# #81 `Layer2D` / `Yumina` / `Kokoro-Engine` — Secondary Persona Prototyping Evaluation

- **Status:** DEFERRED (selective prototyping reference; Kokoro-Engine audio explicitly REJECTED)
- **Evaluated Date:** 2026-11-29
- **Target Component:** `windows-native-launcher/CharactersPanel.cs`

## Technical Assessment
1. **Secondary Persona UI / Card Prototyping (`Layer2D` / `Yumina` patterns):** Useful reference for rapid JSON persona card previews and multi-layer sprite staging in `CharactersPanel.cs`. Native WinForms + Direct3D `CubismRenderer.cs` remains the production renderer for zero frame drop under FFXIV State 3.
2. **Active Voice Stack Lock (`Kokoro-Engine` Exclusion):** Any Kokoro TTS component is **permanently excluded** under Mana's non-negotiable voice lock (`Qwen3-TTS` via `tools/qwen3tts_service.py` is the active baseline).
3. **Adoption Trigger:** Only prototype lightweight UI persona card presets in `CharactersPanel.cs` after State 3 GPU guard releases live UI profiling.
