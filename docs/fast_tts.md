# Universal `fast_tts` Runtime (`tools/fast_tts/`)

`tools/fast_tts/` is Mana's shared Windows-native fast inference layer for token-based TTS models (#1454, #1474). It extracts CUDA-graph capture, static KV caches, CPU sampling, and streaming chunking into reusable primitives so CosyVoice3, Qwen3-TTS, and Fish Speech (S1-mini) can share one runtime without depending on Linux-only engines such as vLLM.

## Architecture & Shared Primitives

| Module | Purpose |
|---|---|
| `tools/fast_tts/graph_cache.py` | `capture_lock`, `autocast_uncached`, shape-keyed LRU `CudaGraphCache`, and single-shape `StaticStepGraph` with automatic eager fallback on CPU or capture failure. |
| `tools/fast_tts/decoder.py` | `GraphDecoder` & `generate`: autoregressive decoder-only backbone on a fixed-size `StaticCache` (supporting both `transformers` 4.x and 5.x), optional `head=None` / `embed=None` (`step_embed`), attention mask tables, and 3D M-RoPE `position_ids`. |
| `tools/fast_tts/sampling.py` | `CpuSampler`: single-copy host sampling supporting nucleus (`top_k` / `top_p`), temperature, `eos` masking, `suppress_tokens`, `repetition_penalty` (full or windowed), greedy (`do_sample=False`), and CosyVoice RAS fallback (`win_size`, `tau_r`). |
| `tools/fast_tts/streaming.py` | Pure-NumPy / PyTorch-optional `StreamingChunker` (`first_chunk_tokens`, `chunk_tokens`, `left_context_tokens`, `right_context_tokens`), `align_chunk_prefix`, `crossfade_chunks`, and `bounded_sleep`. |
| `tools/fast_tts/flow_graph.py` | `GraphedEstimator` (built on `CudaGraphCache`) and `chunk_mask_without_sync` for CosyVoice flow/DiT denoising. |
| `tools/fast_tts/registry.py` | `PROVIDER_DEFAULTS` and `resolve_backend(provider, env)` backend toggle resolution. |

## Provider Adapters & Toggles

The default backends follow the idle-GPU measurements below.

| Provider | Adapter | Env Variable | Default (`auto` / unset) | Explicit Values |
|---|---|---|---|---|
| CosyVoice3 (`cosyvoice3`) | `tools/fast_tts/cosyvoice.py` | `COSYVOICE3_TTS_FAST_BACKEND` | `fast_tts` | `fast_tts`, `eager` |
| Qwen3-TTS (`qwen3tts`) | `tools/fast_tts/qwen3.py` | `QWEN3_TTS_FAST_BACKEND` | `fast_tts` | `fast_tts`, `faster_qwen3_tts`, `eager` |
| Fish Speech S1-mini (`fish`) | `tools/fast_tts/fish.py` | `FISH_TTS_FAST_BACKEND` | `compile` | `compile`, `fast_tts`, `eager` |

- **Qwen3-TTS (`fast_tts.qwen3`)**: Uses `GraphDecoder` (`head=None`, `transformers` 5.x `StaticCache`, padding-aware attention mask table, 3D `position_ids`), `StaticStepGraph` for the 15-codebook predictor loop, `CpuSampler` with `repetition_penalty` and suppressed token masking, and `StreamingChunker` via `stream_voice_clone` / `generate_voice_clone`. `tools/qwen3tts_service.py` reports the active `fast_backend` in `GET /health`.
- **Fish Speech S1-mini (`fast_tts.fish`)**: Wraps `decode_one_token_ar` in `StaticStepGraph` (`wrap_decode_one_token`, skipping `--compile` when `FISH_TTS_FAST_BACKEND=fast_tts` in `tools/fish_speech_native_server.py`) with automatic graph reset across `/admin/device` park/unpark cycles, plus `StreamingChunker` + `crossfade_chunks` (`stream_decode_codes`) for incremental DAC decoding.

## CPU-Only Self-Check (Zero GPU Touch)

All unit, adapter, service, and benchmark harness checks run safely on CPU with `CUDA_VISIBLE_DEVICES=""`:

```powershell
$env:CUDA_VISIBLE_DEVICES = ""
d:\Mana\tools\cosyvoice\env\python.exe tools\test_fast_tts.py
d:\Mana\tools\qwen3-tts\.venv\Scripts\python.exe tools\test_fast_tts.py
d:\Mana\tools\qwen3-tts\.venv\Scripts\python.exe tools\test_qwen3tts_service.py
d:\Mana\tools\cosyvoice\env\python.exe tools\test_cosyvoice3_service.py
d:\Mana\tools\qwen3-tts\.venv\Scripts\python.exe tools\benchmarks\bench_fast_tts.py --dry-run
```

## Idle-GPU Head-to-Head Benchmark (`bench_fast_tts.py`)

`tools/benchmarks/bench_fast_tts.py` runs each `(provider, backend)` pair in its own isolated venv subprocess against identical sentences and the verified Mitsuki reference clip (`tts-service/references/gpt-sovits-mitsuki.wav` — never `gpt-sovits-alice.wav`), measuring `startup_s`, `ttfa_s`, `total_s`, `audio_s`, `rtf`, `vram_resident_mb`, and `vram_peak_mb`.

Before launching live workers, the harness runs a built-in GPU contention guard (`nvidia-smi` + process check for active games such as `ffxiv_dx11.exe` or high pre-existing VRAM usage) and refuses to measure on a contended GPU unless `--allow-contended` is passed.

