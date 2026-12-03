"""#1474: Unified cross-provider benchmark comparing CosyVoice3, Qwen3-TTS, and Fish Speech S1-mini.

Measures startup_s, ttfa_s, rtf, total_s, audio_s, vram_resident_mb, and vram_peak_mb
in isolated per-venv subprocesses using identical prompt lines and the verified Mitsuki
reference clip (`tts-service/references/gpt-sovits-mitsuki.wav`).

CPU-safe inspection modes:
    python tools/benchmarks/bench_fast_tts.py --dry-run
    python tools/benchmarks/bench_fast_tts.py --format-table results.json
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import io
import json
import os
import subprocess
import sys
import time
from typing import Any

HERE = os.path.dirname(os.path.abspath(__file__))
TOOLS_DIR = os.path.realpath(os.path.join(HERE, ".."))
REPO_ROOT = os.path.realpath(os.path.join(TOOLS_DIR, ".."))
DEFAULT_RESULTS_PATH = os.path.join(HERE, "results", "fast-tts-benchmark.json")
DEFAULT_REF_AUDIO = os.path.join(REPO_ROOT, "tts-service", "references", "gpt-sovits-mitsuki.wav")
DEFAULT_REF_TEXT = (
    "In a quiet village where the sky brushes the fields in hues of gold, "
    "young Mia discovered a map leading to forgotten treasures."
)
FORBIDDEN_REF_BASENAMES = frozenset({"gpt-sovits-alice.wav"})

BENCHMARK_LINES = (
    "Good morning! I made some tea, and I was thinking we could sit by the window.",
    "Let me check that diff carefully before we push anything to the branch.",
    "Even when a long sentence wraps across multiple clauses with pauses and numbers like 42, the voice should stay natural.",
)

WATCHED_GAME_PROCESSES = frozenset({
    "ffxiv_dx11.exe",
    "ffxiv.exe",
    "eldenring.exe",
    "cyberpunk2077.exe",
    "monsterhunterwilds.exe",
    "genshinimpact.exe",
    "starrail.exe",
    "zenlesszonezero.exe",
    "valorant-win64-shipping.exe",
})

BENCHMARK_TARGETS: tuple[tuple[str, str], ...] = (
    ("cosyvoice3", "eager"),
    ("cosyvoice3", "fast_tts"),
    ("qwen3tts", "faster_qwen3_tts"),
    ("qwen3tts", "fast_tts"),
    ("fish", "compile"),
    ("fish", "fast_tts"),
)

_VENV_CANDIDATES: dict[str, tuple[str, ...]] = {
    "cosyvoice3": (
        os.path.join("cosyvoice", ".venv", "Scripts", "python.exe"),
        os.path.join("cosyvoice", "env", "python.exe"),
    ),
    "qwen3tts": (
        os.path.join("qwen3-tts", ".venv", "Scripts", "python.exe"),
    ),
    "fish": (
        os.path.join("fish-speech", ".venv-native", "Scripts", "python.exe"),
    ),
}


def resolve_provider_python(provider: str, tools_dir: str = TOOLS_DIR) -> str | None:
    """Return the validated Python executable path for `provider`, or None if missing."""
    candidates = _VENV_CANDIDATES.get(provider)
    if not candidates:
        raise ValueError(f"Unknown benchmark provider: {provider!r}")
    base = os.path.realpath(tools_dir)
    for rel in candidates:
        candidate = os.path.realpath(os.path.join(base, rel))
        if not candidate.startswith(base + os.sep):
            continue
        if os.path.isfile(candidate):
            return candidate
    return None


def validate_ref_audio(ref_audio: str, require_exists: bool = False) -> str:
    """Validate reference audio path and forbid known-bad Mitsuki/Alice traps."""
    resolved = os.path.realpath(ref_audio)
    base = os.path.basename(resolved).lower()
    if base in FORBIDDEN_REF_BASENAMES:
        raise ValueError(f"Refusing known-hanging reference clip {base!r}; use gpt-sovits-mitsuki.wav")
    if require_exists and not os.path.isfile(resolved):
        raise FileNotFoundError(f"Reference audio not found: {resolved}")
    return resolved


def parse_gpu_memory_csv(stdout: str) -> list[tuple[int, int]]:
    """Parse `nvidia-smi --query-gpu=memory.used,memory.total --format=csv,noheader,nounits` output."""
    gpus: list[tuple[int, int]] = []
    for line in (stdout or "").splitlines():
        parts = [p.strip() for p in line.split(",")]
        if len(parts) >= 2 and parts[0].isdigit() and parts[1].isdigit():
            gpus.append((int(parts[0]), int(parts[1])))
    return gpus


def parse_compute_apps_csv(stdout: str) -> list[tuple[str, int]]:
    """Parse `nvidia-smi --query-compute-apps=process_name,used_memory --format=csv,noheader,nounits` output."""
    apps: list[tuple[str, int]] = []
    for line in (stdout or "").splitlines():
        parts = [p.strip() for p in line.split(",")]
        if len(parts) >= 2:
            name = os.path.basename(parts[0]).lower()
            mem = int(parts[1]) if parts[1].isdigit() else 0
            if name:
                apps.append((name, mem))
    return apps


def detect_contended_processes(process_names: list[str], watched: frozenset[str] = WATCHED_GAME_PROCESSES) -> list[str]:
    """Return sorted watched game process names found in `process_names`."""
    found = {os.path.basename(p).strip().lower() for p in process_names if p} & watched
    return sorted(found)


def evaluate_gpu_contention(
    gpus: list[tuple[int, int]],
    compute_apps: list[tuple[str, int]],
    tasklist_names: list[str],
    max_used_mb: int = 2048,
    max_used_ratio: float = 0.20,
) -> tuple[bool, list[str]]:
    """Evaluate whether the GPU is contended by active games or high VRAM usage."""
    reasons: list[str] = []
    games = detect_contended_processes(tasklist_names + [name for name, _ in compute_apps])
    if games:
        reasons.append(f"active watched game process(es): {', '.join(games)}")
    for idx, (used_mb, total_mb) in enumerate(gpus):
        ratio = (used_mb / total_mb) if total_mb > 0 else 0.0
        if used_mb > max_used_mb or ratio > max_used_ratio:
            reasons.append(
                f"GPU {idx} VRAM already in use ({used_mb} MB / {total_mb} MB = {ratio * 100:.1f}%)"
            )
    return bool(reasons), reasons


def _run_cmd_stdout(args: list[str], timeout: float = 5.0) -> str:
    try:
        proc = subprocess.run(
            args,
            capture_output=True,
            text=True,
            timeout=timeout,
            shell=False,
            check=False,
        )
        return proc.stdout if proc.returncode == 0 else ""
    except Exception:
        return ""


def check_gpu_contention(max_used_mb: int = 2048, max_used_ratio: float = 0.20) -> tuple[bool, list[str]]:
    """Query nvidia-smi and OS process list to guard against running live benchmarks during gaming."""
    mem_out = _run_cmd_stdout([
        "nvidia-smi",
        "--query-gpu=memory.used,memory.total",
        "--format=csv,noheader,nounits",
    ])
    apps_out = _run_cmd_stdout([
        "nvidia-smi",
        "--query-compute-apps=process_name,used_memory",
        "--format=csv,noheader,nounits",
    ])
    task_names: list[str] = []
    if os.name == "nt":
        task_out = _run_cmd_stdout(["tasklist", "/FO", "CSV", "/NH"])
        for row in csv.reader(io.StringIO(task_out)):
            if row and row[0].strip():
                task_names.append(row[0].strip())
    return evaluate_gpu_contention(
        parse_gpu_memory_csv(mem_out),
        parse_compute_apps_csv(apps_out),
        task_names,
        max_used_mb=max_used_mb,
        max_used_ratio=max_used_ratio,
    )


def format_markdown_table(report: dict[str, Any]) -> str:
    """Render a Markdown comparison table from a benchmark report dictionary."""
    rows = report.get("results", [])
    lines = [
        "| Provider | Backend | Status | Startup (s) | TTFA (s) | Total (s) | Audio (s) | RTF | VRAM Resident (MB) | VRAM Peak (MB) |",
        "|---|---|---|---:|---:|---:|---:|---:|---:|---:|",
    ]

    def _fmt(val: Any, digits: int = 2) -> str:
        if val is None:
            return "-"
        if isinstance(val, (int, float)):
            return f"{val:.{digits}f}"
        return str(val)

    for entry in rows:
        lines.append(
            "| {provider} | {backend} | {status} | {startup} | {ttfa} | {total} | {audio} | {rtf} | {res} | {peak} |".format(
                provider=entry.get("provider", "-"),
                backend=entry.get("backend", "-"),
                status=entry.get("status", "-"),
                startup=_fmt(entry.get("startup_s")),
                ttfa=_fmt(entry.get("ttfa_s"), 3),
                total=_fmt(entry.get("total_s"), 3),
                audio=_fmt(entry.get("audio_s"), 2),
                rtf=_fmt(entry.get("rtf"), 3),
                res=_fmt(entry.get("vram_resident_mb"), 0),
                peak=_fmt(entry.get("vram_peak_mb"), 0),
            )
        )
    return "\n".join(lines)


def _summarize_samples(samples: list[dict[str, float]], startup_s: float, vram_res_mb: float, vram_peak_mb: float) -> dict[str, Any]:
    if not samples or any(sample["audio_s"] <= 0 for sample in samples):
        raise RuntimeError("Benchmark produced no audio for at least one prompt")
    total_s = sum(s["total_s"] for s in samples)
    audio_s = sum(s["audio_s"] for s in samples)
    ttfa_s = sum(s["ttfa_s"] for s in samples) / max(len(samples), 1)
    rtf = (total_s / audio_s) if audio_s > 0 else None
    return {
        "status": "ok",
        "startup_s": round(startup_s, 3),
        "ttfa_s": round(ttfa_s, 4),
        "total_s": round(total_s, 4),
        "audio_s": round(audio_s, 3),
        "rtf": round(rtf, 4) if rtf is not None else None,
        "vram_resident_mb": round(vram_res_mb, 1),
        "vram_peak_mb": round(vram_peak_mb, 1),
        "lines": samples,
    }


def _worker_cosyvoice3(backend: str, ref_audio: str, ref_text: str, lines: list[str]) -> dict[str, Any]:
    os.environ.setdefault("HF_HUB_OFFLINE", "1")
    os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
    cosy_dir = os.environ.get("COSYVOICE3_TTS_REPO_DIR") or os.path.join(TOOLS_DIR, "cosyvoice", "CosyVoice")
    model_dir = os.environ.get("COSYVOICE3_TTS_MODEL_DIR") or os.path.join(
        TOOLS_DIR, "cosyvoice", "models", "Fun-CosyVoice3-0.5B-2512"
    )
    sys.path[:0] = [cosy_dir, os.path.join(cosy_dir, "third_party", "Matcha-TTS"), TOOLS_DIR]
    sys.modules.setdefault("wetext", None)

    import torch
    from cosyvoice.cli.cosyvoice import AutoModel

    t0 = time.perf_counter()
    tts = AutoModel(model_dir=model_dir, fp16=True)
    if backend == "fast_tts":
        from fast_tts import cosyvoice as fast_cosyvoice

        fast_cosyvoice.enable(tts)
    prefix = "You are a helpful assistant.<|endofprompt|>"
    spk_id = "bench_mitsuki"
    tts.add_zero_shot_spk(prefix + ref_text, ref_audio, spk_id)
    # Warmup
    list(tts.inference_cross_lingual(prefix + "Ready.", ref_audio, zero_shot_spk_id=spk_id, stream=True))
    torch.cuda.synchronize()
    startup_s = time.perf_counter() - t0
    vram_res_mb = torch.cuda.memory_allocated() / (1024 * 1024)
    torch.cuda.reset_peak_memory_stats()

    samples = []
    for text in lines:
        t_start = time.perf_counter()
        ttfa_s = None
        total_samples = 0
        for chunk in tts.inference_cross_lingual(prefix + text, ref_audio, zero_shot_spk_id=spk_id, stream=True):
            if ttfa_s is None:
                torch.cuda.synchronize()
                ttfa_s = time.perf_counter() - t_start
            total_samples += chunk["tts_speech"].numel()
        torch.cuda.synchronize()
        total_s = time.perf_counter() - t_start
        audio_s = total_samples / float(tts.sample_rate)
        samples.append({
            "ttfa_s": round(ttfa_s if ttfa_s is not None else total_s, 4),
            "total_s": round(total_s, 4),
            "audio_s": round(audio_s, 3),
            "rtf": round(total_s / max(audio_s, 1e-6), 4),
        })
    vram_peak_mb = torch.cuda.max_memory_allocated() / (1024 * 1024)
    return _summarize_samples(samples, startup_s, vram_res_mb, vram_peak_mb)


def _worker_qwen3tts(backend: str, ref_audio: str, ref_text: str, lines: list[str]) -> dict[str, Any]:
    os.environ.setdefault("HF_HUB_OFFLINE", "1")
    os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
    sys.path.insert(0, TOOLS_DIR)
    import torch
    import qwen3tts_service as svc

    model_dir = os.environ.get("QWEN3_TTS_MODEL_DIR") or svc.MODEL_DIR
    svc.patch_rope_theta()
    t0 = time.perf_counter()
    if backend == "fast_tts":
        from qwen_tts import Qwen3TTSModel
        from fast_tts.qwen3 import enable as enable_fast_qwen3

        base_model = Qwen3TTSModel.from_pretrained(
            model_dir,
            device_map="cuda",
            torch_dtype=torch.bfloat16,
            attn_implementation="sdpa",
            local_files_only=True,
        )
        tts = enable_fast_qwen3(base_model, max_seq_len=svc.MAX_SEQ_LEN, device="cuda", dtype=torch.bfloat16)
        tts.warmup(prefill_len=100)
        if not tts.predictor_graph.step_graph.captured or tts.talker_decoder.graph is None:
            raise RuntimeError("Qwen3 fast_tts fell back to eager instead of capturing both CUDA graphs")
        stream_fn = tts.stream_voice_clone
    else:
        from faster_qwen3_tts import FasterQwen3TTS

        tts = FasterQwen3TTS.from_pretrained(model_dir, max_seq_len=svc.MAX_SEQ_LEN, local_files_only=True)
        tts.predictor_graph.do_sample = True
        tts.warmup(prefill_len=100)
        stream_fn = tts.generate_voice_clone_streaming

    # Warmup reference prompt encoding
    list(stream_fn(text="Ready.", language="english", ref_audio=ref_audio, ref_text=ref_text, xvec_only=False))
    torch.cuda.synchronize()
    startup_s = time.perf_counter() - t0
    vram_res_mb = torch.cuda.memory_allocated() / (1024 * 1024)
    torch.cuda.reset_peak_memory_stats()

    samples = []
    for text in lines:
        t_start = time.perf_counter()
        ttfa_s = None
        total_samples = 0
        sr = 24000
        for audio_chunk, chunk_sr, _ in stream_fn(
            text=text,
            language="english",
            ref_audio=ref_audio,
            ref_text=ref_text,
            xvec_only=False,
            non_streaming_mode=False,
            do_sample=True,
            temperature=0.6,
            top_k=30,
            top_p=0.9,
            repetition_penalty=1.08,
        ):
            sr = chunk_sr
            if ttfa_s is None:
                torch.cuda.synchronize()
                ttfa_s = time.perf_counter() - t_start
            total_samples += len(audio_chunk)
        torch.cuda.synchronize()
        total_s = time.perf_counter() - t_start
        audio_s = total_samples / float(sr)
        samples.append({
            "ttfa_s": round(ttfa_s if ttfa_s is not None else total_s, 4),
            "total_s": round(total_s, 4),
            "audio_s": round(audio_s, 3),
            "rtf": round(total_s / max(audio_s, 1e-6), 4),
        })
    vram_peak_mb = torch.cuda.max_memory_allocated() / (1024 * 1024)
    return _summarize_samples(samples, startup_s, vram_res_mb, vram_peak_mb)


def _worker_fish(backend: str, ref_audio: str, ref_text: str, lines: list[str]) -> dict[str, Any]:
    fish_dir = os.path.join(TOOLS_DIR, "fish-speech")
    sys.path[:0] = [fish_dir, TOOLS_DIR]

    import torch
    import torch._inductor.config as inductor_config

    inductor_config.use_static_cuda_launcher = False
    from fish_speech.inference_engine.reference_loader import ReferenceLoader
    from fish_speech.inference_engine.vq_manager import VQManager
    from fish_speech.models.dac import inference as dac_inference
    from fish_speech.models.text2semantic import inference as t2s_inference

    ckpt_dir = os.path.join(fish_dir, "checkpoints", "openaudio-s1-mini")
    t0 = time.perf_counter()
    with torch.device("cuda"):
        llama_model, decode_one_token = t2s_inference.init_model(
            ckpt_dir, "cuda", torch.bfloat16, compile=(backend == "compile")
        )
        llama_model.setup_caches(max_batch_size=1, max_seq_len=llama_model.config.max_seq_len, dtype=torch.bfloat16)
        decoder_model = dac_inference.load_model("modded_dac_vq", os.path.join(ckpt_dir, "codec.pth"), "cuda")

    if backend == "fast_tts":
        from fast_tts.fish import wrap_decode_one_token

        decode_one_token = wrap_decode_one_token(decode_one_token, device="cuda")

    # Encode Mitsuki reference once
    vq_manager = VQManager()
    vq_manager.decoder_model = decoder_model
    vq_manager.load_audio = ReferenceLoader().load_audio
    with torch.inference_mode():
        prompt_tokens = vq_manager.encode_reference(ref_audio, enable_reference_audio=True).cpu()

    @torch.inference_mode()
    def _run_once(text: str):
        t_start = time.perf_counter()
        codes_list = []
        for resp in t2s_inference.generate_long(
            model=llama_model,
            device="cuda",
            decode_one_token=decode_one_token,
            text=text,
            prompt_text=[ref_text],
            prompt_tokens=[prompt_tokens],
            temperature=0.7,
            top_p=0.7,
            repetition_penalty=1.1,
        ):
            if resp.action == "sample" and resp.codes is not None:
                codes_list.append(resp.codes)
        if not codes_list:
            raise RuntimeError("Fish Speech generated no codec frames")
        codes = torch.cat(codes_list, dim=1)
        wav = vq_manager.decode_vq_tokens(codes).cpu()
        torch.cuda.synchronize()
        total_s = time.perf_counter() - t_start
        sr = int(decoder_model.sample_rate)
        audio_s = wav.numel() / float(sr)
        return {"ttfa_s": round(total_s, 4), "total_s": round(total_s, 4), "audio_s": round(audio_s, 3), "rtf": round(total_s / max(audio_s, 1e-6), 4)}

    _run_once("Ready.")
    torch.cuda.synchronize()
    if backend == "fast_tts" and not decode_one_token.step_graph.captured:
        raise RuntimeError("Fish Speech fast_tts fell back to eager instead of capturing its CUDA graph")
    startup_s = time.perf_counter() - t0
    vram_res_mb = torch.cuda.memory_allocated() / (1024 * 1024)
    torch.cuda.reset_peak_memory_stats()

    samples = [_run_once(text) for text in lines]
    vram_peak_mb = torch.cuda.max_memory_allocated() / (1024 * 1024)
    return _summarize_samples(samples, startup_s, vram_res_mb, vram_peak_mb)


def run_worker(provider: str, backend: str, ref_audio: str, ref_text: str, lines: list[str]) -> dict[str, Any]:
    if (provider, backend) not in BENCHMARK_TARGETS:
        raise ValueError(f"Unsupported benchmark target {(provider, backend)!r}")
    ref_audio = validate_ref_audio(ref_audio, require_exists=True)
    if provider == "cosyvoice3":
        return _worker_cosyvoice3(backend, ref_audio, ref_text, lines)
    if provider == "qwen3tts":
        return _worker_qwen3tts(backend, ref_audio, ref_text, lines)
    return _worker_fish(backend, ref_audio, ref_text, lines)


def run_suite(
    targets: tuple[tuple[str, str], ...],
    ref_audio: str,
    ref_text: str,
    lines: list[str],
    dry_run: bool = False,
) -> dict[str, Any]:
    validated_ref = validate_ref_audio(ref_audio, require_exists=not dry_run)
    results: list[dict[str, Any]] = []
    script_path = os.path.realpath(__file__)

    for provider, backend in targets:
        py_exe = resolve_provider_python(provider)
        if dry_run:
            results.append({
                "provider": provider,
                "backend": backend,
                "status": "pending (dry-run)" if py_exe else "missing venv (dry-run)",
                "python": py_exe,
                "startup_s": None,
                "ttfa_s": None,
                "total_s": None,
                "audio_s": None,
                "rtf": None,
                "vram_resident_mb": None,
                "vram_peak_mb": None,
            })
            continue

        if py_exe is None:
            results.append({"provider": provider, "backend": backend, "status": "skipped (venv missing)"})
            continue

        cmd = [
            py_exe,
            script_path,
            "--worker",
            "--provider",
            provider,
            "--backend",
            backend,
            "--ref-audio",
            validated_ref,
            "--ref-text",
            ref_text,
        ]
        for line in lines:
            cmd.extend(["--line", line])
        cwd = os.path.join(TOOLS_DIR, "fish-speech") if provider == "fish" else REPO_ROOT
        print(f"Measuring {provider}/{backend}", file=sys.stderr, flush=True)
        proc = subprocess.run(cmd, cwd=cwd, capture_output=True, encoding="utf-8", errors="replace", shell=False, check=False)
        if proc.returncode != 0:
            results.append({
                "provider": provider,
                "backend": backend,
                "status": f"error (rc={proc.returncode})",
                "stderr": (proc.stderr or "")[-4000:],
            })
            continue
        payload = json.loads(proc.stdout.strip().splitlines()[-1])
        results.append({"provider": provider, "backend": backend, **payload})

    return {
        "generated_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "dry_run": dry_run,
        "ref_audio": os.path.basename(validated_ref),
        "lines": lines,
        "results": results,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Unified cross-provider TTS benchmark (#1474)")
    parser.add_argument("--dry-run", action="store_true", help="Validate plan and print pending table without touching GPU")
    parser.add_argument("--allow-contended", action="store_true", help="Allow live benchmark even if games/VRAM usage detected")
    parser.add_argument("--format-table", metavar="JSON", help="Render Markdown table from an existing benchmark JSON file")
    parser.add_argument("--output", default=DEFAULT_RESULTS_PATH, help="Output JSON path for live runs")
    parser.add_argument("--ref-audio", default=DEFAULT_REF_AUDIO)
    parser.add_argument("--ref-text", default=DEFAULT_REF_TEXT)
    parser.add_argument("--line", action="append", dest="lines", help="Benchmark text line (repeatable)")
    parser.add_argument("--worker", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--provider", choices=("cosyvoice3", "qwen3tts", "fish"))
    parser.add_argument("--backend")
    args = parser.parse_args(argv)

    if args.format_table:
        json_path = os.path.realpath(args.format_table)
        with open(json_path, "r", encoding="utf-8") as f:
            report = json.load(f)
        print(format_markdown_table(report))
        return 0

    lines = args.lines or list(BENCHMARK_LINES)

    if args.worker:
        if not args.provider or not args.backend:
            parser.error("--worker requires --provider and --backend")
        result = run_worker(args.provider, args.backend, args.ref_audio, args.ref_text, lines)
        print(json.dumps(result))
        return 0

    if not args.dry_run and not args.allow_contended:
        contended, reasons = check_gpu_contention()
        if contended:
            print(
                "Aborting live benchmark due to GPU contention (pass --allow-contended to override): "
                + "; ".join(reasons),
                file=sys.stderr,
            )
            return 2

    report = run_suite(BENCHMARK_TARGETS, args.ref_audio, args.ref_text, lines, dry_run=args.dry_run)
    print(format_markdown_table(report))

    if not args.dry_run:
        out_path = os.path.realpath(args.output)
        os.makedirs(os.path.dirname(out_path), exist_ok=True)
        with open(out_path, "w", encoding="utf-8") as f:
            json.dump(report, f, indent=2)
        print(f"\nSaved results to {out_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
