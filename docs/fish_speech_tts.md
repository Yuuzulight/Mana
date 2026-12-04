Fish Speech TTS

Mana's voice: hosted Fish Audio (s3-pro-free)

Mana speaks through Fish Audio's cloud API, using the `s3-pro-free` model and
her registered voice. In `node-bot/.env`:

- `TTS_PROVIDER=fish`. Set this explicitly: without it, Mana only picks Fish
  when there's a GPU with about 5 GB of free VRAM, which the cloud doesn't need.
- `FISH_TTS_URL=https://api.fish.audio`
- `FISH_TTS_API_KEY`: your Fish Audio API key.
- `FISH_TTS_REFERENCE_ID`: the voice model's ID on Fish Audio.
- `FISH_TTS_MODEL`: optional, defaults to `s3-pro-free`.

`s3-pro-free` replaced `s2.1-pro-free`. On the same five sentences it held
pitch within 3.4 semitones against 9.6 for `s2.1-pro-free`, so her voice no
longer drifts between sentences. Each sentence's emotion goes along as a
delivery direction; see "Voice delivery" below.

Things to know about the hosted model:
- It needs internet. A request takes about 1-2 s per sentence.
- It's free under fair use, with no uptime guarantee.
- Fish says requests may be used to improve its models.

No fallback by default: if Fish fails, the reply shows as text and the error
surfaces, instead of switching to a different voice. To fall back to Kokoro
(CPU), set `FISH_TTS_FALLBACK_PROVIDER=kokoro`.

Without `TTS_PROVIDER`, Mana picks a provider herself:
- local Fish (S1-mini, below) on an NVIDIA GPU with about 5 GB of free VRAM;
- otherwise Kokoro.
Kokoro, GPT-SoVITS, Qwen3-TTS and CosyVoice3 are also available by setting
`TTS_PROVIDER` explicitly.

Offline option: local S1-mini
- Model: https://huggingface.co/fishaudio/s1-mini
- 0.5B parameters (a distilled version of Fish Audio's larger S1 model) —
  small enough to run comfortably on an 8GB-VRAM GPU, unlike Fish Audio's
  newer S2 Pro (5B params, ~10GB of BF16 weights alone; see
  docs/roadmap notes on issue #65 if that's ever revisited on stronger
  hardware).
- Gated on Hugging Face: you must accept the model's terms (sharing
  contact info, agreeing not to use it for DMCA-violating purposes)
  before you can download the weights.
- License: CC-BY-NC-SA-4.0 — non-commercial use only, share-alike,
  attribution required. Fine for personal use; do not distribute a
  commercial build of Mana with this checkpoint bundled.
- Supports emotion/tone markers in the input text (e.g. `(angry)`,
  `(whispering)`, `(laughing)`) and voice cloning via a reference
  sample — see `FISH_TTS_REFERENCE_ID` below.

Reference
- Fish Speech repository (serves the `/v1/tts` API Mana expects, via
  `tools/api_server.py`): https://github.com/fishaudio/fish-speech
- S1-mini model card: https://huggingface.co/fishaudio/s1-mini

