"""Self-check for qwen3tts_service's HTTP shape (#891) with the model faked, no
GPU or weights needed. Run with the service's venv:

    tools/qwen3-tts/.venv/Scripts/python.exe tools/test_qwen3tts_service.py
"""

import io
import os
import sys
import tempfile
from unittest import mock

sys.path.insert(0, os.path.dirname(__file__))

import numpy as np  # noqa: E402
import soundfile as sf  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import qwen3tts_service as svc  # noqa: E402


class FakeTts:
    def __init__(self):
        self.calls = []

    def generate_voice_clone(self, **kwargs):
        self.calls.append(kwargs)
        if kwargs["text"] == "boom":
            raise RuntimeError("CUDA out of memory")
        return [np.zeros(2400, dtype=np.float32), np.ones(1200, dtype=np.float32)], 24000


def run():
    fake = FakeTts()
    svc.model = fake
    client = TestClient(svc.app)
    with mock.patch("torch.cuda.empty_cache") as empty_cache:
        res = client.post("/synthesize", json={"text": "Hello!", "language": "japanese"})
        assert res.status_code == 200, res.text
        assert res.headers["content-type"] == "audio/wav"
        audio, sample_rate = sf.read(io.BytesIO(res.content))
        assert sample_rate == 24000 and len(audio) == 3600, (sample_rate, len(audio))
        call = fake.calls[-1]
        assert call["language"] == "japanese" and call["text"] == "Hello!"
        assert call["ref_audio"] == svc.REF_AUDIO and call["ref_text"] == svc.REF_TEXT
        assert empty_cache.call_count == 1

        # No hint -> the model's own detection.
        client.post("/synthesize", json={"text": "Hi"})
        assert fake.calls[-1]["language"] == "auto"

        # A failed generation is a 500 and still frees the cache.
        res = client.post("/synthesize", json={"text": "boom"})
        assert res.status_code == 500 and "out of memory" in res.text
        assert empty_cache.call_count == 3

        assert client.post("/synthesize", json={"text": "  "}).status_code == 400
        assert len(fake.calls) == 3

        # #914: another character's voice, per request, on the same model.
        outside = tempfile.NamedTemporaryFile(suffix=".wav", delete=False)
        outside.close()
        svc.VOICES_DIR = os.path.realpath(tempfile.mkdtemp())
        with tempfile.NamedTemporaryFile(suffix=".wav", dir=svc.VOICES_DIR, delete=False) as clip:
            pass
        try:
            voice = {"ref_audio": clip.name, "ref_text": "Evil Mana's line."}
            assert client.post("/synthesize", json={"text": "Hi", **voice}).status_code == 200
            assert fake.calls[-1]["ref_audio"] == clip.name and fake.calls[-1]["ref_text"] == "Evil Mana's line."
            # Half a voice, or a clip that isn't there, is refused before the model.
            assert client.post("/synthesize", json={"text": "Hi", "ref_audio": clip.name}).status_code == 400
            missing = {"ref_audio": clip.name + ".gone", "ref_text": "x"}
            assert client.post("/synthesize", json={"text": "Hi", **missing}).status_code == 400
            # Only clips under node-bot/data, never any file the caller names.
            elsewhere = {"ref_audio": outside.name, "ref_text": "x"}
            assert client.post("/synthesize", json={"text": "Hi", **elsewhere}).status_code == 400
            assert len(fake.calls) == 4
        finally:
            os.remove(clip.name)
            os.remove(outside.name)
            os.rmdir(svc.VOICES_DIR)

        # #909: an emotion tag changes the pace (sad slower, excited faster)
        # and never reaches the model; an unknown one changes nothing.
        def samples(emotion):
            res = client.post("/synthesize", json={"text": "Hi", "emotion": emotion})
            assert res.status_code == 200 and "emotion" not in fake.calls[-1], res.text
            return len(sf.read(io.BytesIO(res.content))[0])

        assert samples("sad") == round(3600 / 0.93)
        assert samples("excited") == round(3600 / 1.07)
        assert samples("sparkly") == samples(None) == 3600

    health = client.get("/health").json()
    assert health["ok"] is True
    assert health["emotion_mode"] == "rate" and health["emotion_refs"] == [], health
    assert health["fast_backend"] == "fast_tts", health
    with mock.patch.dict(os.environ, {"QWEN3_TTS_FAST_BACKEND": "faster_qwen3_tts"}):
        assert client.get("/health").json()["fast_backend"] == "faster_qwen3_tts"

    # #909: canonical allowlist, aliases, traversal rejection, and per-emotion clips with ICL (xvec_only=False).
    for emo in svc.CANONICAL_EMOTIONS:
        assert svc.canonical_emotion(emo) == emo
    assert svc.canonical_emotion("joy") == "happy"
    assert svc.canonical_emotion("  CURIOUS ") == "questioning"
    assert svc.canonical_emotion("../secret") is None

    svc.model = fake
    with mock.patch("torch.cuda.empty_cache"):
        # Alias without a clip falls back to xvec_only=True + EMOTION_RATES.
        res = client.post("/synthesize", json={"text": "Hi", "emotion": "joy"})
        assert res.status_code == 200
        assert len(sf.read(io.BytesIO(res.content))[0]) == round(3600 / 1.04)
        assert fake.calls[-1]["xvec_only"] is True

        with tempfile.TemporaryDirectory() as tmp:
            refs_dir = os.path.join(tmp, "qwen_refs")
            os.makedirs(refs_dir)
            happy_wav = os.path.join(refs_dir, "happy.wav")
            happy_txt = os.path.join(refs_dir, "happy.txt")
            sad_wav = os.path.join(refs_dir, "sad.wav")  # missing .txt -> ignored
            open(happy_wav, "wb").close()
            with open(happy_txt, "w", encoding="utf-8") as f:
                f.write("I am so happy today!")
            open(sad_wav, "wb").close()

            assert svc.resolve_emotion_ref("../secret", "ref.wav", refs_dir=refs_dir) is None
            assert svc.resolve_emotion_ref("sad", "ref.wav", refs_dir=refs_dir) is None
            assert svc.resolve_emotion_ref("joy", "ref.wav", refs_dir=refs_dir) == (
                os.path.realpath(happy_wav),
                "I am so happy today!",
            )

            with mock.patch.dict(os.environ, {"QWEN3_TTS_EMOTION_REFS_DIR": refs_dir}):
                health = client.get("/health").json()
                assert health["emotion_mode"] == "clips" and health["emotion_refs"] == ["happy"], health

                res = client.post("/synthesize", json={"text": "Yay!", "emotion": "joy"})
                assert res.status_code == 200
                assert len(sf.read(io.BytesIO(res.content))[0]) == 3600
                call = fake.calls[-1]
                assert call["ref_audio"] == os.path.realpath(happy_wav)
                assert call["ref_text"] == "I am so happy today!"
                assert call["xvec_only"] is False

                # QWEN3_TTS_EMOTION_ICL=0 keeps xvec_only=True even with a per-emotion clip.
                with mock.patch.dict(os.environ, {"QWEN3_TTS_EMOTION_ICL": "0"}):
                    res = client.post("/synthesize", json={"text": "Yay!", "emotion": "happy"})
                    assert res.status_code == 200
                    assert fake.calls[-1]["xvec_only"] is True
                    assert fake.calls[-1]["ref_audio"] == os.path.realpath(happy_wav)

                # Missing clip falls back to xvec_only=True + rate resampling.
                res = client.post("/synthesize", json={"text": "Oh no.", "emotion": "sad"})
                assert res.status_code == 200
                assert len(sf.read(io.BytesIO(res.content))[0]) == round(3600 / 0.93)
                assert fake.calls[-1]["xvec_only"] is True

                # QWEN3_TTS_EMOTION=off disables both per-emotion clips and rate warping.
                with mock.patch.dict(os.environ, {"QWEN3_TTS_EMOTION": "off"}):
                    health = client.get("/health").json()
                    assert health["emotion_mode"] == "off", health
                    res = client.post("/synthesize", json={"text": "Yay!", "emotion": "happy"})
                    assert res.status_code == 200
                    assert len(sf.read(io.BytesIO(res.content))[0]) == 3600
                    assert fake.calls[-1]["xvec_only"] is True
                    assert fake.calls[-1]["ref_audio"] == svc.REF_AUDIO

            # Auto-discovery under <dirname(ref_audio)>/emotions/.
            base_ref = os.path.join(tmp, "mana.wav")
            open(base_ref, "wb").close()
            auto_dir = os.path.join(tmp, "emotions")
            os.makedirs(auto_dir)
            excited_wav = os.path.join(auto_dir, "excited.wav")
            excited_txt = os.path.join(auto_dir, "excited.txt")
            open(excited_wav, "wb").close()
            with open(excited_txt, "w", encoding="utf-8") as f:
                f.write("Wait, really?!")
            with mock.patch.object(svc, "REF_AUDIO", base_ref):
                assert client.get("/health").json()["emotion_refs"] == ["excited"]
                res = client.post("/synthesize", json={"text": "No way!", "emotion": "excited"})
                assert res.status_code == 200
                assert fake.calls[-1]["ref_audio"] == os.path.realpath(excited_wav)
                assert fake.calls[-1]["xvec_only"] is False

    # #904: a real call on this process, so the ctypes signatures are
    # checked too (nothing to trim off Windows).
    assert svc.trim_working_set() is (os.name == "nt")

    # Script-aware duration guard & token cap + controlled-sampling retry
    assert 15.0 < svc.max_reasonable_audio_sec("Wait a second, let me check that diff before we merge it into main.") < 17.0
    assert svc.max_new_tokens_for_sec(16.0) == 200

    class RunawayTts:
        def __init__(self, always_long=False):
            self.calls = []
            self.always_long = always_long

        def generate_voice_clone(self, **kwargs):
            self.calls.append(kwargs)
            if kwargs["temperature"] == 0.6 or self.always_long:
                return [np.zeros(24000 * 60, dtype=np.float32)], 24000
            return [np.zeros(24000 * 2, dtype=np.float32)], 24000

    with mock.patch("torch.cuda.empty_cache"):
        svc.model = RunawayTts(always_long=False)
        res = client.post("/synthesize", json={"text": "Wait a second.", "language": "english"})
        assert res.status_code == 200 and len(svc.model.calls) == 2
        assert svc.model.calls[0]["do_sample"] is True and svc.model.calls[0]["temperature"] == 0.6
        assert svc.model.calls[1]["do_sample"] is True and svc.model.calls[1]["temperature"] == 0.8
        assert svc.model.calls[0]["max_new_tokens"] == svc.max_new_tokens_for_sec(svc.max_reasonable_audio_sec("Wait a second."))
        audio, sr = sf.read(io.BytesIO(res.content))
        assert len(audio) == sr * 2

        svc.model = RunawayTts(always_long=True)
        res_trim = client.post("/synthesize", json={"text": "Wait a second.", "language": "english"})
        assert res_trim.status_code == 200 and len(svc.model.calls) == 2
        audio_trim, sr_trim = sf.read(io.BytesIO(res_trim.content))
        assert len(audio_trim) == int(svc.max_reasonable_audio_sec("Wait a second.") * sr_trim)

    print("qwen3tts_service self-check passed")


if __name__ == "__main__":
    run()
