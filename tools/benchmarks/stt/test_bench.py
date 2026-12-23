import csv
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import wave

from backends import capability, digest, EXTERNAL, PARAKEET, WHISPER
from score import score, rates, tokens


class Metrics(unittest.TestCase):
    def test_unicode(self):
        self.assertEqual(tokens("ＭＡＮＡ, 你好！ カナ"), ["mana", "你", "好", "カ", "ナ"])

    def test_mixed(self):
        item = dict(reference="Mana, 你好", language="zh", code_switch=True, wake=["Mana"])
        m = rates(score(item, "mana 你"))
        self.assertEqual((m["raw_wer"], m["wer"], m["cer"], m["mixed_er"], m["wake"]),
                         (1, 1/3, 1/6, 1/3, 1))

    def test_recall(self):
        item = dict(reference="Mana Mana Arcana", language="en", names=["Mana", "Arcana"])
        self.assertEqual(rates(score(item, "Mana Arcanas"))["names"], 1/3)

    def test_silence(self):
        for text, expected in [("...", 0), ("hey", 1)]:
            self.assertEqual(rates(score(dict(reference=""), text))["silence_hallucination"], expected)

    def test_timing(self):
        item = dict(reference="日本", language="ja", timestamps_ms=[[20, 80]])
        self.assertIsNone(rates(score(item, "日"))["boundary_mae_ms"])
        m = rates(score(item, "日", [[10, 100]]))
        self.assertEqual((m["boundary_mae_ms"], m["cer"]), (15, .5))

    def test_capabilities(self):
        for name in (*EXTERNAL, *WHISPER, PARAKEET):
            self.assertTrue(capability(name, {}).startswith("unsupported"))