Important notes
- Fish Speech is heavier than Kokoro.
- **Native Windows is now the recommended setup** (see below) -- WSL2 is no
  longer required. Upstream fish-speech's own `torch.compile` path was
  believed Windows-incompatible, but that turned out to be two fixable
  problems, not a hard limitation (see "Native Windows setup" below).
  Measured on an RTX 5080 running the identical `--compile` code path,
  native Windows is consistently 1.3-1.8x *faster* than WSL2 for actual
  synthesis (WSL's virtualization layer taxes exactly the CPU-side
  kernel-launch overhead `--compile`'s `reduce-overhead` mode targets), and
  it releases RAM immediately on exit instead of holding it pinned to a VM.
  The WSL2 path further down is kept as a fallback for setups where the
  native fix doesn't apply.
- **Latency is not real-time, but `--compile` (issue #213) helps a lot.**
  Without it, native Windows text-to-semantic generation on an RTX 5080
  measured RTF ~2.7 (2.7s compute per 1s of audio, ~8.2 tokens/sec) -- too
  slow for real-time. With `--compile` enabled (the default in both
  `start_fish_speech_native.ps1` and `start_fish_speech_wsl.sh`),
  steady-state RTF dropped to ~0.22-0.42 depending on sentence length
  (faster than real-time), a 6-12x speedup. The trade-off: `torch.compile`
  is lazy, so the *first* generation request after each (re)start of the
  service pays a one-time compile trace -- measured 150-255s cold, ~12s
  once the on-disk inductor cache is warm from a prior run. This is still
  batch-style, not a live conversational voice, and keep Kokoro as the
  default fast provider for actual voice interaction -- but a short reply
  after warmup is now closer to a second than minutes.
  - **Universal `fast_tts` opt-in (`FISH_TTS_FAST_BACKEND=fast_tts`)**: skips
    `--compile` and wraps `decode_one_token_ar` via `tools/fast_tts/fish.py`
    (`StaticStepGraph`, see [fast_tts.md](fast_tts.md)). `compile` remains
    the default because it delivers first audio sooner and has a lower real-time factor after warm-up.

  | Metric (RTX 5080, 2026-12-04) | `compile` (default) | `fast_tts` |
  |---|---|---|
  | Startup | 39.60 s | 10.24 s |
  | Mean time to first audio | 0.922 s | 3.630 s |
  | Total synthesis time | 2.766 s | 10.890 s |
  | Generated audio | 17.00 s | 16.81 s |
  | Real-time factor | 0.163 | 0.648 |
  | VRAM resident / peak | 4398 / 5310 MiB | 4414 / 5323 MiB |

  Both backends used whole-utterance decoding for the same three prompts and the Mitsuki reference. The `compile` run used a warm Inductor disk cache. See [the full RTX 5080 comparison](fast_tts.md#rtx-5080-results-2026-12-04-singapore-time).

  The benchmark also includes a compiled decoder with shared waveform streaming. The tuned experiment reached first audio in 0.273 s and measured 0.179 RTF, compared with 1.026 s and 0.173 RTF for the paired compiled baseline. See [compiled Fish with shared streaming](fast_tts.md#compiled-fish-with-shared-streaming).

  The Windows native launcher uses this streaming path for conversational replies when local compiled Fish is selected. It receives PCM as Fish produces each audio window and plays the sentence through one audio output. Older Fish servers fall back to the buffered WAV path. Set `FISH_TTS_STREAMING=0` in Mana's environment to use buffered synthesis for these replies.

- **VRAM headroom is thin.** With the model loaded and idle, an 8GB card
  has only a few hundred MB free. This has been reliable for the verified
  Mitsuki reference clip below, but see the known issue further down.
- **Host RAM.** Upstream builds both models on the CPU in fp32 before
  loading the real weights, which briefly needs ~5.4GB of system RAM for
  tensors that are thrown away. `tools/fish_speech_native_server.py`
  constructs them on the GPU instead. Measured on an RTX 5080 / 32GB
  machine (baseline -> patched): peak working set ~7.0GB -> ~3.0GB,
  settled ~5.1GB -> ~2.3GB, startup 77s -> 22s, VRAM +~270MB; audio
  bit-identical at the same seed.
- **Under real GPU contention (e.g. a game running) this gets much worse**,
  not just slower in the same proportion: generation speed measured as low
  as ~0.4 tokens/sec (vs. ~2.7 idle), turning a short reply into a 3+ minute
  wait. See "Automatic Kokoro switch during gaming" below for how Mana
  handles this.

Setting up S1-mini's server (native Windows, recommended)

1. Create a Python 3.12 venv at `tools/fish-speech/.venv-native` (the
   `uv venv --python 3.12` shortcut has a known Windows symlink bug on some
   systems -- if it fails with "Missing expected target directory for
   Python minor version link", fall back to `py -V:Astral/CPython3.12.13 -m
   venv tools/fish-speech/.venv-native` once `uv python install 3.12` has at
   least downloaded the interpreter).
2. Install PyTorch matching your GPU's compute capability -- e.g. a Blackwell
   card (RTX 50-series, `sm_120`) needs PyTorch >=2.7.0 with `cu128` wheels:
   `pip install "torch<2.9.0" torchaudio --index-url https://download.pytorch.org/whl/cu128`,
   then re-pin `torchaudio` to the *exact* version matching the installed
   `torch` build if pip resolved a mismatched pair (mixed ABI versions throw
   `OSError: [WinError 127]` on import).
3. Install fish-speech's dependencies from `tools/fish-speech/pyproject.toml`
   -- installing the full list up front is less effort than discovering each
   missing import one at a time (`hydra-core`, `descript-audio-codec` /
   `descript-audiotools`, and `natsort` are all genuinely required at import
   time despite reading as training-only).
4. Install `triton-windows`, a community Windows build of Triton, **pinned to
   the exact release matching your PyTorch build** (e.g. `triton-windows==
   3.4.0.post21` for `torch==2.8.0+cu128`) -- a newer triton-windows release
   has a different internal API and breaks `torch.compile` silently with an
   `ImportError` about `triton_key`.
5. Before loading the model, disable inductor's static CUDA launcher:
   `torch._inductor.config.use_static_cuda_launcher = False`. Its newer
   "static" kernel-launch path passes a 64-bit GPU pointer into a Windows
   32-bit `long` and throws `OverflowError: Python int too large to convert
   to C long` under `--compile`'s `reduce-overhead` mode (CUDA graphs).
   Disabling it falls back to the normal, still-fully-compiled launcher --
   `tools/fish_speech_native_server.py` applies this automatically, so
   normal use never needs to touch this directly.
6. Download the checkpoint (same as the WSL instructions below) to
   `tools/fish-speech/checkpoints/openaudio-s1-mini`.
7. Start the server: `.\start_fish_speech_native.ps1` (from `tools/`) --
   idempotent (skips if already running), backgrounds the process, and
   polls `/v1/health` for up to 6 minutes to cover a cold compile trace.
   Under the hood this runs `tools/fish_speech_native_server.py` (tracked in
   Mana's own repo, not the submodule, so it survives a fresh clone), a thin
   wrapper that applies the two fixes above and then hands off to the
   unmodified `tools/fish-speech/tools/api_server.py --compile` (kept
   unmodified since it's vendored third-party code in a git submodule).

Setting up S1-mini's server (WSL2 + Ubuntu, fallback)

1. Install `uv` inside WSL: `curl -LsSf https://astral.sh/uv/install.sh | sh`
2. Clone fish-speech **inside WSL's own filesystem** (e.g. `~/fish-speech`),
   not the Windows-mounted `tools/fish-speech` submodule — pip/uv installs
   on a `/mnt/c/...` path are drastically slower.
3. **Check out a pre-"S2 beta" commit.** As of this writing, fish-speech's
   `main` branch was refactored for Fish Audio's newer S2 model family, and
   that refactor broke loading S1-mini's checkpoint (`AutoTokenizer.from_pretrained`
   can't resolve the `dual_ar` model type, since it expects a different
   tokenizer file layout than S1-mini ships). Check out the last commit
   before that refactor: `git checkout 781bf1c` (commit message: "Finetune
   support of OpenAudio-S1 (#1115)"). Re-check the upstream repo's history
   before assuming this exact hash is still right if you're doing this much
   later — the goal is "the commit right before the two 'S2 beta' commits."
4. `uv sync --python 3.12 --extra cu129` (pick the `cuXXX` extra matching
   your driver's CUDA version, `nvidia-smi` reports it in the top banner).
   If `pyaudio` fails to build (needs a C compiler WSL doesn't ship by
   default), comment out the `"pyaudio"` line in `pyproject.toml` — it's
   only used by `tools/api_client.py` (an interactive CLI demo), not
   `tools/api_server.py`.
5. Download the checkpoint (requires accepting S1-mini's gate on its model
   page first, and a Hugging Face token with access):
   ```bash
   HF_TOKEN=your_token uv run huggingface-cli download fishaudio/s1-mini --local-dir checkpoints/fish-speech-s1-mini
   ```
6. Start the server:
   ```bash
   uv run tools/api_server.py \
     --llama-checkpoint-path checkpoints/fish-speech-s1-mini \
     --decoder-checkpoint-path checkpoints/fish-speech-s1-mini/codec.pth \
     --listen 127.0.0.1:8080
   ```
   WSL2 forwards `127.0.0.1` both directions by default, so Mana's Windows-side
   backend can reach it at `http://127.0.0.1:8080` with no extra networking setup.

Mana environment variables
- `$env:TTS_PROVIDER = "fish"` (this is now Mana's default provider — see
  server.js's header comment — so this line is only needed to be explicit
  or to override a different default).
- `$env:FISH_TTS_URL = "http://127.0.0.1:8080"`
- `$env:FISH_TTS_FALLBACK_PROVIDER = "none"` (the default; set to `kokoro`
  to fall back to Kokoro, which the backend then starts on demand)
- `$env:FISH_TTS_TIMEOUT_MS = "20000"` (default) — a request past this
  timeout counts as a failure and triggers `FISH_TTS_FALLBACK_PROVIDER`,
  since under GPU contention S1-mini tends to slow to a crawl rather than
  fail outright; see "Automatic Kokoro switch during gaming" below.
- `$env:FISH_TTS_REFERENCE_ID = "your-reference-id"` if you have a
  server-side pre-registered Fish Speech reference voice.
- `$env:FISH_TTS_REF_AUDIO` / `$env:FISH_TTS_REF_TEXT` for zero-shot
  in-context voice cloning instead — a local reference clip's path plus its
  **exact** transcript, sent with every request (see below). Takes priority
  over `FISH_TTS_REFERENCE_ID` when both are set.
- `$env:FISH_TTS_API_KEY = "your-token"` if your Fish Speech server requires a bearer token.

Cloning Mana's voice from an existing reference clip

Mana already has voice reference clips under `tts-service/references/`
(prepared for GPT-SoVITS, see docs/gpt_sovits_setup.md) — the same clips
work for Fish Speech's in-context cloning, since it just needs raw audio +
an accurate transcript of what's said in it.

**Verified working**: `gpt-sovits-mitsuki.wav` with its documented transcript:
```powershell
$env:FISH_TTS_REF_AUDIO = "D:\Mana\tts-service\references\gpt-sovits-mitsuki.wav"
$env:FISH_TTS_REF_TEXT = "In a quiet village where the sky brushes the fields in hues of gold, young Mia discovered a map leading to forgotten treasures."
```

**Known issue — `gpt-sovits-alice.wav` reproducibly hangs.** This clip is
actually Japanese (a multilingual Whisper transcription confirms it, not
the English `.en` model, which just hallucinates on it), so it needs a
Japanese transcript. Even with an accurate transcript, feeding this specific
clip to fish-speech's DAC encoder (`vq_manager.py`'s `encode_reference`)
reproducibly hangs for many minutes to hours while GPU VRAM climbs to the
card's ceiling (confirmed twice, on two independently fresh server
restarts — not stale CUDA state). The audio itself has no detectable
corruption (no clipping, no NaN-inducing anomalies, normal PCM data) — this
looks like an upstream fish-speech/DAC edge case, not a Mana integration
bug. **Do not use this clip** until upstream investigates; stick with the
Mitsuki reference.

Transcribing a new reference clip accurately matters — an inaccurate
transcript measurably hurts cloning quality (same lesson as GPT-SoVITS, see
docs/gpt_sovits_setup.md). Use Mana's local Whisper, and **use the
multilingual `ggml-base.bin` model, not `ggml-tiny.en.bin`**, if the clip
might not be English — the English-only model silently hallucinates
placeholder text like `(speaking in foreign language)` instead of failing
loudly:
```powershell
tools\whisper\Release\whisper-cli.exe -m tools\whisper\models\ggml-base.bin -f your-clip.wav -l ja -otxt -of transcript
```
(drop `-l ja` to auto-detect, or set the real language code once you know it).

Voice delivery: emotion/tone tags

S1-mini supports inline tags in the input text for delivery, separate from
*what* Mana says (that's already handled by her system prompts in
server.js, which already establish a "caring, bashful, occasionally
teasing anime little sister" personality in wording — see the base and
`CASUAL_SYSTEM_PROMPT` system prompts). Tags observed/documented on the
model card include `(angry)`, `(sad)`, `(whispering)`, `(shouting)`,
`(laughing)`, `(sobbing)` — use them sparingly, inline, e.g.
`"(shy) U-um... welcome home."` With local S1-mini this is a manual text
convention: Mana doesn't add these tags herself.

Hosted Fish Audio (`FISH_TTS_URL=https://api.fish.audio`, with
`FISH_TTS_API_KEY`, `FISH_TTS_REFERENCE_ID`, and `FISH_TTS_MODEL`, which
defaults to `s3-pro-free`) does this automatically (#1601). Each spoken
sentence's emotion tag (#623) goes in front as an S3 Pro bracket
direction, such as `"[sad] Oh no, your cat is sick?"`, so the same voice
changes emotion per sentence:

- happy, excited, surprised, sad, disappointed, angry, disgusted and
  embarrassed keep their names;
- thinking becomes `[thoughtful]`, questioning becomes `[curious]`, and
  wink becomes `[playful]`;
- neutral sends no direction.

S3 Pro reads the direction as delivery, not words. The old parenthesis
style is S1-only and isn't converted on S3, so it isn't used there.

Expected Fish Speech server
- Mana calls `POST /v1/tts` on `FISH_TTS_URL`.
- Mana expects the server to return audio bytes.
- By default there is no fallback: a Fish Speech failure surfaces immediately. Set `FISH_TTS_FALLBACK_PROVIDER=kokoro` to fall back to Kokoro (the backend starts Kokoro on demand; see below).

Quick test
- Start Fish Speech separately using its official instructions.
- Start Mana with `TTS_PROVIDER=fish`.
- Call Mana's backend synth endpoint:

```powershell
$body = @{ text = "Fish Speech test." } | ConvertTo-Json
Invoke-WebRequest -Uri "http://localhost:5005/synthesize" -Method Post -ContentType "application/json" -Body $body -OutFile "$env:TEMP\mana-fish-test.wav"
```

Fallback behavior
- `FISH_TTS_FALLBACK_PROVIDER=kokoro` uses Kokoro if Fish Speech is unavailable.
- `FISH_TTS_FALLBACK_PROVIDER=none` makes Fish failures visible immediately.

Automatic Kokoro switch during gaming
- S1-mini needs the GPU largely to itself; under real VRAM contention from a
  running game it doesn't fail outright, it just gets slow enough (10-50x)
  to be unusable for real-time chat.
- `node-bot/server.js`'s `synthesizeReply` checks the same watched-process
  gaming detection the launcher's "Gaming mode" indicator uses
  (`GAMING_PROCESS_NAMES`) on every reply. When a watched game is running
  and `TTS_PROVIDER=fish`, it calls `ttsRuntime.setProviderOverride("kokoro")`
  automatically; once the game closes, it clears the override and Mana goes
  back to S1-mini on the next reply.
- Kokoro is not kept running. The backend (`node-bot/kokoro-runtime.js`)
  starts it from `tts-service/venv` the first time it's needed — this
  gaming switch (it starts as soon as the switch happens),
  `TTS_PROVIDER=kokoro`, or `FISH_TTS_FALLBACK_PROVIDER=kokoro` — and stops
  it after `MANA_KOKORO_IDLE_MS` (default `600000`, 10 minutes) without use.
  The first start takes a few seconds while the model loads. A Kokoro
  already answering `KOKORO_TTS_URL` (e.g. started by hand) is used as-is
  and left running. If `tts-service/venv` is missing, the backend logs the
  setup step once and that reply has no Kokoro audio.
- This is fully automatic — no manual toggle needed. The windows-launcher's
  "Gaming mode" status text shows "(using Kokoro voice)" while the override
  is active, so it's visible rather than a silent switch.
- The override can also be driven manually via `GET`/`POST
  http://localhost:5005/tts/override` (body `{"provider": "kokoro"}` or
  `{"provider": null}` to clear), mainly useful for debugging.

Live GPU/CPU hotswap (parking S1-mini's weights in system RAM)
- Switching to Kokoro during gaming only changes *routing* — by itself it
  does not free the ~4.9-5.1GB of VRAM S1-mini's weights hold while loaded,
  since the fish-speech process keeps them GPU-resident regardless of which
  provider is actually answering requests.
- To actually free that VRAM for the game, fish-speech's server exposes
  `POST /admin/device?target=cpu` (park weights in system RAM) and
  `POST /admin/device?target=cuda` (move them back). This moves the
  already-loaded PyTorch tensors between devices in place — no reload from
  disk — and blocks until the move is applied.
- Implementation lives in the (locally pinned, see above) fish-speech
  submodule: `fish_speech/models/text2semantic/inference.py` adds a
  `DeviceSwapRequest` sent through the same single-worker queue that
  serializes real generation requests, so a swap can never land mid-request.
  `tools/server/model_manager.py`'s `swap_device()` drives it (llama model
  via the queue, decoder model directly, both behind a lock) and
  `tools/server/views.py` exposes the route. Because this patches
  third-party vendored code, re-applying it is needed if the submodule pin
  ever moves.
- Cost (measured 2026-09-29, #807): the Fish process goes from ~2.2GB to
  ~5.7GB of host RAM while parked (+3.4GB) and back to ~2.3GB after
  unparking; VRAM drops to ~0.4GB above idle. Each move takes ~1s. The first
  reply after unparking takes ~9s while CUDA graphs re-record; later ones are
  normal. `tools/fish_speech_native_server.py` makes the parked copies numpy
  buffers (torch's own CPU allocator on Windows never gives large freed
  blocks back, which used to leave ~1.6GB behind per park) and drops the
  ~0.9GB of KV caches instead of parking them.
- Wired into the automatic gaming switch: `synthesizeReply` in
  `node-bot/server.js` calls `swapFishDevice("cpu")` while a watched game
  runs and `"cuda"` once it closes.
