"""Mana's Qwen3-TTS voice (TTS_PROVIDER=qwen3tts, see docs/qwen3_tts.md).

Qwen3-TTS-12Hz-0.6B-Base through faster-qwen3-tts (CUDA graphs), cloning
Mana's voice in ICL mode from a reference clip plus its transcript (the same
ones Fish uses unless QWEN3_TTS_REF_* say otherwise). node-bot posts
{"text", "language", "emotion"} to /synthesize and gets a WAV back. Run it with
tools/qwen3-tts/.venv's python; the native launcher does that for you.
"""

import io
import os
import threading
from urllib.parse import urlsplit

# The weights are on disk already; never reach out to the Hub.
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")

import numpy as np  # noqa: E402
import soundfile as sf  # noqa: E402
from fastapi import FastAPI, HTTPException  # noqa: E402
from fastapi.responses import Response  # noqa: E402
from pydantic import BaseModel  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
MODEL_DIR = os.environ.get("QWEN3_TTS_MODEL_DIR") or os.path.join(
    HERE, "qwen3-tts", "models", "Qwen3-TTS-12Hz-1.7B-Base"
)
REF_AUDIO = os.environ.get("QWEN3_TTS_REF_AUDIO") or os.environ.get("FISH_TTS_REF_AUDIO", "")
REF_TEXT = os.environ.get("QWEN3_TTS_REF_TEXT") or os.environ.get("FISH_TTS_REF_TEXT", "")
# #914: other characters' clips live under node-bot/data (beside
# characters.json), so a request can't point the service at any other file.
VOICES_DIR = os.path.realpath(os.path.join(HERE, "..", "node-bot", "data"))
# The same setting node-bot calls; only its port is used here, the bind is
# always loopback.
PORT = urlsplit(os.environ.get("QWEN3_TTS_URL") or "http://127.0.0.1:5012").port or 5012
# Static KV cache length for the CUDA graphs. 1024 keeps resident VRAM around
# +2.7 GB (the default 2048 roughly doubles the cache) and still fits a long
# sentence plus the ~9 s reference prompt; generation just stops at the cap.
MAX_SEQ_LEN = 1024
# #909: the reply's emotion tag sets her speaking rate. The 0.6B Base model
# ignores `instruct` on a cloned voice (a probe measured no change in pace or
# pitch), so the clip is resampled instead: faster is also a little higher,
# slower a little lower, as people sound when excited or sad: at most 7% and
# ~1.3 semitones either way. QWEN3_TTS_EMOTION=off keeps one voice for every
# tag.
EMOTION_RATES = {} if os.environ.get("QWEN3_TTS_EMOTION") == "off" else {
    "excited": 1.07,
    "surprised": 1.05,
    "happy": 1.04,
    "angry": 1.03,
    "thinking": 0.97,
    "disappointed": 0.95,
    "sad": 0.93,
}

app = FastAPI(title="Mana Qwen3-TTS")
model = None
# One generation at a time: the CUDA graphs and static cache are shared.
lock = threading.Lock()


class SynthesizeBody(BaseModel):
    text: str
    # A detectTtsLanguage() name ("english", "japanese", ...) or "auto".
    language: str | None = None
    # An emotion tag from utils/emotion-tags.js ("happy", "sad", ...).
    emotion: str | None = None
    # #914: another character's voice -- a reference clip and its exact
    # transcript, both or neither. The same model clones it; only the first
    # sentence in a new voice pays to encode the clip.
    ref_audio: str | None = None
    ref_text: str | None = None


def patch_rope_theta():
    """Known break: qwen-tts-hf 0.1.1.post1's RoPE compat shim reads
    config.rope_theta, but transformers 5.17's MimiConfig (the speech
    tokenizer) keeps it in config.rope_parameters, so loading fails with
    AttributeError. Copy it across at call time; once either side is fixed
    rope_theta exists and this passes straight through."""
    import qwen_tts._transformers_compat as compat
    from transformers.modeling_rope_utils import ROPE_INIT_FUNCTIONS

    original = compat._default_rope_parameters

    def default_rope_parameters(config, *args, **kwargs):
        if not hasattr(config, "rope_theta"):
            config.rope_theta = (config.rope_parameters or {})["rope_theta"]
        return original(config, *args, **kwargs)

    compat._default_rope_parameters = default_rope_parameters
    if ROPE_INIT_FUNCTIONS.get("default") is original:
        ROPE_INIT_FUNCTIONS["default"] = default_rope_parameters


def change_rate(audio, rate):
    """Plays `audio` `rate` times as fast (pitch moves with it): an FFT
    resample to len/rate samples, kept at the same sample rate."""
    if rate == 1.0 or len(audio) == 0:
        return audio
    n = max(1, round(len(audio) / rate))
    return (np.fft.irfft(np.fft.rfft(audio), n) * (n / len(audio))).astype(np.float32)


def max_reasonable_audio_sec(text: str) -> float:
    """Script-aware upper bound on plausible speech duration to prevent EOS loops."""
    s = text.strip()
    est = sum(0.40 if ord(ch) > 127 else 0.18 for ch in s) + 4.0
    return max(8.0, min(45.0, est))


def max_new_tokens_for_sec(max_sec: float) -> int:
    """Bounded 12.5 Hz codec token cap matching max_reasonable_audio_sec."""
    return min(MAX_SEQ_LEN - 128, max(64, int(round(max_sec * 12.5))))


