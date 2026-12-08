"""Extract embeddings from selected intervals in one approved local PCM clip."""

import json
import sys
import wave

import numpy as np
import sherpa_onnx


def main():
    model, audio_path, ranges_json = sys.argv[1:]
    groups = json.loads(ranges_json)
    with wave.open(audio_path, "rb") as audio:
        if (audio.getframerate(), audio.getnchannels(), audio.getsampwidth()) != (16000, 1, 2):
            raise ValueError("Expected mono 16 kHz PCM audio")
        if audio.getnframes() > 16000 * 120:
            raise ValueError("Recording too long")
        raw = audio.readframes(audio.getnframes())
    samples = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768
    config = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
        model=model, provider="cpu", num_threads=1, debug=False
    )
    if not config.validate():
        raise ValueError("Invalid local speaker embedding model")
    extractor = sherpa_onnx.SpeakerEmbeddingExtractor(config)
    embeddings = []
    for ranges in groups:
        waveform = np.concatenate([samples[start * 16 : end * 16] for start, end in ranges])
        stream = extractor.create_stream()
        stream.accept_waveform(sample_rate=16000, waveform=waveform)
        stream.input_finished()
        embeddings.append(list(extractor.compute(stream)) if extractor.is_ready(stream) else None)
    print(json.dumps(embeddings, allow_nan=False))


if __name__ == "__main__":
    main()
