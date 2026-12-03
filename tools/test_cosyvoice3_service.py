"""Self-check for cosyvoice3_service's HTTP shape with the model faked, no GPU
or weights needed. Run with the service's python:

    tools/cosyvoice/env/python.exe tools/test_cosyvoice3_service.py
"""

import io
import os
import sys
import tempfile
from unittest import mock

os.environ["COSYVOICE3_TTS_REF_AUDIO"] = "ref.wav"
os.environ["COSYVOICE3_TTS_REF_TEXT"] = "A reference line."
sys.path.insert(0, os.path.dirname(__file__))

import numpy as np  # noqa: E402
import soundfile as sf  # noqa: E402
import torch  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import cosyvoice3_service as svc  # noqa: E402


class FakeTts:
    sample_rate = 24000

    def __init__(self):
        self.spk = []
        self.calls = []

    def add_zero_shot_spk(self, prompt_text, ref_audio, spk_id):
        self.spk.append((prompt_text, ref_audio, spk_id))

    def inference_cross_lingual(self, text, ref_audio, zero_shot_spk_id, stream):
        self.calls.append((text, ref_audio, zero_shot_spk_id, stream))
        if "boom" in text:
            raise RuntimeError("CUDA out of memory")
        yield {"tts_speech": torch.zeros(1, 2400)}
        yield {"tts_speech": torch.ones(1, 1200)}


class InstructFakeTts(FakeTts):
    def __init__(self):
        super().__init__()
        self.instruct_calls = []

    def inference_instruct2(self, text, instruct, ref_audio, zero_shot_spk_id, stream):
        self.instruct_calls.append((text, instruct, ref_audio, zero_shot_spk_id, stream))
        yield {"tts_speech": torch.zeros(1, 2400)}
        yield {"tts_speech": torch.ones(1, 1200)}


