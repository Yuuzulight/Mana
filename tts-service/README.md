Kokoro TTS service
==================

This folder contains Mana's local Kokoro ONNX TTS service.

Mana's voice is Fish Audio's hosted `s3-pro-free` model
(`TTS_PROVIDER=fish`, `FISH_TTS_URL=https://api.fish.audio`). It doesn't
run from this folder; see
[docs/fish_speech_tts.md](../docs/fish_speech_tts.md).

Kokoro runs on `http://127.0.0.1:5011`. It's a local CPU voice, used when:
- `TTS_PROVIDER=kokoro`;
- Fish fails and `FISH_TTS_FALLBACK_PROVIDER=kokoro` is set;
- you switch to it while gaming. It isn't kept running: the backend
(`node-bot/kokoro-runtime.js`) starts it from `venv` when a reply needs it
and stops it after `MANA_KOKORO_IDLE_MS` (default 10 minutes) unused.
Run the setup below once so that start works.

Endpoints
---------
- `GET /health`
- `POST /synthesize`
  - accepts `{ "text": "...", "voice": "...", "speed": 1.0, "lang": "..." }`
  - `voice`, `speed`, and `lang` are optional per-request overrides

Environment
-----------
- `KOKORO_VOICE`
  - default: `jf_nezumi`
- `KOKORO_SPEED`
  - default: `1.18`
- `KOKORO_MANA_VOICE`
  - backend default: `jf_nezumi`
- Kokoro language routing keeps one Mana voice while switching language codes for English, Chinese Mandarin, Japanese, Korean, Russian, German, Spanish, and Malay.

Start
-----
```powershell
cd D:\Mana\tts-service
python -m venv venv
.\start_kokoro.ps1
```
The first start downloads the ONNX model and voices into `tts-service\kokoro`.
