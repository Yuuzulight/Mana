Quick start (Windows, from source)

This document sets Mana up from a repo checkout with the native launcher (`windows-native-launcher`). The Electron launcher this guide used to describe was removed in #479; see [docs/legacy_launcher.md](legacy_launcher.md). For the launcher itself, see [docs/native_launcher_plan.md](native_launcher_plan.md).

Architecture
- `windows-native-launcher` is the tray app, chat window and avatar overlay.
- The launcher starts `node-bot/server.js`.
- `node-bot` calls local `whisper.cpp` and `llama.cpp` binaries.
- `node-bot` can call local Kokoro ONNX, Fish Speech, or GPT-SoVITS TTS services to synthesize reply audio.
- The launcher records audio, splits it into turns, and uses the local backend for transcription and replies.
- On first run, Mana auto-detects your GPU/RAM, existing `llama.cpp`/`whisper.cpp` installs, external `.gguf` models (LM Studio, Jan, Ollama, Downloads, user models folder), and local AI runtimes, and offers one-click SHA-256-verified downloads or model adoption via the **Setup Checklist** (`GET /setup/backends`; see [docs/first_run_setup.md](first_run_setup.md)).

Project goal
- This repository is for a local AI assistant running on your own machine.
- The current implementation focuses on the core voice loop: listen, transcribe, generate a reply, and speak it back.

1) Install prerequisites on Windows
   - Windows 11
   - Node.js LTS from https://nodejs.org
   - Git for Windows
   - `ffmpeg` on `PATH` if you want server-side audio conversion fallback
   - A Windows build of `whisper.cpp`
   - A Windows build of `llama.cpp`
   - Python 3.10+ for the Kokoro TTS service
   - Local model files for Whisper and Llama