def run():
    fake = FakeTts()
    svc.model = fake
    svc.voices.clear()
    client = TestClient(svc.app)
    with mock.patch("torch.cuda.empty_cache") as empty_cache:
        res = client.post("/synthesize", json={"text": "Hello!", "language": "english"})
        assert res.status_code == 200, res.text
        assert res.headers["content-type"] == "audio/wav"
        audio, sample_rate = sf.read(io.BytesIO(res.content))
        assert sample_rate == 24000 and len(audio) == 3600, (sample_rate, len(audio))
        text, ref_audio, spk_id, stream = fake.calls[-1]
        # The prefix goes in front of the text, and the clip is registered once with it in front of its transcript.
        assert text == svc.PREFIX + "Hello!" and ref_audio == "ref.wav" and stream is True
        assert fake.spk == [(svc.PREFIX + "A reference line.", "ref.wav", spk_id)]
        assert empty_cache.call_count == 1

        # The same voice isn't registered again.
        client.post("/synthesize", json={"text": "Hi"})
        assert len(fake.spk) == 1 and fake.calls[-1][2] == spk_id

        # An emotion tag changes the pace when inference_instruct2 is absent: faster means fewer samples.
        res = client.post("/synthesize", json={"text": "Hi", "emotion": "excited"})
        assert len(sf.read(io.BytesIO(res.content))[0]) < 3600

        # A failed generation is a 500 and still frees the cache.
        res = client.post("/synthesize", json={"text": "boom"})
        assert res.status_code == 500 and "out of memory" in res.text
        assert empty_cache.call_count == 4

        assert client.post("/synthesize", json={"text": "  "}).status_code == 400

        # #914: another character's voice, per request, on the same model.
        outside = tempfile.NamedTemporaryFile(suffix=".wav", delete=False)
        outside.close()
        old_voices_dir = svc.VOICES_DIR
        svc.VOICES_DIR = os.path.realpath(tempfile.mkdtemp())
        with tempfile.NamedTemporaryFile(suffix=".wav", dir=svc.VOICES_DIR, delete=False) as clip:
            pass
        try:
            voice = {"ref_audio": clip.name, "ref_text": "Evil Mana's line."}
            assert client.post("/synthesize", json={"text": "Hi", **voice}).status_code == 200
            assert fake.calls[-1][1] == os.path.realpath(clip.name) and len(fake.spk) == 2
            # Half a voice, or a clip that isn't there, is refused before the model.
            assert client.post("/synthesize", json={"text": "Hi", "ref_audio": clip.name}).status_code == 400
            missing = {"ref_audio": clip.name + ".gone", "ref_text": "x"}
            assert client.post("/synthesize", json={"text": "Hi", **missing}).status_code == 400
            # Only clips under node-bot/data, never any file the caller names.
            elsewhere = {"ref_audio": outside.name, "ref_text": "x"}
            assert client.post("/synthesize", json={"text": "Hi", **elsewhere}).status_code == 400
        finally:
            os.remove(clip.name)
            os.remove(outside.name)
            os.rmdir(svc.VOICES_DIR)
            svc.VOICES_DIR = old_voices_dir

    health = client.get("/health").json()
    assert health["ok"] is True and health["ref_audio"] == "ref.wav", health
    assert health["emotion_mode"] == "instruct" and health["emotion_refs"] == [], health

    # #909: canonical emotion allowlist, aliases, and EMOTION_INSTRUCTS formatting.
    for emo in svc.CANONICAL_EMOTIONS:
        assert svc.canonical_emotion(emo) == emo
        if emo != "neutral":
            inst = svc.EMOTION_INSTRUCTS[emo]
            assert inst.startswith("You are a helpful assistant. ") and inst.endswith("<|endofprompt|>"), (emo, inst)
    assert svc.canonical_emotion("joy") == "happy"
    assert svc.canonical_emotion("  SHY ") == "embarrassed"
    assert svc.canonical_emotion("curious") == "questioning"
    assert svc.canonical_emotion("../secret") is None
    assert svc.canonical_emotion("sparkly") is None

    # #909: InstructFakeTts uses inference_instruct2 for non-neutral canonical emotions without rate warping.
    instruct_tts = InstructFakeTts()
    svc.model = instruct_tts
    svc.voices.clear()
    with mock.patch("torch.cuda.empty_cache"):
        res = client.post("/synthesize", json={"text": "Welcome back!", "emotion": "joy"})
        assert res.status_code == 200, res.text
        assert len(sf.read(io.BytesIO(res.content))[0]) == 3600
        assert len(instruct_tts.instruct_calls) == 1 and len(instruct_tts.calls) == 0
        it_text, it_inst, it_ref, it_spk, it_stream = instruct_tts.instruct_calls[-1]
        assert it_text == "Welcome back!"
        assert it_inst == svc.EMOTION_INSTRUCTS["happy"]
        assert it_ref == "ref.wav" and it_stream is True and it_spk

        # Neutral and unknown tags stay on cross-lingual with no resampling.
        for tag in ("neutral", None, "sparkly", "../secret"):
            res = client.post("/synthesize", json={"text": "Okay.", "emotion": tag})
            assert res.status_code == 200
            assert len(sf.read(io.BytesIO(res.content))[0]) == 3600
        assert len(instruct_tts.instruct_calls) == 1 and len(instruct_tts.calls) == 4

        # Rate mode falls back to cross-lingual + EMOTION_RATES.
        with mock.patch.dict(os.environ, {"COSYVOICE3_TTS_EMOTION_MODE": "rate"}):
            assert client.get("/health").json()["emotion_mode"] == "rate"
            res = client.post("/synthesize", json={"text": "Oh!", "emotion": "excited"})
            assert res.status_code == 200
            assert len(sf.read(io.BytesIO(res.content))[0]) == round(3600 / 1.07)
            assert len(instruct_tts.instruct_calls) == 1

        # Off mode disables both instruct and rate resampling.
        with mock.patch.dict(os.environ, {"COSYVOICE3_TTS_EMOTION": "off"}):
            assert client.get("/health").json()["emotion_mode"] == "off"
            res = client.post("/synthesize", json={"text": "Oh!", "emotion": "excited"})
            assert res.status_code == 200
            assert len(sf.read(io.BytesIO(res.content))[0]) == 3600
            assert len(instruct_tts.instruct_calls) == 1

        # Per-emotion clips in explicit COSYVOICE3_TTS_EMOTION_REFS_DIR and auto-discovered <ref_dir>/emotions/.
        with tempfile.TemporaryDirectory() as tmp:
            refs_dir = os.path.join(tmp, "custom_refs")
            os.makedirs(refs_dir)
            happy_wav = os.path.join(refs_dir, "happy.wav")
            happy_txt = os.path.join(refs_dir, "happy.txt")
            angry_wav = os.path.join(refs_dir, "angry.wav")  # missing .txt -> ignored
            open(happy_wav, "wb").close()
            with open(happy_txt, "w", encoding="utf-8") as f:
                f.write("I'm so glad to see you!")
            open(angry_wav, "wb").close()

            assert svc.resolve_emotion_ref("../secret", "ref.wav", refs_dir=refs_dir) is None
            assert svc.resolve_emotion_ref("angry", "ref.wav", refs_dir=refs_dir) is None
            assert svc.resolve_emotion_ref("joy", "ref.wav", refs_dir=refs_dir) == (
                os.path.realpath(happy_wav),
                "I'm so glad to see you!",
            )

            with mock.patch.dict(os.environ, {"COSYVOICE3_TTS_EMOTION_REFS_DIR": refs_dir}):
                health = client.get("/health").json()
                assert health["emotion_refs"] == ["happy"], health
                before_instruct = len(instruct_tts.instruct_calls)
                res = client.post("/synthesize", json={"text": "Yay!", "emotion": "joy"})
                assert res.status_code == 200
                assert len(sf.read(io.BytesIO(res.content))[0]) == 3600
                assert len(instruct_tts.instruct_calls) == before_instruct
                assert instruct_tts.calls[-1][1] == os.path.realpath(happy_wav)
                assert any(
                    p == svc.PREFIX + "I'm so glad to see you!" and a == os.path.realpath(happy_wav)
                    for p, a, _ in instruct_tts.spk
                )

                # Missing clip falls back to instruct in instruct mode.
                res = client.post("/synthesize", json={"text": "Wait.", "emotion": "angry"})
                assert res.status_code == 200
                assert len(instruct_tts.instruct_calls) == before_instruct + 1
                assert instruct_tts.instruct_calls[-1][1] == svc.EMOTION_INSTRUCTS["angry"]

            # Auto-discovery under <dirname(ref_audio)>/emotions/.
            base_ref = os.path.join(tmp, "mana.wav")
            open(base_ref, "wb").close()
            auto_dir = os.path.join(tmp, "emotions")
            os.makedirs(auto_dir)
            sad_wav = os.path.join(auto_dir, "sad.wav")
            sad_txt = os.path.join(auto_dir, "sad.txt")
            open(sad_wav, "wb").close()
            with open(sad_txt, "w", encoding="utf-8") as f:
                f.write("Oh no, that's rough.")

            with mock.patch.object(svc, "REF_AUDIO", base_ref):
                assert client.get("/health").json()["emotion_refs"] == ["sad"]
                res = client.post("/synthesize", json={"text": "Sorry.", "emotion": "sad"})
                assert res.status_code == 200
                assert instruct_tts.calls[-1][1] == os.path.realpath(sad_wav)

    print("ok")


if __name__ == "__main__":
    run()
