#!/usr/bin/env python3
"""
Wave 3B (#33 Terminal-RSI, #36 Pi Harness LoRA Adapters, #40 ReST-EM/RLVR,
#41 GRPO/DeepSeek-R1 Distillation) verifiable-reward training pipeline.

Strictly stdlib-only so deterministic gating, dataset curation, GRPO math, and
Pi Harness adapter registry transitions verify cleanly without live GPU loads.
"""

from __future__ import annotations

import json
import math
import subprocess
from dataclasses import dataclass, asdict
from pathlib import Path
from typing import Any


DUETBENCH_MIN_PASS_RATE = 0.925


def verify_trajectory(record: dict[str, Any]) -> dict[str, Any]:
    """Enforce deterministic RLVR / Terminal-RSI reward gate."""
    dotnet_ok = bool(record.get("dotnet_build_ok"))
    node_ok = bool(record.get("node_test_ok"))
    pass_rate = float(record.get("duetbench_pass_rate", 0.0))
    regressions = int(record.get("regressions", 1))
    reasons: list[str] = []
    if not dotnet_ok:
        reasons.append("dotnet_build_failed")
    if not node_ok:
        reasons.append("node_test_failed")
    if pass_rate < DUETBENCH_MIN_PASS_RATE:
        reasons.append(f"duetbench_below_{DUETBENCH_MIN_PASS_RATE}")
    if regressions != 0:
        reasons.append(f"regressions={regressions}")
    return {
        "verified": len(reasons) == 0,
        "reward": 1.0 if len(reasons) == 0 else 0.0,
        "reasons": reasons,
    }


def filter_rest_em_dataset(
    trajectories: list[dict[str, Any]],
    output_jsonl: str | Path,
) -> dict[str, Any]:
    """Keep only verified passing trajectories and write ChatML JSONL records."""
    out_path = Path(output_jsonl)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    kept = 0
    rejected = 0
    seen_prompts: set[str] = set()

    with out_path.open("w", encoding="utf-8") as fh:
        for item in trajectories:
            gate = verify_trajectory(item)
            if not gate["verified"]:
                rejected += 1
                continue
            prompt = str(item.get("prompt", "")).strip()
            completion = str(item.get("diff") or item.get("completion") or "").strip()
            if not prompt or not completion or prompt in seen_prompts:
                rejected += 1
                continue
            seen_prompts.add(prompt)
            row = {
                "messages": [
                    {"role": "system", "content": str(item.get("system", "You are Mana engineering assistant."))},
                    {"role": "user", "content": prompt},
                    {"role": "assistant", "content": completion},
                ],
                "task_type": str(item.get("task_type", "coding")),
                "reward": gate["reward"],
            }
            fh.write(json.dumps(row, ensure_ascii=False) + "\n")
            kept += 1

    return {"kept": kept, "rejected": rejected, "output": str(out_path)}


def compute_grpo_advantages(group_rewards: list[float]) -> list[float]:
    """Compute zero-mean, unit-variance group-relative GRPO advantages."""
    if not group_rewards:
        return []
    n = len(group_rewards)
    mean = sum(group_rewards) / n
    var = sum((r - mean) ** 2 for r in group_rewards) / n
    std = math.sqrt(var)
    if std < 1e-8:
        return [0.0 for _ in group_rewards]
    return [(r - mean) / (std + 1e-8) for r in group_rewards]


def is_ffxiv_running() -> bool:
    """Protect State 3 Gaming Guard: block GPU QLoRA training when FFXIV runs."""
    try:
        out = subprocess.check_output(
            ["tasklist", "/FI", "IMAGENAME eq ffxiv_dx11.exe", "/NH"],
            text=True,
            timeout=5,
        )
        return "ffxiv_dx11.exe" in out.lower()
    except Exception:
        return False


@dataclass
class AdapterEntry:
    task: str
    version: str
    path: str
    duetbench_pass_rate: float
    active: bool = False


class PiHarnessAdapterRegistry:
    """Manages task-specific Pi Harness LoRA adapters with regression gating & rollback."""

    VALID_TASKS = ("coding", "tool_use", "companion", "reasoning")

    def __init__(self, manifest_path: str | Path) -> None:
        self.manifest_path = Path(manifest_path)
        self.data: dict[str, Any] = {"adapters": {}, "history": []}
        if self.manifest_path.exists():
            self.data = json.loads(self.manifest_path.read_text(encoding="utf-8"))

    def _save(self) -> None:
        self.manifest_path.parent.mkdir(parents=True, exist_ok=True)
        self.manifest_path.write_text(json.dumps(self.data, indent=2) + "\n", encoding="utf-8")

    def register_and_maybe_promote(
        self,
        task: str,
        version: str,
        adapter_path: str,
        duetbench_pass_rate: float,
        regressions: int = 0,
    ) -> dict[str, Any]:
        if task not in self.VALID_TASKS:
            raise ValueError(f"Unsupported task adapter category: {task}")
        gate_ok = duetbench_pass_rate >= DUETBENCH_MIN_PASS_RATE and regressions == 0
        task_bucket = self.data["adapters"].setdefault(task, {"active": None, "versions": {}})
        previous = task_bucket.get("active")
        entry = AdapterEntry(
            task=task,
            version=version,
            path=adapter_path,
            duetbench_pass_rate=duetbench_pass_rate,
            active=gate_ok,
        )
        task_bucket["versions"][version] = asdict(entry)
        if gate_ok:
            if previous and previous in task_bucket["versions"]:
                task_bucket["versions"][previous]["active"] = False
            task_bucket["active"] = version
        self.data["history"].append(
            {
                "action": "promote" if gate_ok else "hold_regressed",
                "task": task,
                "version": version,
                "previous": previous,
                "duetbench_pass_rate": duetbench_pass_rate,
            }
        )
        self._save()
        return {"promoted": gate_ok, "active_version": task_bucket["active"], "previous": previous}

    def rollback(self, task: str, to_version: str) -> dict[str, Any]:
        task_bucket = self.data["adapters"].get(task)
        if not task_bucket or to_version not in task_bucket["versions"]:
            raise ValueError(f"Cannot rollback {task} to unknown version {to_version}")
        cur = task_bucket.get("active")
        if cur and cur in task_bucket["versions"]:
            task_bucket["versions"][cur]["active"] = False
        task_bucket["versions"][to_version]["active"] = True
        task_bucket["active"] = to_version
        self.data["history"].append({"action": "rollback", "task": task, "from": cur, "to": to_version})
        self._save()
        return {"ok": True, "active_version": to_version, "rolled_back_from": cur}
