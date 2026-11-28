# Wave 4 — Frontier Research-Horizon Feasibility Spikes & Readiness Triggers

**Program:** Mana Frontier Upgrade & Benchmark Program (Items `#20, #23–#27, #43, #44, #47, #48, #58, #60, #61, #63, #71`)  
**Target Host:** NVIDIA RTX 5080 (16,303 MiB GDDR7), Windows 11, Lexar PCIe 4.0 NVMe  
**Evaluated Date:** 2026-11-29  

---

## Horizon Matrix & Readiness Triggers

| # | Item | Architecture Fit | RTX 5080 16 GB Constraint | Verdict | Concrete Readiness / Activation Trigger |
|---:|---|---|---|---|---|
| 20 | **LittleBit (Sub-1-Bit XOR/Popcount CPU Kernels)** | CPU background inference beside BitNet (`#18/#19`) | Zero VRAM pressure (`0 MB` GPU); needs AVX-512/POPCNT kernel integration | `DEFERRED` | Adopt if `llama.cpp` merges upstream sub-1-bit XOR/popcount GGML kernels with >1.5x CPU tok/s over `Q4_0` |
| 23 | **Infini-attention** | Compressive recurrent memory at long ctx | Competes with Wave 3A Quest/DuoAttention (`435 MB` @ 131k); requires custom weights | `REJECTED` | Re-open only if a base Qwen-class GGUF natively trains compressive memory slots |
| 24 | **CPU-Bypass GPU Scheduler** | Kernel-bypass inference scheduling | Experimental OS driver coupling risks Win11 WDDM + FFXIV DirectX frame stability | `REJECTED` | Do not risk WDDM instability; keep standard CUDA streams + State 3 lock |
| 25 | **Plato's Key (Procrustes Hidden-State Key Swap)** | Cross-model KV/embedding alignment | Closed-form Procrustes verified at `< 1e-4` residual (`tools/spikes/platos-key/procrustes_poc.py`) | `BENCHMARKED` | Apply when transferring cached embeddings/adapters across `Qwen3.5-9B` -> next resident base |
| 26 | **Swarm Telepathy (SwaT)** | Shared latent communication across agents | High coupling with single-GPU local inference | `DEFERRED` | Revisit only if Mana spawns simultaneous local multi-LLM latent workers |
| 27 | **Cola DLM / Diffusion of Thoughts / SpikingBrain / Thermodynamic** | Non-autoregressive / neuromorphic paradigms | Ecosystem/GGUF tooling non-existent for RTX 5080 desktop chat | `REJECTED` | Long-horizon watch only; revisit on mature `llama.cpp` support |
| 43 | **Quiet-STaR** | Token-level internal thought supervision | Pre-training / heavy RL compute exceeds desktop 5080 | `DEFERRED` | Superseded locally by Wave 1B `#42` s1 Budget Forcing + Wave 3B `#41` GRPO distillation |
| 44 | **RLiD** | Representation-level distillation | Needs full teacher hidden-state dumps impractical over APIs | `DEFERRED` | Revisit only when distilling purely between two co-hosted local white-box models |
| 47 | **Weight-Space Brain Implants** | Direct weight surgery without gradient steps | Fragile under 4-bit GGUF quantization (`Q4_K_M`/`IQ4_XS`) | `REJECTED` | Incompatible with quantized GGUF runtime; use Wave 3B Pi Harness LoRAs (`#36`) |
| 48 | **SELFWRITE** | Self-modifying weights at inference time | Unbounded catastrophic forgetting risk & breaks immutable safety gates | `REJECTED` | Safety veto; use gated offline `dream-mode.js` SLEEP (`#59`) + `DuetBench-2` (`#34`) |
| 58 | **Memorilla** | Neural parameterized memory modules | Requires custom transformer architecture changes | `DEFERRED` | Superseded locally by HippoRAG (`#53`) + RAW-RAG (`#50`) + MemGPT (`#55`) |
| 60 | **Deletion Tuning** | Parameter-level unlearning edits | Cannot surgically patch `Q4_K_M` GGUF files cleanly | `DEFERRED` | Use bi-temporal soft invalidation in `memory-graph.js` + `acp-memory-store.js` |
| 61 | **Zero-Backprop / Evolutionary Tuning** | ES/forward-only parameter search | High variance / slow sample efficiency vs QLoRA (`tools/lora-training/train_lora.py`) | `REJECTED` | Keep gated 4-bit NF4 QLoRA + ReST-EM (`#40`) |
| 63 | **AtlasKV** | High-capacity external KV memory offloading | Explicitly requires **`>= 20 GB VRAM`** (blocked on 16 GB RTX 5080) | `DEFERRED` | **Hardware Trigger:** upgrade GPU to `>= 24 GB VRAM` |
| 71 | **Multimodal Native Speech-to-Speech Codecs** | End-to-end audio-in -> audio-out codecs | Currently lacks bilingual JA/EN/ZH cloning fidelity + exceeds `3.0 GB` State 1 cap alongside 9B LLM | `DEFERRED` | Re-benchmark only when a codec hits **WER <= 4.5%, CER <= 3.0%, TTFA <= 300 ms, VRAM <= 3.0 GB** against `Qwen3-TTS` |
