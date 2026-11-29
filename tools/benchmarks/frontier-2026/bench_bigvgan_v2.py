#!/usr/bin/env python3
"""
Wave 2 #68: BigVGAN v2 (nvidia/bigvgan_v2_24khz_100band_256x) Live RTX 5080 Vocoder Benchmark.
Reconstructs mel-spectrograms of Alice reference + synthesized EN/JA speech clips on CUDA,
measures peak VRAM delta, mel-to-wav latency/RTF, and Whisper large-v3-turbo WER/CER vs
locked Qwen3-TTS 0.6B native decoder.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf
import torch

BIGVGAN_DIR = Path(r"D:\cache\frontier-weights\bigvgan-v2")
WHISPER_CLI = Path(r"D:\Mana\tools\whisper-cuda\Release\whisper-cli.exe")
WHISPER_MODEL = Path(r"D:\Mana\tools\whisper\models\ggml-large-v3-turbo-q5_0.bin")
REF_AUDIO = r"D:\Mana\tts-service\references\alice-ref.wav"
REF_TEXT = "すっごく綺麗だね空気もひんやりして気持ちいいっていうか何それ私のこと全然信用してないじゃん最近種類でも出すもん"

PROMPTS = [
    {"id": "en1", "language": "english", "lang": "en", "text": "Good morning! All local tests passed and the GPU still has plenty of headroom."},
    {"id": "en2", "language": "english", "lang": "en", "text": "Wait a second, let me check that diff before we merge it into main."},
    {"id": "ja1", "language": "japanese", "lang": "ja", "text": "おはよう、お姉ちゃん。今日のビルドもテストも全部通ったよ。"},
    {"id": "ja2", "language": "japanese", "lang": "ja", "text": "ちょっと待ってね、今のコードをもう少しだけ確認してみるよ。"},
]


def sample_gpu_mb() -> dict[str, int]:
    out = subprocess.check_output(
        ["nvidia-smi", "--query-gpu=memory.used,memory.free,memory.total", "--format=csv,noheader,nounits"],
        text=True,
        timeout=5,
    ).strip().splitlines()[0]
    u, f, t = [int(x.strip()) for x in out.split(",")]
    return {"usedMiB": u, "freeMiB": f, "totalMiB": t}


def levenshtein(a: list[str], b: list[str]) -> int:
    m, n = len(a), len(b)
    dp = [[0] * (n + 1) for _ in range(m + 1)]
    for i in range(m + 1):
        dp[i][0] = i
    for j in range(n + 1):
        dp[0][j] = j
    for i in range(1, m + 1):
        for j in range(1, n + 1):
            cost = 0 if a[i - 1] == b[j - 1] else 1
            dp[i][j] = min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost)
    return dp[m][n]


def wer(ref: str, hyp: str) -> float:
    import re
    norm = lambda s: re.sub(r"[^a-z0-9\s']", " ", s.lower()).strip().split()
    r, h = norm(ref), norm(hyp)
    return round(levenshtein(r, h) / len(r), 4) if r else 0.0


def cer(ref: str, hyp: str) -> float:
    import re
    norm = lambda s: list(re.sub(r"[\s。、．，,.!！?？「」『』（）()\-\u3000]", "", s.lower()))
    r, h = norm(ref), norm(hyp)
    return round(levenshtein(r, h) / len(r), 4) if r else 0.0


def transcribe(wav_path: Path, lang: str) -> str:
    out = subprocess.check_output(
        [str(WHISPER_CLI), "-m", str(WHISPER_MODEL), "-l", lang, "-nt", "-f", str(wav_path)],
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=60,
    )
    lines = [l.strip() for l in out.splitlines() if l.strip() and not l.startswith("whisper_") and not l.startswith("system_info")]
    return " ".join(lines).strip()


def generate_source_clips(tmp_dir: Path) -> list[dict[str, Any]]:
    """Use Qwen3-TTS 0.6B service cleanly to obtain ground-truth 24 kHz source clips, then terminate it before loading BigVGAN v2."""
    env = {
        **os.environ,
        "QWEN3_TTS_URL": "http://127.0.0.1:15012",
        "QWEN3_TTS_MODEL_DIR": r"D:\Mana\tools\qwen3-tts\models\Qwen3-TTS-12Hz-0.6B-Base",
        "QWEN3_TTS_REF_AUDIO": REF_AUDIO,
        "QWEN3_TTS_REF_TEXT": REF_TEXT,
    }
    svc = Path(__file__).resolve().parents[2] / "qwen3tts_service.py"
    proc = subprocess.Popen([sys.executable, str(svc)], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    clips: list[dict[str, Any]] = []
    try:
        deadline = time.perf_counter() + 90
        while time.perf_counter() < deadline:
            if proc.poll() is not None:
                raise RuntimeError("qwen3tts_service exited early")
            try:
                with urllib.request.urlopen("http://127.0.0.1:15012/health", timeout=2) as r:
                    if r.status == 200:
                        break
            except Exception:
                time.sleep(0.3)
        for p in PROMPTS:
            req = urllib.request.Request(
                "http://127.0.0.1:15012/synthesize",
                data=json.dumps({"text": p["text"], "language": p["language"], "emotion": "happy"}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=60) as r:
                wav_bytes = r.read()
            out_wav = tmp_dir / f"src_{p['id']}.wav"
            out_wav.write_bytes(wav_bytes)
            clips.append({**p, "srcWav": out_wav})
    finally:
        proc.kill()
        subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True, check=False)
        time.sleep(2.0)
    return clips


def main() -> int:
    import types
    mpl = types.ModuleType("matplotlib")
    mpl.use = lambda *a, **kw: None
    plt = types.ModuleType("matplotlib.pyplot")
    for fn in ("figure", "imshow", "savefig", "close", "subplots"):
        setattr(plt, fn, lambda *a, **kw: None)
    sys.modules.setdefault("matplotlib", mpl)
    sys.modules.setdefault("matplotlib.pyplot", plt)
    sys.modules.setdefault("matplotlib.pylab", plt)
    sys.path.insert(0, str(BIGVGAN_DIR))
    import bigvgan  # type: ignore
    from env import AttrDict  # type: ignore
    from meldataset import get_mel_spectrogram  # type: ignore

    with tempfile.TemporaryDirectory(dir=r"D:\cache\tmp") as td:
        tmp_dir = Path(td)
        clips = generate_source_clips(tmp_dir)
        pre_gpu = sample_gpu_mb()
        torch.cuda.reset_peak_memory_stats()

        cfg_data = json.loads((BIGVGAN_DIR / "config.json").read_text(encoding="utf-8"))
        h = AttrDict(cfg_data)
        t_load = time.perf_counter()
        model = bigvgan.BigVGAN(h, use_cuda_kernel=False)
        ckpt = torch.load(BIGVGAN_DIR / "bigvgan_generator_3msteps.pt", map_location="cpu", weights_only=True)
        state = ckpt.get("generator", ckpt)
        model.load_state_dict(state)
        model.remove_weight_norm()
        model = model.eval().cuda()
        torch.cuda.synchronize()
        load_ms = round((time.perf_counter() - t_load) * 1000.0, 1)

        out_results = []
        for c in clips:
            audio_np, sr = sf.read(c["srcWav"], dtype="float32")
            wav_tensor = torch.from_numpy(audio_np).unsqueeze(0).cuda()
            mel = get_mel_spectrogram(wav_tensor, h)
            torch.cuda.synchronize()
            t0 = time.perf_counter()
            with torch.inference_mode():
                y_hat = model(mel)
            torch.cuda.synchronize()
            vocode_ms = round((time.perf_counter() - t0) * 1000.0, 1)

            recon_np = y_hat.squeeze().detach().cpu().numpy().astype(np.float32)
            dur_sec = round(len(recon_np) / sr, 3)
            recon_wav = tmp_dir / f"bv2_{c['id']}.wav"
            sf.write(recon_wav, recon_np, sr)
            hyp = transcribe(recon_wav, c["lang"])
            row = {
                "id": c["id"],
                "lang": c["lang"],
                "expectedText": c["text"],
                "transcript": hyp,
                "durationSec": dur_sec,
                "vocodeMs": vocode_ms,
                "vocodeRtf": round(vocode_ms / (dur_sec * 1000.0), 4) if dur_sec > 0 else None,
            }
            if c["lang"] == "en":
                row["wer"] = wer(c["text"], hyp)
            else:
                row["cer"] = cer(c["text"], hyp)
            out_results.append(row)

        peak_cuda_mb = round(torch.cuda.max_memory_allocated() / (1024 ** 2), 1)
        post_gpu = sample_gpu_mb()
        en_wers = [r["wer"] for r in out_results if "wer" in r]
        ja_cers = [r["cer"] for r in out_results if "cer" in r]
        report = {
            "item": 68,
            "model": "nvidia/bigvgan_v2_24khz_100band_256x",
            "ok": True,
            "loadMs": load_ms,
            "peakCudaAllocMiB": peak_cuda_mb,
            "preGpu": pre_gpu,
            "postGpu": post_gpu,
            "meanVocodeRtf": round(sum(r["vocodeRtf"] for r in out_results) / len(out_results), 4),
            "meanEnWer": round(sum(en_wers) / len(en_wers), 4),
            "meanJaCer": round(sum(ja_cers) / len(ja_cers), 4),
            "clips": out_results,
        }
        out_path = Path(__file__).resolve().parent / "results" / "live-bigvgan-v2-2026-11-29.json"
        out_path.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(json.dumps(report, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
