#!/usr/bin/env python3
"""
Phase C (#33, #36, #40, #41): Live NF4 QLoRA Training + GGUF Export + RLVR Gate Verification.
Runs bounded real QLoRA fine-tuning on RTX 5080 CUDA using tools/lora-training/train_lora.py
into D:\\cache\\frontier-weights\\lora-run-companion (keeping repo adapters/ untouched), samples
peak VRAM & step loss, verifies GGUF output, and exercises rlvr_pipeline.py gating.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

import torch

REPO_ROOT = Path(__file__).resolve().parents[3]
LORA_TRAIN_SCRIPT = REPO_ROOT / "tools" / "lora-training" / "train_lora.py"
WORK_OUT_DIR = Path(r"D:\cache\frontier-weights\lora-run-companion")
GGUF_OUT = WORK_OUT_DIR / "mana-companion-test.gguf"

sys.path.insert(0, str(REPO_ROOT / "tools" / "lora-training"))
import rlvr_pipeline as rp  # noqa: E402


def sample_gpu_mb() -> dict[str, int]:
    out = subprocess.check_output(
        ["nvidia-smi", "--query-gpu=memory.used,memory.free,memory.total", "--format=csv,noheader,nounits"],
        text=True,
        timeout=5,
    ).strip().splitlines()[0]
    u, f, t = [int(x.strip()) for x in out.split(",")]
    return {"usedMiB": u, "freeMiB": f, "totalMiB": t}


def main() -> int:
    if rp.is_ffxiv_running():
        raise RuntimeError("Aborting QLoRA run: ffxiv_dx11.exe is active")
    if not torch.cuda.is_available():
        raise RuntimeError("CUDA not available in lora-training venv")

    WORK_OUT_DIR.mkdir(parents=True, exist_ok=True)
    if GGUF_OUT.exists():
        GGUF_OUT.unlink()

    pre_gpu = sample_gpu_mb()
    cmd = [
        sys.executable,
        str(LORA_TRAIN_SCRIPT),
        "--mode", "companion",
        "--base-model", "Qwen/Qwen2.5-0.5B-Instruct",
        "--epochs", "1",
        "--batch-size", "4",
        "--gradient-accumulation-steps", "4",
        "--max-seq-length", "384",
        "--output-dir", str(WORK_OUT_DIR),
        "--gguf-output", str(GGUF_OUT),
    ]
    env = {
        **os.environ,
        "HF_HOME": r"D:\cache\huggingface",
        "HF_HUB_OFFLINE": "1",
        "TRANSFORMERS_OFFLINE": "1",
        "TEMP": r"D:\cache\tmp",
        "TMP": r"D:\cache\tmp",
    }

    print(f"[QLORA] Launching: {' '.join(cmd)}", flush=True)
    t0 = time.perf_counter()
    proc = subprocess.Popen(cmd, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace")
    lines: list[str] = []
    peak_used_mib = pre_gpu["usedMiB"]
    min_free_mib = pre_gpu["freeMiB"]

    assert proc.stdout is not None
    while True:
        line = proc.stdout.readline()
        if line:
            lines.append(line.rstrip("\r\n"))
            if "Step " in line or "[Training]" in line or "[GGUF]" in line:
                print(line.rstrip("\r\n"), flush=True)
                g = sample_gpu_mb()
                peak_used_mib = max(peak_used_mib, g["usedMiB"])
                min_free_mib = min(min_free_mib, g["freeMiB"])
        elif proc.poll() is not None:
            break
    rc = proc.wait()
    elapsed_sec = round(time.perf_counter() - t0, 2)
    post_gpu = sample_gpu_mb()
    log_text = "\n".join(lines)
    if rc != 0:
        raise RuntimeError(f"train_lora.py exited {rc}:\n{log_text[-1500:]}")

    losses = [float(m.group(1)) for m in re.finditer(r"Loss:\s*([0-9.]+)", log_text)]
    vram_match = re.findall(r"VRAM:\s*([0-9.]+)\s*GB", log_text)
    trainable_match = re.search(r"trainable params:\s*([^\n]+)", log_text)
    retained_match = re.search(r"Retained\s+(\d+)\s+samples", log_text)
    gguf_size_kb = round(GGUF_OUT.stat().st_size / 1024.0, 1) if GGUF_OUT.exists() else 0.0

    # Verify PiHarnessAdapterRegistry promotion & GRPO advantage math on the produced artifact
    with tempfile.TemporaryDirectory(dir=r"D:\cache\tmp") as td:
        reg = rp.PiHarnessAdapterRegistry(Path(td) / "manifest.json")
        promo = reg.register_and_maybe_promote(
            task="companion",
            version="v1-rtx5080-nf4",
            adapter_path=str(GGUF_OUT),
            duetbench_pass_rate=0.95,
            regressions=0,
        )
        grpo = [round(x, 4) for x in rp.compute_grpo_advantages([0.0, 0.5, 1.0, 1.0])]

    report: dict[str, Any] = {
        "items": [33, 36, 40, 41],
        "ok": GGUF_OUT.exists() and gguf_size_kb > 0,
        "baseModel": "Qwen/Qwen2.5-0.5B-Instruct (4-bit NF4 QLoRA)",
        "device": torch.cuda.get_device_name(0),
        "trainableSummary": trainable_match.group(1).strip() if trainable_match else None,
        "retainedSamples": int(retained_match.group(1)) if retained_match else None,
        "loggedSteps": len(losses),
        "initialLoss": losses[0] if losses else None,
        "finalLoss": losses[-1] if losses else None,
        "elapsedSec": elapsed_sec,
        "reportedTorchAllocGbMax": max((float(v) for v in vram_match), default=None),
        "peakUsedMiB": peak_used_mib,
        "vramDeltaMiB": peak_used_mib - pre_gpu["usedMiB"],
        "minFreeMiB": min_free_mib,
        "postUsedMiB": post_gpu["usedMiB"],
        "ggufOutput": str(GGUF_OUT),
        "ggufSizeKb": gguf_size_kb,
        "rlvrRegistryPromotion": promo,
        "grpoSampleAdvantages": grpo,
    }
    out_path = Path(__file__).resolve().parent / "results" / "live-qlora-rlvr-2026-11-29.json"
    out_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, indent=2))
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