def synthesize_wav(tts, text, language, emotion=None, ref_audio=None, ref_text=None):
    """One clone generation -> WAV bytes. faster-qwen3-tts caches the encoded
    reference per (ref_audio, ref_text), so only the first call pays for it."""
    import torch

    if not text.strip():
        raise ValueError("No text provided")
    if bool(ref_audio) != bool(ref_text):
        raise ValueError("ref_audio and ref_text go together")
    if ref_audio:
        ref_audio = os.path.realpath(ref_audio)
        if not ref_audio.startswith(VOICES_DIR + os.sep) or not os.path.isfile(ref_audio):
            raise ValueError(f"Reference clip must be a file under {VOICES_DIR}")
    max_sec = max_reasonable_audio_sec(text)
    token_cap = max_new_tokens_for_sec(max_sec)

    def _run_once(temperature: float, top_k: int, top_p: float, repetition_penalty: float):
        try:
            wavs, sample_rate = tts.generate_voice_clone(
                text=text,
                language=language or "auto",
                ref_audio=ref_audio or REF_AUDIO,
                ref_text=ref_text or REF_TEXT,
                # Keep Alice's speaker embedding without feeding the reference
                # audio codes into the decoder at every sentence boundary.
                xvec_only=True,
                non_streaming_mode=True,
                do_sample=True,
                max_new_tokens=token_cap,
                temperature=temperature,
                top_k=top_k,
                top_p=top_p,
                repetition_penalty=repetition_penalty,
            )
            audio_arr = np.concatenate([np.asarray(w, dtype=np.float32).reshape(-1) for w in wavs])
            return audio_arr, sample_rate
        finally:
            # Hand the generation's scratch VRAM back (peaks ~1 GB above
            # resident) instead of letting torch's caching allocator keep it.
            torch.cuda.empty_cache()

    with lock:
        audio, sample_rate = _run_once(temperature=0.6, top_k=30, top_p=0.9, repetition_penalty=1.08)
        duration_sec = len(audio) / max(1, sample_rate)
        if duration_sec >= max_sec - 0.25:
            retry_audio, retry_rate = _run_once(temperature=0.8, top_k=50, top_p=0.95, repetition_penalty=1.10)
            retry_dur = len(retry_audio) / max(1, retry_rate)
            if retry_dur < duration_sec:
                audio, sample_rate = retry_audio, retry_rate
                duration_sec = retry_dur
        if duration_sec > max_sec:
            audio = audio[: int(max_sec * sample_rate)]

    audio = change_rate(audio, EMOTION_RATES.get(emotion, 1.0))
    buffer = io.BytesIO()
    sf.write(buffer, audio, sample_rate, format="WAV")
    return buffer.getvalue()


def load_model():
    if not (REF_AUDIO and REF_TEXT):
        raise SystemExit("Set QWEN3_TTS_REF_AUDIO and QWEN3_TTS_REF_TEXT (or FISH_TTS_REF_*); see docs/qwen3_tts.md")
    patch_rope_theta()
    from faster_qwen3_tts import FasterQwen3TTS

    tts = FasterQwen3TTS.from_pretrained(MODEL_DIR, max_seq_len=MAX_SEQ_LEN, local_files_only=True)
    # Match upstream sampled decoding policy so the captured CUDA predictor graph does not lock into greedy EOS collapse.
    tts.predictor_graph.do_sample = True
    tts.warmup(prefill_len=100)  # captures the CUDA graphs
    # Encodes and caches the clone prompt now, not on Mana's first reply.
    synthesize_wav(tts, "Ready.", "english")
    return tts


def trim_working_set():
    """#904: once warm, only ~0.12 GB of the ~2.5 GB start-up working set
    (CUDA/cuDNN DLL pages, import- and load-time heap) is touched again while
    speaking. Hand the rest back to Windows so it isn't held in RAM next to a
    game. The 256 MB minimum keeps that hot part from being trimmed again
    under memory pressure: trimming alone cost ~0.06 s per short sentence in
    the bench, with the floor latency matched the untrimmed service."""
    if os.name != "nt":
        return False
    import ctypes

    # c_void_p(-1): the current-process pseudo handle, pointer-sized.
    me = ctypes.c_void_p(-1)
    kernel32 = ctypes.windll.kernel32
    kernel32.SetProcessWorkingSetSizeEx.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_size_t, ctypes.c_uint32]
    return bool(
        ctypes.windll.psapi.EmptyWorkingSet(me)
        # Soft limits (flags 0): a floor, not a cap.
        and kernel32.SetProcessWorkingSetSizeEx(me, 256 << 20, 1024 << 20, 0)
    )


@app.get("/health")
def health():
    # Only served once load_model() has finished, so reachable means ready.
    return {"ok": True, "model": os.path.basename(MODEL_DIR), "ref_audio": os.path.basename(REF_AUDIO)}


@app.post("/synthesize")
def synthesize(body: SynthesizeBody):
    try:
        wav = synthesize_wav(model, body.text, body.language, body.emotion, body.ref_audio, body.ref_text)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error))
    except Exception as error:
        raise HTTPException(status_code=500, detail=str(error))
    return Response(content=wav, media_type="audio/wav")


if __name__ == "__main__":
    import uvicorn

    model = load_model()
    trim_working_set()
    print(f"Qwen3-TTS ready on 127.0.0.1:{PORT}", flush=True)
    uvicorn.run(app, host="127.0.0.1", port=PORT, log_level="warning")
