"""Mana's Qwen3-TTS voice (TTS_PROVIDER=qwen3tts, see docs/qwen3_tts.md).

Qwen3-TTS-12Hz-0.6B-Base through faster-qwen3-tts (CUDA graphs), cloning
Mana's voice in ICL mode from a reference clip plus its transcript (the same
ones Fish uses unless QWEN3_TTS_REF_* say otherwise). node-bot posts
{"text", "language", "emotion"} to /synthesize and gets a WAV back. Run it with
tools/qwen3-tts/.venv's python; the native launcher does that for you.
"""

import io
import os
import sys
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
if HERE not in sys.path:
    sys.path.insert(0, HERE)

from fast_tts.registry import resolve_backend  # noqa: E402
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
# #909: canonical emotion vocabulary matching node-bot/utils/emotion-tags.js.
CANONICAL_EMOTIONS = (
    "neutral",
    "happy",
    "excited",
    "surprised",
    "sad",
    "disappointed",
    "angry",
    "disgusted",
    "embarrassed",
    "thinking",
    "questioning",
    "wink",
)
_CANONICAL_SET = frozenset(CANONICAL_EMOTIONS)
EMOTION_FILES = {emo: (f"{emo}.wav", f"{emo}.txt") for emo in CANONICAL_EMOTIONS}
EMOTION_ALIASES = {
    "joy": "happy",
    "smile": "happy",
    "surprise": "surprised",
    "confused": "questioning",
    "curious": "questioning",
    "shy": "embarrassed",
    "mad": "angry",
    "disgust": "disgusted",
}
# #909: when per-emotion reference clips exist (QWEN3_TTS_EMOTION_REFS_DIR or
# <dirname(ref_audio)>/emotions/<emotion>.wav + .txt), Qwen3-TTS clones them in
# ICL mode (xvec_only=False) without artificial resampling. Otherwise it falls
# back to xvec_only=True plus EMOTION_RATES pace/pitch resampling.
# QWEN3_TTS_EMOTION=off disables both.
EMOTION_RATES = {
    "excited": 1.07,
    "surprised": 1.05,
    "happy": 1.04,
    "angry": 1.03,
    "thinking": 0.97,
    "disappointed": 0.95,
    "sad": 0.93,
}
EMOTION_REFS_DIR = os.environ.get("QWEN3_TTS_EMOTION_REFS_DIR", "")
_INITIAL_EMOTION_REFS_DIR = EMOTION_REFS_DIR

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


def _is_emotion_off():
    return os.environ.get("QWEN3_TTS_EMOTION", "").strip().lower() == "off"


def _emotion_icl_disabled():
    return os.environ.get("QWEN3_TTS_EMOTION_ICL", "1").strip().lower() in ("0", "false", "off", "no")


def current_emotion_refs_dir():
    if EMOTION_REFS_DIR != _INITIAL_EMOTION_REFS_DIR:
        return EMOTION_REFS_DIR
    return os.environ.get("QWEN3_TTS_EMOTION_REFS_DIR", "")


def canonical_emotion(raw):
    """Map a raw emotion tag or alias onto the canonical allowlist, or None."""
    if not isinstance(raw, str):
        return None
    key = raw.strip().lower()
    mapped = EMOTION_ALIASES.get(key, key)
    for allowed in CANONICAL_EMOTIONS:
        if mapped == allowed:
            return allowed
    return None


def _emotion_refs_dir_for(base_ref_audio, refs_dir=None):
    if refs_dir is not None:
        return refs_dir
    configured = current_emotion_refs_dir().strip()
    if configured:
        return configured
    if base_ref_audio:
        return os.path.join(os.path.dirname(os.path.abspath(base_ref_audio)), "emotions")
    return ""


def resolve_emotion_ref(emotion, base_ref_audio, refs_dir=None, allowed_dir=None):
    """Return (wav_path, ref_text) for a canonical emotion clip inside the refs dir, or None."""
    canon = canonical_emotion(emotion)
    pair = EMOTION_FILES.get(canon) if canon else None
    if pair is None:
        return None
    candidate_dir = _emotion_refs_dir_for(base_ref_audio, refs_dir=refs_dir)
    if not candidate_dir:
        return None
    resolved_dir = os.path.realpath(candidate_dir)
    if allowed_dir is not None:
        resolved_allowed = os.path.realpath(allowed_dir)
        if not resolved_dir.startswith(resolved_allowed + os.sep):
            return None
    if not os.path.isdir(resolved_dir):
        return None
    wav_name, txt_name = pair
    wav_path = os.path.realpath(os.path.join(resolved_dir, wav_name))
    txt_path = os.path.realpath(os.path.join(resolved_dir, txt_name))
    if not (wav_path.startswith(resolved_dir + os.sep) and txt_path.startswith(resolved_dir + os.sep)):
        return None
    if not (os.path.isfile(wav_path) and os.path.isfile(txt_path)):
        return None
    with open(txt_path, "r", encoding="utf-8") as handle:
        emo_text = handle.read().strip()
    if not emo_text:
        return None
    return wav_path, emo_text


