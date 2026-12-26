<h1 align="center">
  <img src="docs/images/mana-wordmark.png" alt="Mana" width="520">
</h1>

<p align="center">Mana is a desktop AI companion from Mashiron Labs that can listen, reply aloud and remember conversations entirely on your PC once local models and voice services are installed. Web browsing, remote AI and hosted voices use the network when configured.</p>

<p align="center">
  <a href="https://github.com/Yuuzulight/Mana/releases/latest"><img src="https://img.shields.io/github/v/release/Yuuzulight/Mana?style=flat&colorA=080f12&colorB=1fa669" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Mashiron--NC--1.0-1fa669.svg?style=flat&colorA=080f12&colorB=1fa669" alt="License"></a>
  <a href="https://github.com/Yuuzulight/Mana/issues"><img src="https://img.shields.io/github/issues/Yuuzulight/Mana.svg?style=flat&colorA=080f12&colorB=1fa669" alt="Open issues"></a>
  <a href="https://github.com/sponsors/Yuuzulight"><img src="https://img.shields.io/github/sponsors/Yuuzulight?style=flat&colorA=080f12&colorB=1fa669" alt="Sponsors"></a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Tauri_2-Rust_%2B_React-24C8D8?logo=tauri&logoColor=white" alt="Tauri 2">
  <img src="https://img.shields.io/badge/Node.js-Backend-339933?logo=nodedotjs&logoColor=white" alt="Node.js">
  <img src="https://img.shields.io/badge/llama.cpp-CUDA_|_Metal_|_ROCm_|_Vulkan_|_CPU-e0b04c" alt="llama.cpp">
  <img src="https://img.shields.io/badge/whisper.cpp-Local_STT-6cd48a" alt="whisper.cpp">
  <img src="https://img.shields.io/badge/Live2D-Avatar-ff8fb5" alt="Live2D">
  <img src="https://img.shields.io/badge/Privacy-Local--first-1fa669" alt="Local-first">
</p>

<p align="center">
  [<a href="https://github.com/Yuuzulight/Mana/releases/latest">Download Mana</a>]
  [<a href="https://github.com/Yuuzulight/Mana/issues">Report a bug</a>]
  [<a href="https://github.com/Yuuzulight/Mana/discussions">Discussions</a>]
  [<a href="https://github.com/sponsors/Yuuzulight">Sponsor</a>]
  [<a href="docs/quick_start_windows.md">Quick start</a>]
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/mana-architecture-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/mana-architecture-light.svg">
    <img src="docs/assets/mana-architecture-light.svg" width="760" alt="Mana Desktop connects to local planning, memory and approvals. Routes shown include local Aether inference and an optional cloud redaction proxy.">
  </picture>
</p>

## Preview

https://github.com/user-attachments/assets/639fd9b4-3f1e-4a58-aa02-79b56572306c

<p align="center"><sub>Mana's debut: a 48-second self-introduction in her own voice (Fish Speech), rendered with the same Live2D runtime the launchers use. The avatar is Live2D's Hiyori sample model, standing in until Mana's own model is finished.</sub></p>

<p align="center">
  <img src="docs/images/windows-native-launcher-main.png" alt="Mana native launcher main screen" width="640">
</p>
<p align="center"><sub>The supported native Windows application, with the chat sidebar hidden.</sub></p>

## What Mana Does

### Talk and work locally

Speak naturally, interrupt a reply or ask about text on your screen. Mana connects Whisper transcription, a local language model and speech synthesis to a [Live2D avatar](docs/live2d_avatar_setup.md) that reacts and lip-syncs. [Gaming mode](docs/features.md) helps leave resources for your game.

Mana normally uses `llama.cpp`. For mixture-of-experts (MoE) models, [Aether](node-bot/ai/llama/aether-server.js) streams expert weights within configured RAM and VRAM budgets. On a PC such as the RTX 5080 setup in the sample configuration, budget for staging buffers and working memory too. The [Windows defaults](node-bot/ai/llama/server-config.js) reduce host RAM use through positional reads (`AETHER_MOE_PREAD=1`) and staging without a host expert cache (`AETHER_MOE_STAGING_ONLY=1`).

### Remember across conversations

Once you configure [Elysia primary storage](docs/elysia-memory.md) and migrate, Elysia becomes the canonical durable store for migrated sessions, facts and summaries. Mana can load `elysia-ffi` inside Node for local reads and writes, with a CLI fallback. Peer sync uses the CLI and can include private conversations.

### Browse and control apps

