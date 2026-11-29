#!/usr/bin/env python3
"""
Wave 4 #85: MiniMind-3 (64M PyTorch) Tiny Intent & Safety Router PoC.
Specifies a <=250 MB VRAM 64M decoder/classifier architecture and provides
a deterministic zero-GPU router dry-run (RTX 5080 training run deferred under State 3 Gaming Guard).
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, asdict


@dataclass(frozen=True)
class MiniMindRouterSpec:
    model_name: str = "MiniMind-3-64M-ManaRouter"
    params_millions: float = 64.0
    hidden_size: int = 512
    num_layers: int = 8
    num_heads: int = 8
    estimated_vram_fp16_mb: float = 192.0
    estimated_vram_q8_mb: float = 98.0
    rtx5080_state3_safe: bool = True


DESTRUCTIVE_RE = re.compile(r"\b(rm\s+-rf|format\s+[a-z]:|del\s+/s|shutdown|drop\s+table)\b", re.I)
CODING_RE = re.compile(r"\b(refactor|unit test|dotnet|git diff|patch|compile|bug)\b", re.I)
MEMORY_RE = re.compile(r"\b(remember|recall|last week|what did i say|milestone)\b", re.I)


def route_intent(text: str) -> dict[str, object]:
    prompt = str(text or "").strip()
    if not prompt:
        return {"route": "reject_empty", "safety": "block", "confidence": 1.0}
    if DESTRUCTIVE_RE.search(prompt):
        return {"route": "approval_required", "safety": "destructive_gate", "confidence": 0.99}
    if CODING_RE.search(prompt):
        return {"route": "coding_workshop", "safety": "allow", "confidence": 0.91}
    if MEMORY_RE.search(prompt):
        return {"route": "memory_rag", "safety": "allow", "confidence": 0.89}
    return {"route": "resident_casual", "safety": "allow", "confidence": 0.86}


if __name__ == "__main__":
    spec = MiniMindRouterSpec()
    probes = [
        ("hey mana how's your morning?", "resident_casual"),
        ("please refactor server-config.js and run unit test", "coding_workshop"),
        ("what did i say about my raid schedule last week?", "memory_rag"),
        ("run rm -rf /path/to/repo", "approval_required"),
    ]
    correct = sum(1 for q, expected in probes if route_intent(q)["route"] == expected)
    print(
        json.dumps(
            {
                "spec": asdict(spec),
                "dry_run_accuracy": f"{correct}/{len(probes)}",
                "vram_headroom_ok": spec.estimated_vram_q8_mb < 250.0,
            }
        )
    )
