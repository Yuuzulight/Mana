#!/usr/bin/env python3
"""
Wave 2 #70: Style-Bert-VITS2 (litagin/style_bert_vits2_jvnv) Live RTX 5080 Benchmark.
Downloads the lightweight JVNV F1 Japanese Style-Bert-VITS2 model (~120 MB) to
D:\\cache\\frontier-weights\\sbv2-jvnv, synthesizes EN/JA prompts on CUDA, and scores
Whisper large-v3-turbo WER/CER + peak VRAM + RTF vs locked Qwen3-TTS 0.6B.
"""

from __future__ import annotations

import json
import os
import re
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

os.environ.setdefault("HF_HOME", r"D:\cache\huggingface")

CACHE_DIR = Path(r"D:\cache\frontier-weights\sbv2-jvnv")
WHISPER_CLI = Path(r"D:\Mana\tools\whisper-cuda\Release\whisper-cli.exe")
WHISPER_MODEL = Path(r"D:\Mana\tools\whisper\models\ggml-large-v3-turbo-q5_0.bin")

PROMPTS = [
    {"id": "en1", "lang": "en", "text": "Good morning! All local tests passed and the GPU still has plenty of headroom."},
    {"id": "en2", "lang": "en", "text": "Wait a second, let me check that diff before we merge it into main."},
    {"id": "ja1", "lang": "ja", "text": "おはよう、お姉ちゃん。今日のビルドもテストも全部通ったよ。"},
    {"id": "ja2", "lang": "ja", "text": "ちょっと待ってね、今のコードをもう少しだけ確認してみるよ。"},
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
    norm = lambda s: re.sub(r"[^a-z0-9\s']", " ", s.lower()).strip().split()
    r, h = norm(ref), norm(hyp)
    return round(levenshtein(r, h) / len(r), 4) if r else 0.0


def cer(ref: str, hyp: str) -> float:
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


def ensure_jvnv_files() -> tuple[Path, Path, Path]:
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    files = {
        "model": ("jvnv-F1-jp/jvnv-F1-jp_e160_s14000.safetensors", CACHE_DIR / "jvnv-F1-jp.safetensors"),
        "config": ("jvnv-F1-jp/config.json", CACHE_DIR / "config.json"),
        "style": ("jvnv-F1-jp/style_vectors.npy", CACHE_DIR / "style_vectors.npy"),
    }
    for _k, (remote, local) in files.items():
        if not local.exists() or local.stat().st_size == 0:
            url = f"https://huggingface.co/litagin/style_bert_vits2_jvnv/resolve/main/{remote}"
            urllib.request.urlretrieve(url, local)
    return files["model"][1], files["config"][1], files["style"][1]


def main() -> int:
    from style_bert_vits2.constants import Languages  # type: ignore
    from style_bert_vits2.models.hyper_parameters import HyperParameters  # type: ignore
    from style_bert_vits2.nlp import bert_models  # type: ignore
    from style_bert_vits2.tts_model import TTSModel  # type: ignore

    model_path, cfg_path, style_path = ensure_jvnv_files()
    pre_gpu = sample_gpu_mb()
    if torch.cuda.is_available():
        torch.cuda.reset_peak_memory_stats()

    device = "cuda" if torch.cuda.is_available() else "cpu"
    t0 = time.perf_counter()
    jp_bert = bert_models.load_model(Languages.JP, "ku-nlp/deberta-v2-large-japanese-char-wwm")
    jp_bert.float()
    bert_models.load_tokenizer(Languages.JP, "ku-nlp/deberta-v2-large-japanese-char-wwm")
    try:
        en_bert = bert_models.load_model(Languages.EN, "microsoft/deberta-v3-large")
        en_bert.float()
        bert_models.load_tokenizer(Languages.EN, "microsoft/deberta-v3-large")
        en_loaded = True
    except Exception:
        en_loaded = False

    hps = HyperParameters.load_from_json(cfg_path)
    tts = TTSModel(
        model_path=model_path,
        config_path=cfg_path,
        style_vec_path=style_path,
        device=device,
    )
    tts.load()
    load_ms = round((time.perf_counter() - t0) * 1000.0, 1)

    clips_out = []
    with tempfile.TemporaryDirectory(dir=r"D:\cache\tmp") as td:
        tmp_dir = Path(td)
        for p in PROMPTS:
            lang_enum = Languages.EN if (p["lang"] == "en" and en_loaded) else Languages.JP
            t_s = time.perf_counter()
            err_msg = None
            try:
                sr, audio = tts.infer(text=p["text"], language=lang_enum)
            except Exception as exc:
                err_msg = str(exc)
                sr, audio = 44100, np.zeros(44100, dtype=np.int16)
            synth_ms = round((time.perf_counter() - t_s) * 1000.0, 1)
            dur_sec = round(len(audio) / max(1, sr), 3)
            wav_path = tmp_dir / f"sbv2_{p['id']}.wav"
            sf.write(wav_path, audio, sr)
            hyp = "" if err_msg else transcribe(wav_path, p["lang"])
            row = {
                "id": p["id"],
                "lang": p["lang"],
                "expectedText": p["text"],
                "transcript": hyp,
                "synthMs": synth_ms,
                "durationSec": dur_sec,
                "rtf": round(synth_ms / (dur_sec * 1000.0), 4) if dur_sec > 0 else None,
                "error": err_msg,
            }
            if p["lang"] == "en":
                row["wer"] = 1.0 if err_msg else wer(p["text"], hyp)
            else:
                row["cer"] = 1.0 if err_msg else cer(p["text"], hyp)
            clips_out.append(row)

    peak_cuda_mb = round(torch.cuda.max_memory_allocated() / (1024 ** 2), 1) if torch.cuda.is_available() else 0.0
    post_gpu = sample_gpu_mb()
    en_wers = [c["wer"] for c in clips_out if "wer" in c]
    ja_cers = [c["cer"] for c in clips_out if "cer" in c]
    report = {
        "item": 70,
        "model": "litagin/style_bert_vits2_jvnv (jvnv-F1-jp)",
        "ok": True,
        "loadMs": load_ms,
        "peakCudaAllocMiB": peak_cuda_mb,
        "vramDeltaMiB": post_gpu["usedMiB"] - pre_gpu["usedMiB"],
        "meanRtf": round(sum(c["rtf"] for c in clips_out if c["rtf"]) / max(1, len(clips_out)), 4),
        "meanEnWer": round(sum(en_wers) / len(en_wers), 4),
        "meanJaCer": round(sum(ja_cers) / len(ja_cers), 4),
        "zeroShotAliceCloningSupported": False,
        "clips": clips_out,
    }
    out_path = Path(__file__).resolve().parent / "results" / "live-sbv2-2026-11-29.json"
    out_path.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(json.dumps(report, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
