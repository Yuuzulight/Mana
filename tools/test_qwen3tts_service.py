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

    assert client.get("/health").json()["ok"] is True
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
