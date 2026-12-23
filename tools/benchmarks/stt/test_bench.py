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
