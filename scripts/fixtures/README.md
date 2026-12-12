`windows-smoke-speech.flac` is generated speech for the packaged Windows Whisper test. It contains no microphone recording.

```sh
ffmpeg -f lavfi -i 'flite=text=The blue lantern is beside the wooden bridge. The river is calm today.:voice=slt' \
  -af apad=pad_dur=0.65 -ar 16000 -ac 1 -c:a flac windows-smoke-speech.flac
```

The smoke checks this file's SHA-256 before creating the WAV, MP3, and M4A copies with the pinned CI FFmpeg build.