- **Browser sandbox.** The [browser plugin](plugins/browser-automation/README.md) pairs Folio’s content host with Arcana’s Page API. Arcana limits navigation to the HTTPS origins or path prefixes you allow in `MANA_ARCANA_ALLOWED_ORIGINS`. With an empty list, start with blank tabs and local fixtures.
- **Windows computer use.** Enable Desktop Control, approve the app and [configure the persistent Win32 and UI Automation bridge](node-bot/ai/computer-use/README.md) to inspect windows and act on controls. A complete, unambiguous lookup miss can fall back to pixels only with `MANA_WINDOWS_LOCAL_VLM=1` and an injected [VisionGrounder](node-bot/ai/computer-use/vision.js) adapter. To use a multimodal model on localhost, supply that adapter and run the model yourself.

### Work on her own code

The opt-in [local self-work agent](docs/local-self-work-agent.md) can autonomously plan a change, edit a tracked JavaScript file and request a test in a separate Windows Git worktree. Each sandboxed test run needs fresh human approval. Staging requires a passing scoped test, diff review and full-goal review. An unavailable reviewer blocks completion. You decide whether to integrate the result.

## Quick Start

### Install on Windows 10 or 11 (x64)

1. Get `Mana-win-Setup.exe` or the portable ZIP (`Mana-1.0.0-win-x64-portable.zip` for v1.0.0) from [GitHub Releases](https://github.com/Yuuzulight/Mana/releases). Check the file against `SHA256SUMS.txt` before running it, especially for unsigned builds.
2. Run the installer or extract the ZIP and launch Mana. The [v1 Windows release](CHANGELOG.md) bundles its Node backend.
3. Follow the [Windows setup guide](docs/quick_start_windows.md) to select a local GGUF model, configure Whisper and choose a local voice. Run **Doctor → Run checks** if a service is missing.

### Run the Tauri desktop development build

Install Node.js 22, Rust and the [platform prerequisites](docs/v2-architecture-guide.md). From the repository root, run

```sh
cd node-bot
npm ci
cd ../mana-desktop
npm ci
npx tauri dev
```

Use [node-bot/.env.sample](node-bot/.env.sample) as a reference for your private `node-bot/.env`. Set `LLAMA_BIN` and `LLAMA_MODEL` for local chat, `WHISPER_BIN` and `WHISPER_MODEL` for transcription, and `TTS_PROVIDER` for speech. Run `npm run doctor` in `node-bot` to check your configuration.

## Mashiron Labs Side-Quest Ecosystem

| Project | Connection to Mana |
| --- | --- |
| [Aether](node-bot/ai/llama/server-config.js) | Runs local inference with explicit memory budgets. |
| [Elysia](docs/elysia-memory.md) | Stores durable memories and supports optional peer sync. |
| [Folio](https://github.com/Yuuzulight/Folio) | Hosts web content for the browser plugin. |
| [Arcana](https://github.com/Yuuzulight/Arcana) | Brokers page actions and enforces navigation rules. |
| [Sylphira](windows-native-launcher/SpriteFallback.md) | Renders Windows PNG sprites when Live2D is unavailable. |
| [Veracia](docs/coding_model_quantization.md) | Contributed Python examples to the coding model calibration corpus. |

## Privacy, Safety and Licensing

- **Local defaults.** Keep `MANA_ALLOW_REMOTE_AI=0` for local replies. Choose a local voice such as [Qwen3-TTS](docs/qwen3_tts.md) for offline speech. [Hosted Fish Audio](docs/fish_speech_tts.md) can be selected automatically, so set your local provider explicitly. Hosted speech sends reply text to its provider independently of the chat setting.
- **Access.** Keep the backend on loopback. Review [web access](docs/web_access_setup.md) and [mobile access](docs/mobile_pwa_cloudflare.md) before connecting other services. The default `smart` approval mode allows reads and low-risk actions such as changing the volume or launching apps without the standard prompt. Some tools have separate approval gates. Destructive tools always require approval.
- **Software.** © 2026 Mashiron Labs. The [Mashiron License, Version 1.0 — Non-Commercial (Mashiron-NC-1.0)](LICENSE) requires a separate written agreement for commercial use and third-party AI training. See [NOTICE](NOTICE) for attribution.
- **Artwork.** All rights reserved. Images, sprites and avatar models are proprietary and may not be reused without permission. See [LICENSE-ARTWORK](LICENSE-ARTWORK).
- **Live2D Cubism Core** belongs to Live2D Inc. and is obtained separately during setup under its own terms. See [third-party notices](THIRD_PARTY.md).

[Detailed architecture](docs/images/mana-architecture.svg) · [Backend API](node-bot/README.md) · [Editor integration](docs/editor_integration.md) · [Contributing](CONTRIBUTING.md)
