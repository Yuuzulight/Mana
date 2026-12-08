# Local speaker labels for audio attachments

Attach a single-mic WAV, MP3, or M4A and select **Label speakers locally in this recording** before you send. Mana uses the approved recording to match anonymous labels such as Speaker 1 and Speaker 2 to the local Whisper transcript. Labels are assigned within each recording. Segments without a clear assignment stay unlabeled.

Use the CPU build of [Sherpa-ONNX](https://github.com/k2-fsa/sherpa-onnx/releases) with its `sherpa-onnx-offline-speaker-diarization` executable. Keep the executable with the runtime libraries from the release. The tested build is v2.0.3 on Linux x64.

Set these environment options for the Mana backend to absolute local paths, then restart it.

| Option | Local file |
| --- | --- |
| `MANA_DIARIZATION_BIN` | The Sherpa-ONNX offline speaker diarization executable |
| `MANA_DIARIZATION_SEGMENTATION_MODEL` | `model.onnx` from [the Pyannote 3.0 segmentation bundle](https://github.com/k2-fsa/sherpa-onnx/releases/tag/speaker-segmentation-models) |
| `MANA_DIARIZATION_EMBEDDING_MODEL` | [WeSpeaker English VoxCeleb ResNet34 ONNX](https://github.com/k2-fsa/sherpa-onnx/releases/tag/speaker-recongition-models) |

Audio attachment approval and limits still apply. Speaker labeling adds processing time only to recordings sent with the option enabled. Sherpa-ONNX reads the temporary local PCM file. Mana sends only the transcript and labels as chat context, and removes the PCM staging file when processing finishes.