2) Configure backend environment variables
   - Open PowerShell and set:
     - `$env:WHISPER_BIN = "C:\path\to\whisper-cli.exe"`
     - `$env:WHISPER_MODEL = "C:\path\to\ggml-model.bin"`
     - `$env:WHISPER_LANGUAGE = "en"`
     - `$env:LLAMA_BIN = "C:\path\to\llama-cli.exe"`
     - `$env:LLAMA_MODEL = "C:\path\to\model.gguf"`
     - `$env:TTS_PROVIDER = "fish"`
     - `$env:KOKORO_TTS_URL = "http://127.0.0.1:5011"`
     - `$env:FISH_TTS_URL = "http://127.0.0.1:8080"`

   Notes:
   - `WHISPER_BIN` should point to the Whisper CLI executable you want to use.
   - If `WHISPER_BIN` is unset or wrong, Mana will also try common local paths under `tools\whisper\`.
   - `WHISPER_PROMPT` is optional. By default Mana builds Whisper's prompt from its wake words plus your name and frequent names/terms from memory, refreshed every few minutes; setting `WHISPER_PROMPT` replaces that entirely.
   - `WHISPER_VOCABULARY` adds your own words to that prompt, comma-separated, right after your name, e.g. `WHISPER_VOCABULARY=Imouto, Oneesan, Gigi Murin, Hololive, VTuber` in `node-bot\.env`. Restart the backend to pick up changes. The prompt is capped at 450 characters, so keep the list short (the words beyond the cap are dropped). Words in the prompt pull transcription toward them, so remove any word whisper starts writing where you didn't say it. It's ignored when `WHISPER_PROMPT` is set.
   - For Singaporean-accent recognition, `ggml-base.en.bin` or `ggml-small.en.bin` should be more accurate than `ggml-tiny.en.bin`.
   - `$env:WHISPER_MODEL_PROFILE = "small"` (`tiny`/`base`/`small`/`medium`/`turbo`) picks a size tier by name instead of a raw file path, if you keep more than one model under `tools\whisper\models`. Smaller is faster but less accurate; `turbo` (`large-v3-turbo`) trades some of that speed back for closer-to-large accuracy. Falls back to whatever's actually present if the requested tier's file isn't there.
   - **Whisper on an NVIDIA GPU (#933).** Unzip `whisper-cublas-12.4.0-bin-x64.zip` from the official ggml-org/whisper.cpp releases into `tools\whisper-cuda\`, and put `ggml-large-v3-turbo-q5_0.bin` (from the official `ggerganov/whisper.cpp` Hugging Face repo) in `tools\whisper\models\`. Then set these in `node-bot\.env`:
     ```
     WHISPER_BIN=C:\path\to\Mana\tools\whisper-cuda\Release\whisper-cli.exe
     WHISPER_MODEL=C:\path\to\Mana\tools\whisper\models\ggml-large-v3-turbo-q5_0.bin
     WHISPER_THREADS=2
     ```
     whisper-server is picked up from the same folder as `WHISPER_BIN`. On an RTX 5080 this uses ~1.0 GB of VRAM (1.2 GB peak) and ~0.1-0.2 GB more system RAM than base on the CPU. It transcribes in 0.15-0.35 s, against 0.7-1 s for base at 8 CPU threads and 1.7-2.2 s at the 2 threads Mana drops to while gaming. It also gets names and Japanese words right more often.
     - Point `WHISPER_BIN` at the CUDA build, not only the model: the whisper-cli fallback reuses `WHISPER_MODEL`, and turbo on the CPU takes ~12 s per clip even at 8 threads. On the GPU that fallback takes ~1.3 s.
     - Thread count doesn't change GPU speed. With `WHISPER_THREADS=2`, starting or stopping a game no longer restarts whisper-server. `STT_PROVIDER=parakeet` runs on the CPU and uses the same setting, so keep the higher thread count if you use Parakeet.
     - The CUDA build skips whisper-server's model reload after each request (~0.65 s with turbo). Only the CPU build needs it to keep repeated transcripts identical. `MANA_WHISPER_RELOAD=1` turns it back on; `0` turns it off on the CPU build too.
     - Leave flash attention on (the build's default); turning it off costs VRAM. Don't pass `-ac`, which breaks turbo's transcripts. Don't set `GGML_CUDA_ENABLE_UNIFIED_MEMORY` (#801).
   - `LLAMA_BIN` should point to the Llama CLI executable you want to use.
   - `TTS_PROVIDER=kokoro` tells Mana to use the faster Kokoro ONNX service.
   - `TTS_PROVIDER=fish` tells Mana to use Fish.
     - Mana's own voice is hosted Fish Audio. It needs `FISH_TTS_URL=https://api.fish.audio`, `FISH_TTS_API_KEY` and `FISH_TTS_REFERENCE_ID`, and the model defaults to `s3-pro-free`.
     - For local Fish, leave `FISH_TTS_URL` unset and run a Fish Speech server.
     - See docs/fish_speech_tts.md for both.
   - `FISH_TTS_FALLBACK_PROVIDER=kokoro` keeps Mana speaking through Kokoro if Fish Speech is unavailable (off by default; Kokoro is started on demand and stops after 10 idle minutes).
   - If `LLAMA_BIN` or `LLAMA_MODEL` is not set, the backend returns a placeholder reply so you can still test audio capture and transcription.
   - If the configured TTS service is not running, the UI still shows the text reply but will not play synthesized audio.

3) Install launcher and backend dependencies
   - In PowerShell:
     - `cd D:\Mana\node-bot`
     - `npm install`
     - `cd D:\Mana\windows-native-launcher`
     - `powershell -File pack-folio.ps1`
     - `dotnet build` (needs the .NET 10 SDK)

4) Install the local TTS services
   - In PowerShell:
     - `cd D:\Mana\tts-service`
     - `python -m venv venv`
     - `.\start_kokoro.ps1`

   On first run this installs the Python dependencies and downloads the models.