def discover_emotion_refs(base_ref_audio=None, refs_dir=None):
    """Return sorted canonical emotion names that have both .wav and .txt clips."""
    base = base_ref_audio if base_ref_audio is not None else REF_AUDIO
    found = []
    for emo in CANONICAL_EMOTIONS:
        if resolve_emotion_ref(emo, base, refs_dir=refs_dir) is not None:
            found.append(emo)
    return sorted(found)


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
    custom_voice = bool(ref_audio)
    if ref_audio:
        safe_ref = os.path.realpath(ref_audio)
        if not safe_ref.startswith(VOICES_DIR + os.sep) or not os.path.isfile(safe_ref):
            raise ValueError(f"Reference clip must be a file under {VOICES_DIR}")
        active_ref_audio, active_ref_text = safe_ref, ref_text
    else:
        active_ref_audio, active_ref_text = REF_AUDIO, REF_TEXT

    canon = canonical_emotion(emotion)
    emotion_off = _is_emotion_off()
    emo_ref = None
    if not emotion_off and canon:
        if custom_voice:
            custom_emo_dir = os.path.realpath(os.path.join(os.path.dirname(active_ref_audio), "emotions"))
            emo_ref = resolve_emotion_ref(canon, REF_AUDIO, refs_dir=custom_emo_dir, allowed_dir=VOICES_DIR)
        else:
            emo_ref = resolve_emotion_ref(canon, REF_AUDIO)
    if emo_ref is not None:
        use_ref_audio, use_ref_text = emo_ref
        use_xvec_only = _emotion_icl_disabled()
        rate = 1.0
    else:
        use_ref_audio, use_ref_text = active_ref_audio, active_ref_text
        use_xvec_only = True
        rate = 1.0 if emotion_off else EMOTION_RATES.get(canon, 1.0)

    max_sec = max_reasonable_audio_sec(text)
    token_cap = max_new_tokens_for_sec(max_sec)

    def _run_once(temperature: float, top_k: int, top_p: float, repetition_penalty: float):
        try:
            wavs, sample_rate = tts.generate_voice_clone(
                text=text,
                language=language or "auto",
                ref_audio=use_ref_audio,
                ref_text=use_ref_text,
                xvec_only=use_xvec_only,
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

    audio = change_rate(audio, rate)
    buffer = io.BytesIO()
    sf.write(buffer, audio, sample_rate, format="WAV")
    return buffer.getvalue()


def active_fast_backend():
    return resolve_backend("qwen3tts")


def load_model():
    if not (REF_AUDIO and REF_TEXT):
        raise SystemExit("Set QWEN3_TTS_REF_AUDIO and QWEN3_TTS_REF_TEXT (or FISH_TTS_REF_*); see docs/qwen3_tts.md")
    patch_rope_theta()
    backend = active_fast_backend()
    if backend in ("fast_tts", "eager"):
        import torch
        from qwen_tts import Qwen3TTSModel
        from fast_tts.qwen3 import enable as enable_fast_qwen3

        device = "cuda" if torch.cuda.is_available() else "cpu"
        dtype = torch.bfloat16 if device == "cuda" else torch.float32
        base_model = Qwen3TTSModel.from_pretrained(
            MODEL_DIR,
            device_map=device,
            torch_dtype=dtype,
            attn_implementation="sdpa",
            local_files_only=True,
        )
        tts = enable_fast_qwen3(base_model, max_seq_len=MAX_SEQ_LEN, device=device, dtype=dtype)
        if backend == "eager":
            tts.predictor_graph.step_graph.eager_fallback = True
            tts.talker_decoder._capture_failed = True
        else:
            tts.warmup(prefill_len=100)
    else:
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
    refs = discover_emotion_refs(REF_AUDIO)
    mode = "off" if _is_emotion_off() else ("clips" if refs else "rate")
    return {
        "ok": True,
        "model": os.path.basename(MODEL_DIR),
        "ref_audio": os.path.basename(REF_AUDIO),
        "emotion_mode": mode,
        "emotion_refs": refs,
        "fast_backend": active_fast_backend(),
    }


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