class Smoke(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        audio = self.root/"private.wav"
        with wave.open(str(audio), "wb") as f:
            f.setparams((1, 2, 16000, 0, "NONE", ""))
            f.writeframes(bytes(3200))
        clip = dict(audio=audio.name, sha256=digest(audio), reference="private",
                    scenario="command", language="en", split="test",
                    fixture=dict(text="secret", cleaned="private", ttfp_ms=17))
        self.manifest = self.root/"data.json"
        self.manifest.write_text(json.dumps(dict(revision="v1", clips=[clip])))

    def launch(self, *args):
        return subprocess.run([sys.executable, "-B", Path(__file__).with_name("bench.py"),
                               self.manifest, "--out", self.root/"run", *args], capture_output=True)

    def test_cli(self):
        result = self.launch()
        self.assertEqual(result.returncode, 0, result.stderr)
        out = self.root/"run"
        summary = json.loads((out/"results.json").read_text())["summary"]
        self.assertEqual(summary["text_wer"], 1)
        self.assertEqual(summary["cleaned_wer"], 0)
        self.assertEqual(summary["p95_ttfp_ms"], 17)
        self.assertEqual(len(list(csv.DictReader((out/"samples.csv").read_text().splitlines()))), 3)
        self.assertIn("synthetic", (out/"summary.md").read_text())
        self.assertIn("p50_latency_ms", (out/"summary.csv").read_text())
        for path in out.iterdir():
            self.assertNotRegex(path.read_text(), "private|secret")

    def test_unsupported(self):
        self.assertEqual(self.launch("--backend", EXTERNAL[0]).returncode, 0)
        summary = json.loads((self.root/"run/results.json").read_text())["summary"]
        self.assertEqual((summary["status"], summary["samples"]), ("unsupported", 0))

    def test_hash(self):
        (self.root/"private.wav").write_bytes(b"changed")
        self.assertEqual(self.launch().returncode, 2)
        self.assertFalse((self.root/"run").exists())

    def test_wrapper_timings_redacted(self):
        from argparse import Namespace
        from contextlib import redirect_stderr, redirect_stdout
        from io import StringIO
        from bench import evaluate

        data = json.loads(self.manifest.read_text())
        for key in ("ttfp_ms", "eos_to_final_ms", "load_ms"):
            for i, value in enumerate([True, False, -1, float("nan"), float("inf"), "LEAK", None]):
                with self.subTest(key=key, case=i):
                    data["clips"][0]["fixture"] = {"text": "private", key: value}
                    self.manifest.write_text(json.dumps(data))
                    out = self.root/f"{key}-{i}"
                    args = Namespace(lock=None, manifest=self.manifest, out=out, backend="fixture",
                                     workload="isolated", warmups=0, repeats=1)
                    log = StringIO()
                    with redirect_stderr(log), redirect_stdout(log):
                        self.assertEqual(evaluate(args), 1)
                    self.assertNotIn("LEAK", log.getvalue())
                    for path in out.iterdir():
                        self.assertNotIn("LEAK", path.read_text())
                    report = json.loads((out/"results.json").read_text())
                    self.assertEqual(report["rows"], [])
                    self.assertEqual(report["summary"]["status"], "error")

    def test_annotation_types(self):
        from bench import dataset
        data = json.loads(self.manifest.read_text())
        clip = dict(data["clips"][0], reference="a b")
        for key, value in [("code_switch", "false"), ("code_switch", 1), ("names", "ab"),
                           ("wake", "ab"), ("wake", [1]), ("names", None)]:
            with self.subTest(key=key, value=value):
                data["clips"] = [{**clip, key: value}]
                self.manifest.write_text(json.dumps(data))
                with self.assertRaises(ValueError):
                    dataset(self.manifest)

    def test_segment_validation(self):
        item = dict(reference="word", language="en")
        for bad in ([[0, 101]], [[-1, 10]], [[10, 9]], [[20, 30], [10, 15]],
                    [[0, 20], [19, 50]], [[True, 5]], [[0, float("nan")]], [[0]], ["01"]):
            with self.subTest(segments=bad):
                with self.assertRaises(ValueError):
                    score(dict(item, timestamps_ms=bad), "word", duration_ms=100)
                with self.assertRaises(ValueError):
                    score(item, "word", bad, duration_ms=100)
        times = [[0, 50], [50, 100]]
        valid = score(dict(item, timestamps_ms=times), "word", times, duration_ms=100)
        self.assertEqual(rates(valid)["boundary_mae_ms"], 0)

    def test_cli_out_of_range_segments(self):
        data = json.loads(self.manifest.read_text())
        clip = data["clips"][0]
        clip["timestamps_ms"] = [[0, 101]]
        self.manifest.write_text(json.dumps(data))
        self.assertEqual(self.launch().returncode, 2)
        del clip["timestamps_ms"]
        clip["fixture"]["timestamps_ms"] = [[0, 101]]
        self.manifest.write_text(json.dumps(data))
        self.assertEqual(self.launch().returncode, 1)
        self.assertEqual(json.loads((self.root/"run/results.json").read_text())["rows"], [])

    def test_partial_cleanup_pairs(self):
        data = json.loads(self.manifest.read_text())
        data["clips"].append(dict(data["clips"][0], scenario="other", fixture={"text": "private"}))
        self.manifest.write_text(json.dumps(data))
        self.assertEqual(self.launch().returncode, 0)
        report = json.loads((self.root/"run/results.json").read_text())
        s = report["summary"]
        self.assertEqual((s["samples"], s["paired_samples"], s["paired_coverage"]), (6, 3, .5))
        self.assertEqual((s["text_wer"], s["paired_text_wer"], s["paired_cleaned_wer"]), (.5, 1, 0))
        self.assertIsNone(s["cleaned_wer"])
        for cohort in report["scores"]:
            if cohort["group"] == "scenario=other":
                self.assertEqual(cohort["paired_coverage"], 0)
                self.assertEqual(cohort["stage"], "text")
            if cohort["group"] == "all" and cohort["stage"].startswith("paired_"):
                self.assertEqual(cohort["counts"]["wer_units"], 3)
