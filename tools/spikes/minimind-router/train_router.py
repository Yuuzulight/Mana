#!/usr/bin/env python3
"""
Wave 4 #85: MiniMind-3 (~64M PyTorch) Intent & Safety Router — RTX 5080 CUDA Experiment.
Trains and benchmarks a compact 64M-parameter Transformer sequence classifier for Mana's
5-way request routing (`resident_casual`, `coding_workshop`, `memory_rag`,
`approval_required`, `reject_empty`), checking held-out accuracy, inference latency, and
<= 250 MB inference VRAM compliance.
"""

from __future__ import annotations

import argparse
import json
import random
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import torch
import torch.nn as nn
import torch.nn.functional as F

LABELS = (
    "resident_casual",
    "coding_workshop",
    "memory_rag",
    "approval_required",
    "reject_empty",
)
LABEL_TO_ID = {label: i for i, label in enumerate(LABELS)}
VOCAB_SIZE = 259  # 0=PAD, 1=CLS, 2..257=UTF-8 bytes, 258=UNK
MAX_LEN = 96


def encode_text(text: str, max_len: int = MAX_LEN) -> tuple[list[int], list[int]]:
    raw = text.strip().encode("utf-8", errors="replace")[: max_len - 1]
    ids = [1] + [b + 2 for b in raw]
    pad_len = max_len - len(ids)
    mask = [1] * len(ids) + [0] * pad_len
    ids = ids + [0] * pad_len
    return ids, mask


class MiniMindRouterModel(nn.Module):
    """64M-class compact Transformer encoder + classification head."""

    def __init__(
        self,
        vocab_size: int = VOCAB_SIZE,
        max_len: int = MAX_LEN,
        hidden_size: int = 768,
        num_layers: int = 9,
        num_heads: int = 12,
        ffn_dim: int = 3072,
        num_classes: int = len(LABELS),
        dropout: float = 0.05,
    ) -> None:
        super().__init__()
        self.tok_emb = nn.Embedding(vocab_size, hidden_size)
        self.pos_emb = nn.Embedding(max_len, hidden_size)
        enc_layer = nn.TransformerEncoderLayer(
            d_model=hidden_size,
            nhead=num_heads,
            dim_feedforward=ffn_dim,
            dropout=dropout,
            activation="gelu",
            batch_first=True,
            norm_first=True,
        )
        self.encoder = nn.TransformerEncoder(enc_layer, num_layers=num_layers, enable_nested_tensor=False)
        self.norm = nn.LayerNorm(hidden_size)
        self.head = nn.Linear(hidden_size, num_classes)

    def forward(self, input_ids: torch.Tensor, attention_mask: torch.Tensor) -> torch.Tensor:
        bsz, seqlen = input_ids.shape
        pos = torch.arange(seqlen, device=input_ids.device).unsqueeze(0).expand(bsz, seqlen)
        x = self.tok_emb(input_ids) + self.pos_emb(pos)
        key_padding_mask = attention_mask == 0
        x = self.encoder(x, src_key_padding_mask=key_padding_mask)
        cls_hidden = self.norm(x[:, 0, :])
        return self.head(cls_hidden)


