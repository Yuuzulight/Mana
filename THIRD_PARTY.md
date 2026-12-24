Third-party components and models used by Mana

This file lists notable third-party components, binaries, and model artifacts
that the project references. Many of these are governed by their own
licenses and must be obtained separately and used according to their terms.

Common items referenced by Mana:

- whisper.cpp / whisper.cpp binaries
  - Not distributed in this repo. Obtain from the upstream project and follow
    its license and usage terms.

- llama.cpp / GGUF models
  - Model weights (GGUF) are not included and are subject to the model
    provider's license. You must obtain model files separately and comply with
    their terms.

- FAISS
  - Native binding may be required for performance. Follow FAISS's license and
    installation instructions if you choose to enable it.

- TTS providers (Kokoro, Fish Speech, GPT-SoVITS)
  - Some integrations rely on external services or binaries. See their docs for
    licensing and usage restrictions.

- Other NPM dependencies
  - See each package's package.json for license details.

Note: The presence of a dependency in this list does not imply distribution
or bundling in this repo. This project intentionally keeps large binaries and
model weights out of source control; please follow the docs to download and
install required artifacts.

- WeSpeaker VoxCeleb ResNet34-LM speaker embedding (`voxceleb_resnet34_LM.onnx`)
  - From the WeSpeaker project (https://github.com/wenet-e2e/wespeaker),
    trained on VoxCeleb2. The model is CC BY 4.0 (it follows the VoxCeleb
    dataset's license) and WeSpeaker's code is Apache-2.0. The native launcher
    fetches it at build time into `windows-native-launcher/assets/speaker/`
    (gitignored) for the optional voiceprint gate (#678).

- Smart Turn v3.2 end-of-turn model (`smart-turn-v3.2-cpu.onnx`)
  - From pipecat-ai (https://github.com/pipecat-ai/smart-turn,
    https://huggingface.co/pipecat-ai/smart-turn-v3), BSD-2-Clause. The native
    launcher loads it from `windows-native-launcher/assets/turn/` (gitignored, fetched at build time)
    to tell a thinking pause from the end of a turn (#909).

- pixi.js (npm)
  - MIT license. Bundled via npm in `desktop-client`
    for the built-in Live2D avatar renderer.

- pixi-live2d-display (npm)
  - MIT license. Bundled via npm in `desktop-client`;
    renders Live2D Cubism models inside the avatar UI.

- Velopack (`Velopack` NuGet / `vpk` CLI)
  - MIT license. Used for packaging the standalone Windows native installer
    and delta auto-updater (`windows-native-launcher`, `scripts/build-release.ps1`).

- Folio (`Folio`, `Folio.Diagrams`, `Folio.Scripting`, `Folio.WinForms`, `Folio.ContentHost`)
  - Bundled standalone HTML/diagram artifact renderer pinned by commit in
    `windows-native-launcher/ManaNativeLauncher.csproj`.

- Live2D Cubism Core (native `Live2DCubismCore.dll` and Web `live2dcubismcore.min.js`)
  - Proprietary — Live2D Proprietary Software License Agreement. **Never**
    bundled or redistributed in this repository or in public installers.
    In packaged releases, the First-Run Setup Wizard guides users to download
    the official Cubism SDK under Live2D's terms and import it into
    `%LOCALAPPDATA%\Mana\native\cubism-core\`. Use is subject to Live2D's
    terms: https://www.live2d.com/en/terms/

- DeepSeek-chan (大肥鱼) Live2D Model (optional user-imported asset)
  - Original art & layer separation: **神宫凉子**; Live2D modeling: **霓虹猫_NeonNeko**.
    Free model for personal streaming/content use; NOT bundled or
    redistributed by Mana's repo or installers in compliance with the
    creators' redistribution terms. Users may download it from the creators'
    official page and import the ZIP via Mana's First-Run Setup Wizard.

- Live2D avatar model files (`windows-native-launcher/assets/avatar/model/`,
  `desktop-client/avatar/model/`)
  - Personal/proprietary artwork, git-ignored. See LICENSE-ARTWORK. The
    model currently loaded in `desktop-client` is a temporary testing
    placeholder, not the final avatar — see
    `desktop-client/AVATAR_NOTICE.md` for the character's real-world IP
    attribution (miHoYo/HoYoverse).

- SearXNG (tools/searxng, git-ignored, fetched by tools/setup-searxng.ps1)
  - AGPL-3.0 license. Runs as a separate local process; Mana's backend talks
    to it only over localhost HTTP, so this does not affect the license of
    Mana's own code. See https://github.com/searxng/searxng for terms.

- GPT-SoVITS (tools/gpt-sovits, git-ignored, downloaded per docs/gpt_sovits_setup.md)
  - MIT license. Trial voice-cloning provider running as a separate local
    process (Windows self-contained package incl. its own Python runtime);
    Mana's backend talks to it only over localhost HTTP. See
    https://github.com/RVC-Boss/GPT-SoVITS for terms.

- Qwen3-TTS (tools/qwen3-tts, git-ignored, set up per docs/qwen3_tts.md)
  - Apache-2.0 (Qwen3-TTS code and weights, qwen-tts-hf) and MIT
    (faster-qwen3-tts). Voice provider running as a separate local process;
    Mana's backend talks to it only over localhost HTTP. See
    https://github.com/QwenLM/Qwen3-TTS for terms.

What the built `Mana 1.0` installer adds back in (issue #363)
-------------------------------------------------------------

The notes above describe this *repository*, which deliberately excludes
large binaries, proprietary SDKs, and model weights.

- `windows-native-launcher` Velopack installer & portable ZIP exclude AGPL-3.0
  `tools/searxng` and exclude third-party Live2D models/Cubism Core so the
  published Windows bundle remains compliant under Apache-2.0.
- Bundled in the standalone `Mana 1.0` package: self-contained .NET 10 WinForms
  launcher, Folio native content host, `node-bot` and `plugins` (Apache-2.0),
  official portable `node.exe` (MIT), and lightweight TTS service wrappers.
- Desktop-client `extraResources` (`desktop-client/package.json`) also no
  longer bundles `tools/searxng`.

Model weights -- GGUF, whisper, and the TTS voices -- are never bundled by
either installer. Their licences (including the non-commercial terms on
S1-mini and S2-Pro) govern the user's own copies and do not constrain the
installer.

Full analysis: `docs/roadmap/issue-363-installer-licensing-audit.md`.

## Procedural video

Mana's code2video skill independently implements patterns inspired by
[NVlabs/nanolize](https://github.com/NVlabs/nanolize) (NVIDIA, Apache License 2.0).
No upstream code or assets are bundled.