When the RTX 5080 is idle, run from the repository root:

```powershell
# 1. Verify target venvs and prompt plan without touching the GPU
python tools\benchmarks\bench_fast_tts.py --dry-run

# 2. Run the full idle-GPU comparison and write tools/benchmarks/results/fast-tts-benchmark.json
python tools\benchmarks\bench_fast_tts.py

# 3. Re-render the Markdown table from a saved JSON report
python tools\benchmarks\bench_fast_tts.py --format-table tools\benchmarks\results\fast-tts-benchmark.json
```

### RTX 5080 results (2026-12-04, Singapore time)

| Provider | Backend | Status | Startup (s) | TTFA (s) | Total (s) | Audio (s) | RTF | VRAM Resident (MB) | VRAM Peak (MB) |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|
| cosyvoice3 | eager | ok | 35.79 | 6.026 | 23.991 | 16.80 | 1.428 | 3313 | 4999 |
| cosyvoice3 | fast_tts | ok | 30.93 | 0.762 | 9.136 | 19.56 | 0.467 | 2430 | 2583 |
| qwen3tts | faster_qwen3_tts | ok | 27.10 | 0.425 | 5.721 | 16.64 | 0.344 | 4186 | 4586 |
| qwen3tts | fast_tts | ok | 23.46 | 0.297 | 5.524 | 16.88 | 0.327 | 4186 | 4577 |
| fish | compile | ok | 39.60 | 0.922 | 2.766 | 17.00 | 0.163 | 4398 | 5310 |
| fish | fast_tts | ok | 10.24 | 3.630 | 10.890 | 16.81 | 0.648 | 4414 | 5323 |

Startup includes model load and warm-up. TTFA is the mean time to first audio across three prompts. RTF is total synthesis time divided by total audio duration. VRAM measures PyTorch allocations in MiB after warm-up and at peak during synthesis. Both Fish backends use whole-utterance DAC decoding, so mean TTFA equals mean utterance synthesis time. The `compile` row used an existing Inductor disk cache. The [raw report](../tools/benchmarks/results/fast-tts-benchmark.json) includes per-prompt measurements.

CosyVoice3 and Qwen3-TTS use `fast_tts` by default. Fish Speech uses `compile`, which delivered first audio about 2.7 s sooner and ran at about one quarter of the `fast_tts` RTF after warm-up.

### Compiled Fish with shared streaming

`compile_streaming` keeps Fish's compiled one-token decoder and feeds accepted codec frames into the shared `StreamingChunker` while generation is running. The first waveform window uses 12 frames and 4 frames of right context. Subsequent windows use 64 frames by default and carry left context so adjacent waveform decodes can blend their overlapping samples. Mana's Windows native launcher uses these windows for conversational replies when local compiled Fish is selected. Use `--compare-fish-streaming` to include the configuration in the benchmark, and `--fish-stream-chunk-frames 32` to reproduce the two runs below.

Use `--fish-cache-root` with a new directory for the cold pass and reuse it for the warm pass. This gives each Fish backend its own Inductor disk cache. `--fish-artifacts` saves generated WAVs and compares streamed audio against a full decode of the exact same codec frames, outside the measured synthesis timings.

Both seven-configuration passes completed on the RTX 5080. The cache condition refers to Fish's Inductor disk cache. The metrics for each pass include three synthesis requests after model warm-up.

| Fish backend | Cold / warm startup (s) | Cold / warm first audio (s) | Cold / warm RTF | Warm resident / peak (MiB) |
|---|---:|---:|---:|---:|
| `compile` (default) | 358.27 / 45.99 | 1.001 / 1.007 | 0.168 / 0.169 | 4398 / 5326 |
| `fast_tts` CUDA graphs | 24.35 / 23.06 | 3.335 / 3.383 | 0.680 / 0.690 | 4414 / 5063 |
| `compile_streaming` | 346.36 / 37.88 | 0.301 / 0.310 | 0.378 / 0.223 | 4398 / 4652 |

The hybrid reached first audio about 69% sooner with a warm cache. A separate CPU/CUDA profile of the first prompt measured about 1.03 s in generation for `compile` and 1.08 s for `compile_streaming` after excluding waveform work. Windowing increased the number of DAC decodes from one to four and their total CPU wall time from 44 to 201 ms in that profile. The standalone `fast_tts` graph path spent 3.69 s in generation in the same profile. CUDA synchronization wall time includes waiting for GPU work.

The warm 32-frame streaming output preserved the exact sample count of its same-code full decode for all three prompts. The maximum chunk-boundary error was 0.00564 on the normalized PCM scale. Whisper large-v3-turbo transcribed all 49 words correctly in the compiled baseline, streamed output, and same-code full decodes. These checks measure intelligibility and waveform continuity. Listening quality was not evaluated.

A focused warm run increased the steady window from 32 to 64 frames. RTF improved from 0.209 to 0.196, with first audio at 0.303 and 0.306 s respectively. In both runs, each audio chunk arrived before the preceding audio would have finished playing on all three prompts. A separate warm run through the benchmark CLI confirmed 0.273 s to first audio, 0.179 RTF and 4822 MiB peak with the 64-frame window. The paired `compile` baseline measured 1.026 s, 0.173 RTF and 5326 MiB peak. The 64-frame run preserved sample counts and transcribed all 49 words correctly. `compile` remains the native service default because it finishes synthesis faster after warm-up.
