# Local speaker labels for audio attachments

Attach a single-mic WAV, MP3, or M4A and select **Label speakers locally in attached audio** before you send. Mana uses the approved recording to match anonymous labels such as Speaker 1 and Speaker 2 to the local Whisper transcript. Labels are assigned within each recording. Segments without a clear assignment stay unlabeled.

Use the CPU build of [Sherpa-ONNX](https://github.com/k2-fsa/sherpa-onnx/releases) with its `sherpa-onnx-offline-speaker-diarization` executable. Keep the executable with the runtime libraries from the release. The tested build is v2.0.3 on Linux x64.

Set these environment options for the Mana backend to absolute local paths, then restart it.

| Option | Local file |
| --- | --- |
| `MANA_DIARIZATION_BIN` | The Sherpa-ONNX offline speaker diarization executable |
| `MANA_DIARIZATION_SEGMENTATION_MODEL` | `model.onnx` from [the Pyannote 3.0 segmentation bundle](https://github.com/k2-fsa/sherpa-onnx/releases/tag/speaker-segmentation-models) |
| `MANA_DIARIZATION_EMBEDDING_MODEL` | [WeSpeaker English VoxCeleb ResNet34 ONNX](https://github.com/k2-fsa/sherpa-onnx/releases/tag/speaker-recongition-models) |

Audio attachment approval and limits still apply. Speaker labeling adds processing time only to recordings sent with the option enabled. Sherpa-ONNX reads the temporary local PCM file. Mana sends only the transcript and labels as chat context, and removes the PCM staging file when processing finishes.

## Label your own voice

In a local Python virtual environment, install `sherpa-onnx==1.13.3` and NumPy. Set `MANA_VOICE_EMBEDDING_PYTHON` to that environment's Python executable and restart Mana. Voice matching uses the same local embedding model configured above.

In **Settings → Voice**, choose a WAV, MP3, or M4A containing only your voice, up to 30 seconds long, then approve the sample for enrollment. Include at least four seconds of clear speech. Mana keeps one local embedding and its model fingerprint and removes the staged audio. Use **Clear voice profile** in the same settings to delete the embedding.

When you opt in to speaker labels on an attachment, a confident match can appear as **You**. Other speakers keep anonymous labels, and uncertain speech stays anonymous. Matching never serves as authentication. If you change the model, enroll again.

Advanced matching settings are `MANA_VOICE_MATCH_MIN_SIMILARITY` (default `0.80`) and `MANA_VOICE_MATCH_MARGIN` (default `0.10`). The latter is the required similarity lead over the next candidate. Raise them if you want the matching to abstain more often.
