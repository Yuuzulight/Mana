import subprocess
import sys
from contextlib import redirect_stdout
import io
import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
from pathlib import Path
import tempfile
import threading
import unittest

import gguf_local as local


class LocalTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def bundle(self, kind, magic=b"GGUF"):
        folder = self.root / kind
        folder.mkdir()
        manifest = folder / "SHA256SUMS"
        with manifest.open("w") as stream:
            for name in local.FILES[kind]:
                content = magic + name.encode() + bytes(1048576)
                (folder / name).write_bytes(content)
                stream.write(hashlib.sha256(content).hexdigest() + "  " + name + "\n")
        return folder

    def test_register(self):
        for kind in local.FILES:
            folder = self.bundle(kind)
            args = ["register", kind, str(folder)]
            local.main(args)
            raw = (folder / "mana-profile.json").read_text()
            self.assertNotIn(self.root.name, raw)
            data = json.loads(raw)
            with redirect_stdout(io.StringIO()) as output:
                local.main(["profile", kind, str(folder)])
            self.assertEqual(json.loads(output.getvalue()), data)
            self.assertEqual(data["sha256"], local.verify(folder, kind))
            if kind == "vision":
                self.assertIn(local.FILES[kind][1], data["server_args"])
                self.assertEqual(data["env"]["MANA_WINDOWS_VLM_MODEL"], "mana-vl")
            else:
                self.assertEqual(data["env"]["LLAMA_MODEL"], local.FILES[kind][0])
            with self.assertRaises(FileExistsError):
                local.main(args)

    def test_manifest(self):
        folder = self.bundle("vision")
        manifest = folder / "SHA256SUMS"
        lines = manifest.read_text().splitlines(True)
        for bad in ("", lines[0], lines[0]*2, lines[0]+lines[1].replace("mana", "../mana"),
                    lines[0]+lines[1].replace("mana", "C:/mana"), "x"*4097):
            manifest.write_text(bad)
            with self.assertRaises(ValueError):
                local.verify(folder, "vision")

    def test_projector(self):
        folder = self.bundle("vision")
        projector = folder / local.FILES["vision"][1]
        projector.write_bytes(b"GGUFwrong")
        with self.assertRaisesRegex(ValueError, "checksum"):
            local.main(["register", "vision", str(folder)])
        self.assertFalse((folder / "mana-profile.json").exists())
        projector.unlink()
        with self.assertRaises(FileNotFoundError):
            local.verify(folder, "vision")

    def test_redirected_entry(self):
        folder = self.bundle("coder")
        path = folder / local.FILES["coder"][0]
        path.unlink()
        path.mkdir()
        with self.assertRaisesRegex(ValueError, "unsafe"):
            local.verify(folder, "coder")

    def test_false_abstention(self):
        record = next(local.cases("vision", 1))[3]
        raw = record[2]
        unique = list(local.cases("vision", 2))[-1][3]
        self.assertTrue(local.point_score(raw, unique)["false_abstention"])
        self.assertFalse(local.point_score("invalid", record)["abstention_exact"])

    def test_magic(self):
        with self.assertRaisesRegex(ValueError, "magic"):
            local.verify(self.bundle("distilled", b"HTML"), "distilled")

    def test_parse_only(self):
        marker = self.root / "must-not-exist"
        code = "require('fs').writeFileSync(" + json.dumps(str(marker)) + ", 'bad')"
        self.assertTrue(local.syntax_ok({"arguments": {"proposedContent": code}}))
        self.assertFalse(marker.exists())
        self.assertFalse(local.syntax_ok({"arguments": {"proposedContent": "return ("}}))
        self.assertFalse(local.score('{"x":1,"x":1}', {})["json_valid"])

    def server(self, answers, status=200, choices=None):
        seen = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                seen.append(body)
                self.send_response(status)
                self.end_headers()
                raw = answers[len(seen)//2] if body["model"] == "base" else "private-invalid"
                default = [dict(finish_reason="stop", message=dict(content=raw))]
                reply = dict(usage={"completion_tokens": 4}, choices=default if choices is None else choices)
                if body["model"] == "base":
                    reply["timings"] = dict(predicted_per_second=8.5)
                self.wfile.write(json.dumps(reply).encode())

        server = HTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, args=(0.02,))
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        port = str(server.server_port)
        return ["--base", port, "--tuned", port], seen

    def test_pairs(self):
        for kind, count in (("vision", 2), ("coder", 14), ("distilled", 14)):
            answers = [json.dumps(e) for _, _, e, _ in local.cases(kind, count)]
            args, seen = self.server(answers)
            out = self.root / kind
            local.main(["compare", kind, *args, "--limit", str(count), "--out", str(out)])
            self.assertEqual(len(seen), 2*count)
            for a, b in zip(seen[::2], seen[1::2]):
                self.assertEqual(a["messages"], b["messages"])
            raw = (out / "report.json").read_text()
            self.assertNotIn("private-invalid", raw)
            self.assertIn("n/a", (out / "report.md").read_text())
            summary = json.loads(raw)["summary"]
            self.assertGreater(summary["base"]["e2e_tok_s"]["mean"], 0)
            self.assertEqual(summary["base"]["server_tok_s"]["mean"], 8.5)
            self.assertEqual(summary["tuned"]["json_valid"]["mean"], 0)
            self.assertEqual(summary["base"]["exact"]["mean"], 1)
            for metric in (["accuracy_10px", "abstention_exact"] if kind == "vision"
                           else ["js_syntax", "tool_name"]):
                self.assertEqual(summary["base"][metric]["mean"], 1)
                self.assertEqual(summary["tuned"][metric]["mean"], 0)

    def cli(self, *args):
        return subprocess.run([sys.executable, "-B", local.__file__, "compare", "vision", *args],
                              capture_output=True, text=True, timeout=15)

    def test_private_cli_argument(self):
        sentinel = "PRIVATE_SENTINEL_DO_NOT_ECHO"
        result = self.cli("--base", sentinel, "--tuned", "8123", "--out", str(self.root))
        self.assertEqual(result.returncode, 2)
        self.assertIn("--help", result.stderr)
        self.assertNotIn(sentinel, result.stdout + result.stderr)

    def test_vision_envelopes(self):
        raw = next(local.cases("vision", 1))[3][2]
        message = dict(content=raw)
        valid = dict(finish_reason="stop", message=message)
        choices = []
        args, seen = self.server([raw], choices=choices)
        out = self.root / "comparison"
        params = [*args, "--limit", "1", "--out", str(out)]
        for bad in ([], [valid, valid], [dict(message=message)],
                    [dict(valid, finish_reason="length")],
                    [dict(valid, message=dict(message, refusal="declined"))],
                    [dict(valid, message=dict(message, tool_calls=[{}]))]):
            with self.subTest(envelope=bad):
                choices[:] = bad
                seen.clear()
                result = self.cli(*params)
                self.assertEqual(result.returncode, 1)
                self.assertIn("vision", result.stderr)
                self.assertEqual(len(seen), 1)
                self.assertFalse(out.exists())
        choices[:] = [dict(valid, message=dict(message, refusal=None, tool_calls=[]))]
        seen.clear()
        result = self.cli(*params)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(seen), 2)
        summary = json.loads((out / "report.json").read_text())["summary"]
        for side in ("base", "tuned"):
            self.assertEqual(summary[side]["abstention_exact"]["mean"], 1)

    def test_http_failure(self):
        args, seen = self.server(["{}"], 302)
        out = self.root / "failed"
        with self.assertRaises(ValueError):
            local.main(["compare", "coder", *args, "--out", str(out)])
        self.assertEqual(len(seen), 1)
        self.assertFalse(out.exists())
