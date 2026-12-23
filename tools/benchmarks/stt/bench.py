"""Offline STT evaluation. No audio or transcript fields in reports."""
import argparse
from collections import Counter, defaultdict
import csv
import json
import math
from pathlib import Path
import platform
import sys
import wave

from backends import WHISPER, BASE, Adapter, capability, digest, millis
from monitor import Monitor
from score import rates, score


def read(path):
    return json.loads(path.read_text("utf-8-sig"))


def dataset(path):
    data = read(path)
    if not data["revision"] or not data["clips"]:
        raise ValueError
    clips = []
    for item in data["clips"]:
        if not all(item[k] for k in ("scenario", "language", "split")):
            raise ValueError
        audio = (path.parent/item["audio"]).resolve()
        if digest(audio) != item["sha256"]:
            raise ValueError
        with wave.open(str(audio)) as f:
            if (f.getframerate(), f.getnchannels(), f.getsampwidth()) != (16000, 1, 2):
                raise ValueError
            duration = f.getnframes()/16
            if not duration or len(f.readframes(f.getnframes())) != f.getnframes()*2:
                raise ValueError
        score(item, item["reference"], item.get("timestamps_ms"))
        clips.append((audio, item, duration))
    return data["revision"], clips


def percentile(values, p):
    return sorted(values)[math.ceil(len(values)*p)-1] if values else None


def evaluate(args):
    cfg = read(args.lock) if args.lock else {}
    revision, clips = dataset(args.manifest)
    mode = capability(args.backend, cfg)
    if args.backend in WHISPER and mode in ("server", "cold-cli"):
        cfg = dict({"threads": 2, "language": "en", "threshold": .45, "beam": 5,
                    "temperature": 0, "reload": cfg["device"] == "cpu",
                    "profile": "override" if "prompt" in cfg else "base"}, **cfg)
        import hashlib
        cfg["prompt_sha256"] = hashlib.sha256(cfg.get("prompt", BASE).encode()).hexdigest()
    summary = dict(backend=args.backend, mode=mode, revision=revision,
                   manifest_sha256=digest(args.manifest), lock_sha256=digest(args.lock) if args.lock else None,
                   os=platform.platform(), cpu=platform.processor(), python=platform.python_version(),
                   workload=args.workload, repeats=args.repeats, warmups=args.warmups,
                   errors=0, ooms=0, load_ms=None, status="unsupported")
    for key in ("version", "precision", "device", "revision", "model_sha256", "exe_sha256",
                "threads", "language", "threshold", "beam", "temperature", "reload", "profile", "prompt_sha256"):
        summary["runtime_"+key] = cfg.get(key)
    rows = []
    groups = defaultdict(Counter)
    monitor = Monitor()
    if not mode.startswith("unsupported"):
        adapter = Adapter(args.backend, mode, cfg)
        summary["status"] = "synthetic" if mode == "synthetic" else "ok"
        try:
            if mode != "synthetic":
                monitor.start(cfg["device"] == "cuda")
            adapter.start()
            summary["load_ms"] = adapter.load_ms
            for i in range(-args.warmups, args.repeats):
                for index, (audio, item, duration) in enumerate(clips):
                    start = millis()
                    result = adapter.infer(audio, item)
                    elapsed = millis()-start
                    adapter.reset()
                    if i < 0:
                        continue
                    if not isinstance(result["text"], str):
                        raise ValueError
                    row = dict(clip=index, repeat=i+1, audio_ms=duration,
                               latency_ms=elapsed, rtf=elapsed/duration,
                               ttfp_ms=result.get("ttfp_ms"),
                               eos_to_final_ms=result.get("eos_to_final_ms", elapsed),
                               model_load_ms=result.get("load_ms"))
                    row.update({k:item[k] for k in ("language", "scenario", "split")})
                    for stage in ("text", "cleaned"):
                        if stage not in result:
                            continue
                        counts = score(item, result[stage],
                                       result.get("timestamps_ms") if stage == "text" else None)
                        for group in ("all", "split="+item["split"], "language="+item["language"],
                                      "scenario="+item["scenario"]):
                            groups[stage, group].update(counts)
                        row.update({stage+"_"+k:v for k,v in rates(counts).items()})
                    rows.append(row)
        except Exception as exc:
            summary.update(status="error", errors=1, ooms=int(isinstance(exc, MemoryError)),
                           failure=type(exc).__name__)
        finally:
            adapter.close()
            monitor.close()
    summary.update(monitor.data)
    summary["samples"] = len(rows)
    for key in ("latency_ms", "rtf", "ttfp_ms", "eos_to_final_ms", "model_load_ms"):
        values = [r[key] for r in rows if r[key] is not None]
        for p in (50, 95):
            summary[f"p{p}_{key}"] = percentile(values, p/100)
    scores = [dict(stage=s, group=g, **rates(c), counts=dict(c)) for (s,g), c in groups.items()]
    for s in ("text", "cleaned"):
        summary.update({s+"_"+k:v for k,v in rates(groups[s,"all"]).items()})
    out = args.out
    out.mkdir(parents=True, exist_ok=False)
    (out/"results.json").write_text(json.dumps(dict(summary=summary, scores=scores, rows=rows),
                                               indent=2, allow_nan=False), encoding="utf8")
    for name, records in [("summary", [summary]), ("samples", rows)]:
        with (out/(name+".csv")).open("w", newline="", encoding="utf8") as f:
            writer = csv.DictWriter(f, fieldnames=list(dict.fromkeys(k for r in records for k in r)) or ["clip"])
            writer.writeheader()
            writer.writerows(records)
    (out/"summary.md").write_text("# STT benchmark\n\nMetric | Value\n---|---\n"+
        "".join(f"{k} | {v if v is not None else 'N/A'}\n" for k,v in summary.items()), encoding="utf8")
    return int(summary["status"] == "error")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--backend", default="fixture")
    parser.add_argument("--lock", type=Path)
    parser.add_argument("--workload", default="isolated")
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--warmups", type=int, default=1)
    args = parser.parse_args()
    if args.repeats < 1 or args.warmups < 0:
        parser.error("invalid run count")
    try:
        sys.exit(evaluate(args))
    except (OSError, KeyError, TypeError, ValueError, wave.Error, EOFError):
        parser.error("invalid manifest, runtime lock, audio or output path")
