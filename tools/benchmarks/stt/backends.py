"""No imports of ML runtimes. Only explicitly pinned local executables."""
import hashlib
import http.client
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import time
import uuid

WHISPER = ("mana", "large-v3-turbo")
PARAKEET = "parakeet-tdt-0.6b-v3"
EXTERNAL = ("cohere-transcribe-2", "cohere-transcribe-2-nano", "qwen3-asr-0.6b")
BASE = "Singapore English conversation with an AI assistant named Mana. Wake words include Mana and wake up."


def digest(path):
    with open(path, "rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def capability(name, cfg):
    if name == "fixture":
        return "synthetic"
    if name not in (*WHISPER, PARAKEET, *EXTERNAL):
        return "unsupported backend"
    if not cfg:
        return "unsupported: missing local runtime"
    if cfg.get("backend") != name or not all(cfg.get(k) for k in
            ("version", "precision", "revision", "model", "exe", "device")):
        return "unsupported: incomplete runtime lock"
    if cfg["device"] not in ("cpu", "cuda"):
        return "unsupported device"
    if name in EXTERNAL and cfg.get("protocol") != "json-v1":
        return "unsupported: requires local json-v1 wrapper"
    if name == PARAKEET and cfg["device"] != "cpu":
        return "unsupported: verify Parakeet device selection first"
    for key in ("exe", "model"):
        path = Path(cfg[key])
        if not path.is_file() or digest(path) != cfg.get(key+"_sha256"):
            return "unsupported: missing or mismatched "+key
    return "server" if name in WHISPER and cfg.get("server", True) else "cold-cli"


def millis():
    return time.perf_counter_ns()/1e6


class Adapter:
    process = None
    load_ms = None

    def __init__(self, name, mode, cfg):
        self.name, self.mode, self.cfg = name, mode, cfg
        self.env = dict(os.environ, OMP_NUM_THREADS="1", HF_HUB_OFFLINE="1",
                        TRANSFORMERS_OFFLINE="1")
        if mode == "synthetic":
            return
        if cfg["device"] == "cpu":
            self.env["CUDA_VISIBLE_DEVICES"] = "-1"
        self.args = [str(Path(cfg["exe"]).resolve()), "-m", str(Path(cfg["model"]).resolve())]
        self.prompt = cfg.get("prompt", BASE)
        if name in WHISPER:
            self.args += ["-t", str(cfg.get("threads", 2)), "-l", cfg.get("language", "en"),
                          "-bs", str(cfg.get("beam", 5)), "-nth", str(cfg.get("threshold", .45)),
                          "--carry-initial-prompt"]
            if cfg["device"] == "cpu":
                self.args.append("--no-gpu")

    def request(self, method, url, data=None, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=180)
        try:
            conn.request(method, url, data, headers or {})
            response = conn.getresponse()
            body = response.read()
            if response.status != 200:
                raise RuntimeError("server failure")
            return body
        finally:
            conn.close()

    def start(self):
        if self.mode != "server":
            return
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            self.port = sock.getsockname()[1]
        start = millis()
        self.process = subprocess.Popen(
            self.args + ["-bo", "5", "--host", "127.0.0.1", "--port", str(self.port)],
            env=self.env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        while self.process.poll() is None and millis()-start < 180000:
            try:
                self.request("GET", "/health")
                self.load_ms = millis()-start
                return
            except (OSError, RuntimeError):
                time.sleep(.1)
        raise RuntimeError("server startup")

    def close(self):
        if self.process and self.process.poll() is None:
            self.process.kill()
            self.process.wait()

    def post(self, fields, audio=None):
        if self.process.poll() is not None:
            raise RuntimeError("server stopped")
        boundary = uuid.uuid4().hex
        parts = []
        if audio:
            fields['file"; filename="clip.wav'] = audio.read_bytes()
        for key, value in fields.items():
            parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n'.encode()
                         + (value if isinstance(value, bytes) else str(value).encode()) + b"\r\n")
        return self.request("POST", "/inference" if audio else "/load",
                            b"".join(parts)+f"--{boundary}--\r\n".encode(),
                            {"Content-Type": "multipart/form-data; boundary="+boundary})

    def infer(self, path, item):
        if self.mode == "synthetic":
            return item["fixture"]
        temp = str(self.cfg.get("temperature", 0))
        if self.mode == "server":
            return json.loads(self.post(dict(response_format="json", prompt=self.prompt,
                                             temperature=temp), path))
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder)/"result"
            args = self.args.copy()
            payload = None
            if self.name in EXTERNAL:
                args = args[:1]
                payload = json.dumps(dict(config=self.cfg, audio=str(path))).encode()
            elif self.name == PARAKEET:
                args += ["-f", str(path), "-t", "1", "-otxt", "-of", str(base), "-np"]
            else:
                args += ["-f", str(path), "-tp", temp, "--prompt", self.prompt,
                         "--output-json", "-of", str(base)]
            r = subprocess.run(args, input=payload, capture_output=True, timeout=600, env=self.env)
            if r.returncode:
                if b"out of memory" in r.stderr.lower():
                    raise MemoryError
                raise RuntimeError("runtime failure")
            if self.name in EXTERNAL:
                return json.loads(r.stdout)
            if self.name == PARAKEET:
                return {"text": base.with_suffix(".txt").read_text("utf8")}
            rows = json.loads(base.with_suffix(".json").read_bytes())["transcription"]
            return {"text": "".join(row["text"] for row in rows),
                    "timestamps_ms": [[row["offsets"][k] for k in ("from", "to")] for row in rows]}

    def reset(self):
        if self.mode == "server" and self.cfg.get("reload", self.cfg["device"] == "cpu"):
            self.post({"model": self.args[2]})
