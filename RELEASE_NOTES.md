# Mana v1.0.0

First public release of **Mana** — a local-first Windows AI companion built around the C#/.NET 10 WinForms native launcher (`windows-native-launcher`) and local Node.js backend (`node-bot`).

## Install (Windows 10/11 x64)

1. Download **`Mana-win-Setup.exe`** (Velopack installer with delta auto-updates) or **`Mana-1.0.0-win-x64-portable.zip`** from this release.
2. *(Recommended)* Verify the SHA-256 hash against `SHA256SUMS.txt`:
   ```powershell
   Get-FileHash .\Mana-win-Setup.exe -Algorithm SHA256
   ```
3. **Unsigned installer notice:** This release is **not code-signed**, so Windows SmartScreen will show *"Windows protected your PC — Unknown Publisher"*. Click **More info → Run anyway** to install and launch.
4. Launch **Mana** — user data, settings (`mana.env`), chat history, memory, models, and avatars are stored under `%LOCALAPPDATA%\Mana\` so updates preserve your data.

## First-Run Setup Wizard & DeepSeek-chan Live2D Avatar

On first launch (or anytime via **Tray → Maintenance → Setup wizard...**):

1. **Local AI & Voice:** Scan your PC for `.gguf` models or choose your local GGUF file (and place/verify Whisper binaries + local TTS: `Qwen3-TTS 0.6B` on CUDA GPUs or `Kokoro` fallback).
2. **Live2D Cubism Core (optional):** Live2D Cubism Core is proprietary and not bundled. Click **Open Live2D SDK Page** to download the official SDK under Live2D's terms, then drag-and-drop the SDK `.zip` or `Live2DCubismCore.dll` onto the wizard.
3. **DeepSeek-chan Live2D Avatar (optional guided import):** Mana ships with a clean built-in PNG fallback and never redistributes third-party Live2D model files directly. Click **Open Creator Page (神宫凉子)** to fetch the free **DeepSeek-chan (大肥鱼)** model from its official release page, then import or drag-and-drop the `.zip` into the wizard. Mana automatically wires its animations and UTF-8 expression presets (`IDLE`, `爱心眼`, `流泪`, `黑脸`, `屑屑眼`, `EyeSmile`).
   - *Model credits:* Art & rigging layers by **神宫凉子**; Live2D modeling by **霓虹猫_NeonNeko**.

## Highlights in v1.0.0

- **Standalone Native Installer & Delta Auto-Updater (`#692`):** Self-contained .NET 10 `win-x64` launcher + Folio artifact host + bundled portable Node 22 + `node-bot` packaged with Velopack, cleanly separated from `%LOCALAPPDATA%\Mana` user state.
- **First-Run Setup Wizard & Guided DeepSeek-chan ZIP Import:** Zero-terminal onboarding with zip-slip validation and automatic expression preset wiring.
- **Per-Monitor V2 High-DPI Scaling & UI Polish:** Sharp rendering across 100%–175%+ Windows displays, 9-group searchable Settings window (`#1426`), Soft Glass / Mana Night themes (`#1516`), conversation branching & editing (`#1322`), document attachments (`#1325`), and full data export/delete (`#1336`).
- **Frontier AI, Memory & Voice Stack:** Prompt caching + `q4_0` KV cache compression, `ngram-simple` speculative decoding, deferred tool discovery, Self-RAG retrieval gate, hybrid lexical/vector/Hebbian memory recall, live `Qwen3-TTS 0.6B` EOS-collapse protection (`0.00%` EN WER / `0.00%` JA CER in bench), and Live2D reactive Sakuga physics.
- **Licensing & Security Hygiene (`#363`):** Excluded AGPL-3.0 `tools/searxng` from packaged releases under Apache-2.0, retired legacy CosyVoice pins, updated npm/Python lockfiles (`0` npm runtime vulnerabilities).

## Known Notes

- **Unsigned binaries:** Expect Windows SmartScreen prompts on install and updates until a code-signing certificate is added.
- **Model weights & optional Python extras:** GGUF LLM weights, Whisper binaries/models, and optional Python CUDA TTS virtual environments are downloaded separately by the user to keep the installer lightweight (~500 MB) and license-clean.
