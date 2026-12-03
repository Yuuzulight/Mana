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

Default backends keep every existing proven fast path active until live idle-GPU head-to-head benchmarking proves otherwise:

| Provider | Adapter | Env Variable | Default (`auto` / unset) | Opt-in `fast_tts` / Other Values |
|---|---|---|---|---|
| CosyVoice3 (`cosyvoice3`) | `tools/fast_tts/cosyvoice.py` | `COSYVOICE3_TTS_FAST_BACKEND` | `fast_tts` | `fast_tts`, `eager` |
| Qwen3-TTS (`qwen3tts`) | `tools/fast_tts/qwen3.py` | `QWEN3_TTS_FAST_BACKEND` | `faster_qwen3_tts` | `faster_qwen3_tts`, `fast_tts`, `eager` |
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