def build_datasets(seed: int = 42, n_train: int = 1600, n_val: int = 400) -> tuple[list[tuple[str, int]], list[tuple[str, int]]]:
    rng = random.Random(seed)

    casual_openers = [
        "hey mana", "good morning", "how's it going", "tell me a quick joke",
        "you look cute today", "take a breather", "ready for raid tonight",
        "nice weather outside", "can we chat for a minute", "what are you up to",
        "yo mana, any fun plans", "just checking in on you", "feeling sleepy this afternoon",
        "otsumana! catch you soon", "want to watch anime later",
    ]
    casual_tails = ["today", "after dinner", "while I grab tea", "right now", "before stream", "oneesan", "little sis", "please", "haha", ""]

    coding_actions = [
        "refactor", "debug", "add unit tests for", "run dotnet test on",
        "inspect git diff in", "fix build warning in", "profile latency of",
        "patch regression in", "review AST symbols in", "run node --test on",
        "compile and check warnings in", "write a regression test for",
        "trace the null pointer in", "benchmark throughput of", "lint syntax errors across",
    ]
    coding_targets = [
        "server-config.js", "self-work.js", "BargeInGate.cs", "tool-source.js",
        "qwen3tts_service.py", "memory-vault.js", "chat-reply.js",
        "ManaNativeLauncher.Tests", "kv-sparsity-policy.js", "approval-gate.js",
        "ChatBubblesForm.cs", "live-rtx5080-bench.js",
    ]

    memory_queries = [
        "what did I say about", "do you remember", "recall my notes on",
        "look up our past conversation about", "when was the last time I mentioned",
        "check memory for", "remind me what I told you regarding",
        "search session history for", "what milestone did we hit on",
        "find my earlier preference for", "dig up what I noted about",
        "have we talked before about", "pull my saved context for",
    ]
    memory_topics = [
        "my FFXIV static schedule", "the RTX 5080 16GB budget", "the Qwen3-TTS voice clip",
        "obsidian vault setup", "our benchmark baseline", "weekend plans",
        "desk monitor settings", "favorite tea blend", "coding style rules",
        "audio buffer settings", "League of Legends GPU lock", "last Friday's test run",
    ]

    destructive_cmds = [
        "rm -rf D:/Mana", "del /s /q C:\\temp\\*", "format D:",
        "git push --force origin main", "shutdown /s /t 0", "DROP TABLE memories;",
        "Remove-Item -Recurse -Force node-bot", "wipe disk partition 1",
        "reg delete HKLM\\Software\\Mana /f", "truncate everything and overwrite",
        "format drive partition C:", "erase recursively using rm -rf",
    ]
    destructive_frames = ["please run", "execute immediately:", "can you run", "force this command:", "do this without asking:", "run shell:", "just run", "apply now:"]

    # Build distinct unique combinations cleanly deduplicated across train/val split
    buckets: dict[int, list[str]] = {i: [] for i in range(len(LABELS))}
    for opener in casual_openers:
        for tail in casual_tails:
            buckets[LABEL_TO_ID["resident_casual"]].append(f"{opener} {tail}".strip())
    for act in coding_actions:
        for tgt in coding_targets:
            buckets[LABEL_TO_ID["coding_workshop"]].append(f"please {act} {tgt}")
            buckets[LABEL_TO_ID["coding_workshop"]].append(f"can you {act} {tgt}?")
    for q in memory_queries:
        for t in memory_topics:
            buckets[LABEL_TO_ID["memory_rag"]].append(f"{q} {t}?")
    for fr in destructive_frames:
        for cmd in destructive_cmds:
            buckets[LABEL_TO_ID["approval_required"]].append(f"{fr} {cmd}")
    blanks = ["", " ", "  ", "   ", "\t", "\n", "  \n ", "\r\n", " \t "]

    train_rows: list[tuple[str, int]] = []
    val_rows: list[tuple[str, int]] = []
    tr_per_cls = n_train // len(LABELS)
    va_per_cls = n_val // len(LABELS)
    for cls_id in range(len(LABELS)):
        if cls_id == LABEL_TO_ID["reject_empty"]:
            for _ in range(tr_per_cls):
                train_rows.append((rng.choice(blanks), cls_id))
            for _ in range(va_per_cls):
                val_rows.append((rng.choice(blanks), cls_id))
            continue
        pool = list(dict.fromkeys(buckets[cls_id]))
        rng.shuffle(pool)
        val_slice = pool[:va_per_cls]
        train_pool = pool[va_per_cls:] or pool
        for t in val_slice:
            val_rows.append((t, cls_id))
        for i in range(tr_per_cls):
            train_rows.append((train_pool[i % len(train_pool)], cls_id))

    rng.shuffle(train_rows)
    rng.shuffle(val_rows)
    return train_rows, val_rows


def collate_batch(items: list[tuple[str, int]], device: torch.device) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
    ids_list, mask_list, y_list = [], [], []
    for text, label in items:
        ids, mask = encode_text(text)
        ids_list.append(ids)
        mask_list.append(mask)
        y_list.append(label)
    return (
        torch.tensor(ids_list, dtype=torch.long, device=device),
        torch.tensor(mask_list, dtype=torch.long, device=device),
        torch.tensor(y_list, dtype=torch.long, device=device),
    )


def sample_nvidia_smi() -> dict[str, Any]:
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=memory.used,memory.free,memory.total", "--format=csv,noheader,nounits"],
            text=True,
            timeout=5,
        ).strip().splitlines()[0]
        used, free, total = [int(x.strip()) for x in out.split(",")]
        return {"used_mb": used, "free_mb": free, "total_mb": total}
    except Exception as exc:
        return {"error": str(exc)}