5) Start the launcher
   - In PowerShell:
     - `cd D:\Mana\windows-native-launcher`
     - `dotnet run`

   The launcher starts `node-bot` automatically and will also try to start whichever launcher-managed TTS provider is configured (Kokoro or GPT-SoVITS; Fish Speech runs separately, see docs/fish_speech_tts.md).

6) Use Mana
   - Start the Windows launcher.
   - Mana shows the PNG avatar overlay and starts listening automatically.
   - Keep `Gaming mode` checked when you want Mana to run lighter while a watched game is open.
   - She is awake the whole time she's listening: no wake word needed. Turn
     on Settings > Voice > "Wake word" (or set `MANA_WAKE_WORD=1`) and she
     only answers after you say `Mana`, then goes back to sleep after 60
     seconds with no turn (and when you stop listening); set
     `MANA_WAKE_REARM_MS` to change that, or `0` to stay awake until you stop.
   - Mana listens for your whole sentence and only treats it as your prompt
     once you've paused for about 2.2 seconds — a long sentence isn't cut
     off partway through. Tune the pause length with
     `MANA_SILENCE_BUFFER_MS` (milliseconds) if that feels too short or
     too long for how you talk.
   - With the Smart Turn model (fetched at build time) in `windows-native-launcher\assets\turn\`
     (`smart-turn-v3.2-cpu.onnx`, see THIRD_PARTY.md), the native launcher
     also hears whether you sound finished: a clear ending replies after
     about half a second, a thinking pause waits longer. `MANA_SMART_TURN=off`
     turns it off; a number such as `0.7` makes it slower to call you done.
   - The UI shows the transcript and model reply.
   - If the configured TTS service is running, the reply is synthesized and played back by the app.

Proactive notifications
- Mana can reach you with a native Windows toast even when the launcher window is minimized or unfocused, for three things: a Dream Mode memory insight, a completed cron job result, and a Deep Research answer that flagged stale/conflicting sources.
- Each toast has "Open Chat" and "Dismiss" buttons; "Open Chat" brings the launcher window to the front.
- These land in chat history either way (Dream Mode's summary is written to `MEMORY.md`, cron results and research reports are appended as chat turns) -- the toast is just an additional, immediate nudge, not the only place to see them.
- Set `$env:MANA_PROACTIVE_TOASTS_ENABLED = "0"` before launching Mana to turn these off and keep proactive results chat-only.

Remote AI token usage
- When `MANA_ALLOW_REMOTE_AI` is on (or `OPENAI_BASE_URL` points at a non-loopback host), the performance panel also shows a running total of prompt/completion tokens the current chat session has used against the remote provider -- a local-only session shows nothing extra here, since there's no cost to track.
- Set `$env:MANA_SESSION_TOKEN_WARN` and/or `$env:MANA_SESSION_TOKEN_STOP` (both optional, in tokens) to flag the total with `[WARN]`/`[STOPPED]` once a session crosses them. Reaching the stop threshold blocks further remote-AI calls for that session (falling back to local) until a new session starts -- it doesn't end the session or clear the count.
- This is purely a cost-visibility view of what the remote provider actually reported using -- it doesn't control how long or short Mana's replies are.

Performance notes
- `Gaming mode` checks Windows for watched game processes such as FFXIV.
- When a watched game is running, Mana waits longer after empty/noise chunks to reduce idle work.
- Set `GAMING_PROCESS_NAMES` to a comma-separated process list if you want to watch other games.
- Example: `$env:GAMING_PROCESS_NAMES = "ffxiv_dx11.exe,eldenring.exe"`
- Gaming model (optional): set `MANA_GAMING_LLAMA_MODEL` in `node-bot/.env` and, while a watched game runs, the chat llama-server swaps to that smaller model, then back to the normal one when the game closes. The swap never happens mid-reply; one that comes in during a reply waits for it to finish.
  - Recommended: `Qwen3.5-4B-IQ4_XS.gguf` (2.5 GB, from unsloth/Qwen3.5-4B-GGUF). For more VRAM headroom, use `Qwen3.5-2B-Q8_0.gguf` (2.0 GB, ~2.5 GB VRAM). For a quick test, `Qwen3-1.7B-Q8_0.gguf` works.
  - It runs with its own context (`MANA_GAMING_LLAMA_CONTEXT`, default 8192), KV cache type (`MANA_GAMING_KV_CACHE`, default `q8_0`, passed as `--cache-type-k/--cache-type-v`) and host-RAM prompt cache (`MANA_GAMING_CACHE_RAM`, default 256 MiB). Next to a game, system RAM runs out before VRAM does. A quantized V cache needs flash attention, which llama-server's default (`auto`) turns on.
  - The vision mmproj is never loaded with the gaming model. An image sent while gaming is described by a separate vision model if one is configured. If the vision model is the normal chat model, Mana says vision is paused until the game ends.
  - Doctor ("Chat model") and the tray's status box show the loaded chat model, with "(gaming model)" after it while it's swapped.
  - Unset, nothing changes: a game start only drops the vision mmproj and stops the memory embedder and reranker, as before.

Speech recognition debugging
- Set `$env:MANA_SPEECH_DEBUG = "1"` before launching to have the native launcher log one line per heard speech segment (kept, or why it was dropped) to `%LOCALAPPDATA%\Mana\logs\`.
- Set `$env:SPEECH_DEBUG = "1"` before launching Mana to include backend Whisper debug metadata.
- With `manaSpeechDebug` on, transcription events (audio stats, skip/reject reasons, gain applied, wake-word matches, hallucination filtering) are also written to a per-session log file so you can review a "why didn't Mana hear me" report after the fact, not just live in devtools: `%APPDATA%\local-voice-bot-launcher\logs\speech-debug.log` (JSON lines, next to the existing `voice-crash.log`).
- Use short `.wav` samples for testing your voice. Mono 16-bit PCM at 16kHz or 48kHz is preferred.
- Mana recognizes a close mis-transcription of a wake word too (e.g. Whisper hearing "Manaa" or "Mona"), not just the exact spellings in the wake-word list -- no setting needed, this is always on.
- If quiet speech keeps getting skipped, or too much keyboard/mouse/fan noise gets through, tune these (defaults shown):
  - `$env:MANA_MIN_SPEECH_RMS = "0.012"` / `$env:MANA_MIN_SPEECH_PEAK = "0.04"` -- lower to stop skipping quiet real speech, raise to reject more background noise.
  - `$env:MANA_MAX_CLICKY_ZCR = "0.28"` -- lower to reject more clicky noise (keyboard/mouse), raise if real speech (especially sibilant sounds) is getting rejected as "clicky".
  - `$env:MANA_SPEECH_GAIN_TARGET_PEAK = "0.2"` / `$env:MANA_SPEECH_GAIN_MAX_BOOST = "6"` -- a quiet clip is boosted toward this target peak (capped at the max boost multiplier) before Whisper sees it, so soft-spoken speech both clears the thresholds above and transcribes more accurately. Set `MANA_SPEECH_GAIN_TARGET_PEAK = "0"` to disable.

Troubleshooting
- If the UI reports `Local backend not reachable`, check that `node-bot` started successfully and that nothing else is using port `5005`.
- If transcription fails immediately, verify `WHISPER_BIN` and `WHISPER_MODEL`.
- If replies are placeholders, verify `LLAMA_BIN` and `LLAMA_MODEL`.
- If text replies work but no audio plays, verify `TTS_PROVIDER` and that the configured TTS service is healthy (Kokoro on port `5011`, Fish Speech on port `8080`).
- If the `Open Model Web UI` button is not relevant to your local setup, ignore it. It is only useful if you separately run a model UI on `http://localhost:7860`.

