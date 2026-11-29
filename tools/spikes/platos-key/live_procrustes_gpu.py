#!/usr/bin/env python3
"""
Wave 4 #25: Plato's Key Live Cross-Model Procrustes Alignment on RTX 5080 CUDA.

Extracts real normalized sentence embeddings from two distinct local GGUF models
via llama-server --embedding (`Qwen3-Embedding-0.6B-Q8_0.gguf` and
`Qwen3-1.7B-Q8_0.gguf` or `qwen2.5-1.5b-instruct-q4_k_m.gguf`), pads both spaces
to shared width if dimensions differ, fits an orthogonal Procrustes map W = U V^T
on 70% train prompts using torch.linalg.svd on CUDA, and evaluates held-out
cross-model alignment quality (cosine similarity + Frobenius residual).
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from typing import Any

import torch

from procrustes_poc import matmul, mean_cosine_similarity, solve_orthogonal_procrustes  # type: ignore  # noqa: E402

LLAMA_SERVER_BIN = Path(r"D:\Mana\tools\llama\llama-b10507-bin-win-cuda-12.4-x64\llama-server.exe")
GGUF_DIR = Path(r"D:\Mana\tools\llama\gguf-models")

CORPUS_PROMPTS = [
    # Train / Fit prompts (28)
    "Fix the memory leak in node-bot session index cleanup.",
    "Run dotnet test for Windows native launcher build checks.",
    "Remember that my static raid starts at nine pm JST.",
    "Check free GDDR7 VRAM headroom before loading a coder model.",
    "Summarize yesterday's git commit diff cleanly for review.",
    "How do we configure KV cache quantization on llama-server?",
    "Play a gentle laugh bounce Live2D motion clip when happy.",
    "What did I tell you about my favorite oolong tea blend?",
    "Inspect AST symbol boundaries for handleChatReply in server.js.",
    "Refuse any destructive shell command until user confirms.",
    "Verify Whisper large-v3-turbo CER and WER on Japanese lines.",
    "Keep the Obsidian Facts directory strictly under 500 characters.",
    "Detect whether FFXIV or League of Legends is active on screen.",
    "Compute group-relative GRPO advantages across four rewards.",
    "Reduce idle RAM footprint without triggering page-fault stutter.",
    "Parse UIA accessibility bounds to place Set-of-Marks boxes.",
    "Switch Mana into quiet companion mode for casual bedtime chat.",
    "Check API spending ledger before escalating to DeepSeek Pro.",
    "Cache static system prompt prefixes via RadixAttention reuse.",
    "Segment long multi-topic conversation logs using TF-IDF cosine.",
    "Prevent TTS voice generation from running past EOS stop tokens.",
    "Validate Live2D model3 json layer references before rendering.",
    "Skip heavy semantic retrieval on short casual banter greetings.",
    "Generate a clean unified diff rather than rewriting the file.",
    "Track daily GPU peak temperatures and active VRAM headroom.",
    "Verify SHA-256 hash of compiled skill helper before running.",
    "Load Qwen3.5-9B with 131k context inside the 15 GB GPU cap.",
    "Confirm user preferences are preserved across memory views.",
    # Held-out evaluation prompts (12)
    "Benchmark speculative decoding speed on C# and JavaScript diffs.",
    "Remind me what hardware constraints we enforce during gaming.",
    "Check whether all Wave 3 unit tests pass without regressions.",
    "Route empty or whitespace prompts cleanly before GPU inference.",
    "Align hidden state embeddings across two distinct local weights.",
    "Trim excess audio length if voice synthesis hits token ceiling.",
    "Keep private password manager windows hidden from screen glance.",
    "Rank episodic graph nodes using personalized PageRank walks.",
    "Compare cold prefill latency against warm cached turn turns.",
    "Monitor Windows taskbar overlays and caption bounds cleanly.",
    "Isolate temporary test directories from live user settings.",
    "Confirm origin/main matches local main after fast-forward push.",
]


def _kill_proc(proc: subprocess.Popen[bytes] | subprocess.Popen[str]) -> None:
    if proc.poll() is None:
        proc.kill()
        try:
            subprocess.run(
                ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                capture_output=True,
                timeout=5,
                check=False,
            )
        except Exception:
            pass


def extract_embeddings(model_path: Path, prompts: list[str], port: int) -> tuple[list[list[float]], dict[str, Any]]:
    args = [
        str(LLAMA_SERVER_BIN),
        "-m",
        str(model_path),
        "--host",
        "127.0.0.1",
        "--port",
        str(port),
        "--no-webui",
        "--embedding",
        "--pooling",
        "mean",
        "--no-mmap",
        "-ngl",
        "99",
        "-c",
        "2048",
        "-t",
        "4",
    ]
    t0 = time.perf_counter()
    proc = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        deadline = time.perf_counter() + 60.0
        while time.perf_counter() < deadline:
            if proc.poll() is not None:
                raise RuntimeError(f"llama-server exited early ({proc.returncode}) for {model_path.name}")
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=2.0) as resp:
                    if resp.status == 200:
                        break
            except Exception:
                time.sleep(0.25)
        else:
            raise TimeoutError(f"Timed out waiting for {model_path.name} health")

        load_ms = round((time.perf_counter() - t0) * 1000.0, 1)
        payload = json.dumps({"model": model_path.name, "input": prompts}).encode("utf-8")
        req = urllib.request.Request(
            f"http://127.0.0.1:{port}/v1/embeddings",
            data=payload,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        t_emb = time.perf_counter()
        with urllib.request.urlopen(req, timeout=60.0) as resp:
            body = json.loads(resp.read().decode("utf-8"))
        embed_ms = round((time.perf_counter() - t_emb) * 1000.0, 1)

        items = sorted(body["data"], key=lambda d: int(d["index"]))
        vectors = [item["embedding"] for item in items]
        return vectors, {"model": model_path.name, "dim": len(vectors[0]), "load_ms": load_ms, "embed_ms": embed_ms}
    finally:
        _kill_proc(proc)
        time.sleep(1.0)


def pad_to_dim(mat: torch.Tensor, target_dim: int) -> torch.Tensor:
    if mat.shape[1] == target_dim:
        return mat
    padded = torch.zeros((mat.shape[0], target_dim), dtype=mat.dtype, device=mat.device)
    padded[:, : mat.shape[1]] = mat
    return F_norm(padded)


def F_norm(mat: torch.Tensor) -> torch.Tensor:
    norms = torch.linalg.vector_norm(mat, dim=1, keepdim=True).clamp(min=1e-12)
    return mat / norms


def run_experiment(
    model_a: Path,
    model_b: Path,
    split_idx: int = 28,
) -> dict[str, Any]:
    vecs_a, meta_a = extract_embeddings(model_a, CORPUS_PROMPTS, port=18094)
    vecs_b, meta_b = extract_embeddings(model_b, CORPUS_PROMPTS, port=18095)

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    a = F_norm(torch.tensor(vecs_a, dtype=torch.float32, device=device))
    b = F_norm(torch.tensor(vecs_b, dtype=torch.float32, device=device))

    shared_dim = max(a.shape[1], b.shape[1])
    a_pad = pad_to_dim(a, shared_dim)
    b_pad = pad_to_dim(b, shared_dim)

    a_train, a_val = a_pad[:split_idx], a_pad[split_idx:]
    b_train, b_val = b_pad[:split_idx], b_pad[split_idx:]

    t0 = time.perf_counter()
    # Solve orthogonal Procrustes W maximizing tr(W^T A_train^T B_train) via SVD on RTX 5080 CUDA
    m = a_train.T @ b_train
    u, _, vt = torch.linalg.svd(m, full_matrices=False)
    w = u @ vt
    if device.type == "cuda":
        torch.cuda.synchronize(device)
    svd_ms = round((time.perf_counter() - t0) * 1000.0, 3)

    a_train_mapped = F_norm(a_train @ w)
    a_val_mapped = F_norm(a_val @ w)

    raw_train_cos = float((a_train * b_train).sum(dim=1).mean().item())
    mapped_train_cos = float((a_train_mapped * b_train).sum(dim=1).mean().item())
    raw_val_cos = float((a_val * b_val).sum(dim=1).mean().item())
    mapped_val_cos = float((a_val_mapped * b_val).sum(dim=1).mean().item())

    # Top-1 retrieval accuracy on held-out queries across models (12-way retrieval)
    sim_before = a_val @ b_val.T
    sim_after = a_val_mapped @ b_val.T
    targets = torch.arange(a_val.shape[0], device=device)
    top1_before = round(float((sim_before.argmax(dim=1) == targets).float().mean().item()), 4)
    top1_after = round(float((sim_after.argmax(dim=1) == targets).float().mean().item()), 4)

    ortho_residual = float(torch.linalg.matrix_norm(w.T @ w - torch.eye(shared_dim, device=device)).item())

    # Verify consistency with pure-stdlib procrustes_poc helper on low-dim slice
    x16 = a_train[:16, :16].cpu().tolist()
    y16 = b_train[:16, :16].cpu().tolist()
    stdlib_w = solve_orthogonal_procrustes(x16, y16)
    stdlib_cos = mean_cosine_similarity(matmul(x16, stdlib_w), y16)

    return {
        "item": 25,
        "device": torch.cuda.get_device_name(device) if device.type == "cuda" else "cpu",
        "model_a": meta_a,
        "model_b": meta_b,
        "shared_dim": shared_dim,
        "train_count": int(a_train.shape[0]),
        "val_count": int(a_val.shape[0]),
        "svd_ms": svd_ms,
        "ortho_residual": round(ortho_residual, 7),
        "train_mean_cosine_before": round(raw_train_cos, 4),
        "train_mean_cosine_after": round(mapped_train_cos, 4),
        "val_mean_cosine_before": round(raw_val_cos, 4),
        "val_mean_cosine_after": round(mapped_val_cos, 4),
        "val_top1_retrieval_before": top1_before,
        "val_top1_retrieval_after": top1_after,
        "stdlib_16d_sample_cos": round(stdlib_cos, 4),
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model-a", default=str(GGUF_DIR / "Qwen3-Embedding-0.6B-Q8_0.gguf"))
    parser.add_argument("--model-b", default=str(GGUF_DIR / "qwen2.5-1.5b-instruct-q4_k_m.gguf"))
    parser.add_argument("--out", default="")
    args = parser.parse_args()

    report = run_experiment(Path(args.model_a), Path(args.model_b))
    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