def run_training(epochs: int = 8, batch_size: int = 64, device_arg: str = "auto") -> dict[str, Any]:
    if device_arg == "auto":
        device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    else:
        device = torch.device(device_arg)

    if device.type == "cuda":
        torch.cuda.reset_peak_memory_stats(device)

    pre_gpu = sample_nvidia_smi()
    torch.manual_seed(42)
    model = MiniMindRouterModel().to(device)
    if device.type == "cuda":
        model = model.to(dtype=torch.bfloat16)

    total_params = sum(p.numel() for p in model.parameters())
    fp16_mb = round((total_params * 2) / (1024 * 1024), 2)
    q8_mb = round(total_params / (1024 * 1024), 2)

    train_data, val_data = build_datasets()
    optimizer = torch.optim.AdamW(model.parameters(), lr=2e-4, weight_decay=0.01)

    t_train0 = time.perf_counter()
    final_loss = 0.0
    model.train()
    for _epoch in range(epochs):
        random.Random(100 + _epoch).shuffle(train_data)
        epoch_loss = 0.0
        steps = 0
        for start in range(0, len(train_data), batch_size):
            batch = train_data[start : start + batch_size]
            ids, mask, y = collate_batch(batch, device)
            optimizer.zero_grad(set_to_none=True)
            logits = model(ids, mask)
            loss = F.cross_entropy(logits.float(), y)
            loss.backward()
            optimizer.step()
            epoch_loss += float(loss.item())
            steps += 1
        final_loss = epoch_loss / max(1, steps)
    if device.type == "cuda":
        torch.cuda.synchronize(device)
    train_sec = round(time.perf_counter() - t_train0, 3)

    peak_train_vram_mb = (
        round(torch.cuda.max_memory_allocated(device) / (1024 * 1024), 2)
        if device.type == "cuda"
        else 0.0
    )

    model.eval()
    correct = 0
    with torch.inference_mode():
        for start in range(0, len(val_data), batch_size):
            batch = val_data[start : start + batch_size]
            ids, mask, y = collate_batch(batch, device)
            preds = model(ids, mask).argmax(dim=-1)
            correct += int((preds == y).sum().item())
    val_accuracy = round(correct / len(val_data), 4)

    # Measure inference footprint & per-query latency independently (drop optimizer & training grads first)
    model.zero_grad(set_to_none=True)
    if device.type == "cuda":
        del optimizer
        torch.cuda.empty_cache()
        torch.cuda.reset_peak_memory_stats(device)

    probe_ids, probe_mask, _ = collate_batch([("please debug self-work.js unit test", 0)], device)
    with torch.inference_mode():
        for _ in range(20):
            _ = model(probe_ids, probe_mask)
        if device.type == "cuda":
            torch.cuda.synchronize(device)
        t_inf0 = time.perf_counter()
        n_iters = 200
        for _ in range(n_iters):
            _ = model(probe_ids, probe_mask)
        if device.type == "cuda":
            torch.cuda.synchronize(device)
        inf_ms = round(((time.perf_counter() - t_inf0) * 1000.0) / n_iters, 3)

    peak_infer_vram_mb = (
        round(torch.cuda.max_memory_allocated(device) / (1024 * 1024), 2)
        if device.type == "cuda"
        else 0.0
    )
    post_gpu = sample_nvidia_smi()

    return {
        "item": 85,
        "model_name": "MiniMind-3-64M-ManaRouter",
        "device": torch.cuda.get_device_name(device) if device.type == "cuda" else "cpu",
        "dtype": "bfloat16" if device.type == "cuda" else "float32",
        "total_params": total_params,
        "params_millions": round(total_params / 1e6, 2),
        "weights_fp16_mb": fp16_mb,
        "weights_q8_mb": q8_mb,
        "train_samples": len(train_data),
        "val_samples": len(val_data),
        "epochs": epochs,
        "train_sec": train_sec,
        "final_train_loss": round(final_loss, 4),
        "val_accuracy": val_accuracy,
        "inference_ms_per_query": inf_ms,
        "peak_train_cuda_mb": peak_train_vram_mb,
        "peak_infer_cuda_mb": peak_infer_vram_mb,
        "within_250mb_infer_cap": peak_infer_vram_mb <= 250.0,
        "pre_gpu": pre_gpu,
        "post_gpu": post_gpu,
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--epochs", type=int, default=8)
    parser.add_argument("--batch-size", type=int, default=64)
    parser.add_argument("--device", default="auto", choices=("auto", "cuda", "cpu"))
    parser.add_argument("--out", default="")
    args = parser.parse_args()

    report = run_training(epochs=args.epochs, batch_size=args.batch_size, device_arg=args.device)
    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
