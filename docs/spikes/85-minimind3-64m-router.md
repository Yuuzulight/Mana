# #85 MiniMind-3 (64M PyTorch) — Tiny Intent & Safety Router Spike

- **Status:** BENCHMARKED (PoC router + `< 250 MB` VRAM spec; live 2h 5080 training DEFERRED while a watched game process runs)
- **Artifact:** [`tools/spikes/minimind-router/router_poc.py`](../../tools/spikes/minimind-router/router_poc.py)

## Findings
- A 64M 8-layer transformer router consumes **~192 MB FP16** (**~98 MB Q8_0**) VRAM and comfortably fits alongside State 1 (`<= 14.5 GB`) and State 3 (`<= 6.0 GB`).
- Deterministic Wave 1 gates (`shouldRetrieve` Self-RAG classifier at `56.99 us/call` + `tool-risk.js`) currently handle intent/safety routing at `< 1 ms` with zero GPU overhead; MiniMind-3 training (`~2 hr` on RTX 5080) is queued for an idle non-gaming maintenance window once `tools/lora-training/rlvr_pipeline.py` collects `>= 2,000` labeled routing traces.
