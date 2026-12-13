# First-run local AI on Apple Silicon

The Apple Silicon Mana v2 DMG includes native Node and a Mana-built Whisper CLI. The first-run wizard uses the existing local, admin-authenticated setup API. It downloads llama.cpp and the selected model files on demand. Production setup runs without Homebrew, Rosetta, PowerShell, Xcode or an external Node installation. The DMG requires macOS 13.3 or newer, which is the deployment target of the pinned llama.cpp binaries.

On a 24 GB Mac, start with Qwen3 4B Q4_K_M at 8,192 tokens. The wizard also offers Qwen3 8B Q4_K_M as the quality choice. The files are about 2.50 GB and 5.03 GB respectively. Weights, context cache, Whisper and other apps share unified memory. Mana reserves shared memory for chat without turning off Metal offload. Explicit `LLAMA_CONTEXT`, `LLAMA_CONTEXT_CAP` and `LLAMA_NGL` overrides retain precedence. Whisper Base Multilingual is about 148 MB and supports English, Mandarin Chinese and automatic language detection. An explicit `WHISPER_MODEL` or `WHISPER_LANGUAGE` remains authoritative.

## Test on your 24 GB Mac

1. Open the **Apple Silicon backend provisioning** workflow run for the pull request and download **mana-macos-arm64-test-dmg**. Unzip the Actions artifact, mount the DMG and copy `Mana.app` to `/Applications`. The test DMG is unsigned. Release packaging uses Mana's existing signing and updater configuration.
2. For a clean first-run check without touching existing Mana data, launch the test app with a separate data directory from Terminal. Quit any existing Mana instance first so the test uses its own local backend.

   ```sh
   export MANA_TEST_DATA="$(mktemp -d "$HOME/mana-first-run.XXXXXX")"
   MANA_USER_DATA_DIR="$MANA_TEST_DATA" /Applications/Mana.app/Contents/MacOS/mana-desktop
   ```

3. In **Setup Checklist → Install Local Backends**, install llama.cpp, Qwen3 4B, whisper.cpp and Whisper Base Multilingual. Watch the progress bars complete, then select **Mandarin Chinese** under **Whisper language**. Send a chat message. Quit Mana using its tray menu and reopen with the same command. The wizard should show the installed runtimes and model.
4. To check interruption recovery, start the 8B download, quit Mana while it is downloading, reopen with the same data directory and retry. Qwen3 4B should still work until you finish provisioning and select 8B. Existing model files should still be present in the isolated data directory.

### Repeatable hardware smoke test

From a checkout of the feature branch, run the smoke script against the installed app. Use PCM WAV recordings containing recognizable English and Mandarin speech. To generate fixtures with macOS voices, first run `say -v '?'` and choose installed voices with English and Chinese locales. The commands below use Samantha and Tingting. If a voice is missing, install it under **System Settings → Accessibility → Spoken Content** or substitute a voice from the list.

```sh
say -v Samantha -o /tmp/mana-en.aiff 'The local speech test is ready.'
say -v Tingting -o /tmp/mana-zh.aiff '你好，语音识别测试已经准备好了。'
afconvert -f WAVE -d LEI16@16000 -c 1 /tmp/mana-en.aiff /tmp/mana-en.wav
afconvert -f WAVE -d LEI16@16000 -c 1 /tmp/mana-zh.aiff /tmp/mana-zh.wav
bash scripts/smoke-macos-backends.sh --default /Applications/Mana.app /tmp/mana-en.wav /tmp/mana-zh.wav
```

Use `--quality` to repeat with 8B. Use `--runtimes-only /Applications/Mana.app` to check the binaries and Metal device discovery without downloading model weights. The script uses the app's bundled Node, writes to a fresh temporary data directory and prints that directory on exit. The full test asserts a real chat response, GPU layer offload, the 8K context configuration, and transcriptions in both languages. Run the full test with other large model processes stopped so they do not compete for unified memory.

## Release pins and verification

| Artifact | Pin and verification |
| --- | --- |
| llama.cpp for macOS ARM64 | GitHub release b13098, asset `llama-b13098-bin-macos-arm64.tar.gz`. The 17,239,529-byte archive was downloaded and its SHA-256 matched GitHub metadata. The tar contains `llama-b13098/`, ARM64 Mach-O executables and versioned dylib symlinks. Mana checks for an `MTL` device before activating it. |
| whisper.cpp for macOS ARM64 | Upstream v1.9.6, commit `96ec4d9823e9d0211944172da35f9f29134af990`. The release has no macOS CLI archive and the b5907 XCFramework supplies libraries. Mana CI verifies the exact source tarball, builds a static ARM64 CLI with embedded Metal support and generates a SHA-256 manifest from the archive bundled into the app. |
| Node for macOS ARM64 | Official Node v22.23.5 archive. The downloaded bytes matched the published SHA-256. |
| GGUF and Whisper weights | Hugging Face revision URLs and LFS hashes are pinned in `node-bot/first-run-setup.js`. The 4B, 8B and multilingual base hashes and sizes were checked against the published metadata. Mana verifies the downloaded bytes during installation. |

Runtime downloads and extraction stay in private staging directories. Publication uses an atomic pointer to a verified build. Interrupted downloads and unreferenced build folders cannot become active, and the next install can recover them. Mana retains the previous llama.cpp generation for startup rollback and refuses an automatic downgrade below the recorded build. Existing model files, explicit configuration and hand-installed runtimes remain on disk. Runtime and model files are under `~/Library/Application Support/Mana/tools` in the standard installed layout. When Local-only mode is enabled, use Connection settings to allow a download before requesting provisioning.

Linux CI can check archive integrity and parser behavior, but can't exercise Metal, Gatekeeper or the macOS DMG. The Apple Silicon Actions job verifies native runtime startup and produces the DMG when it passes. If the hosted runner has no Metal device, the job verifies that Mana refuses llama.cpp activation and leaves the GPU check to the physical Mac. The 24 GB physical-machine results belong in the PR test record after running the hardware smoke test.

Sources [llama.cpp b13098](https://github.com/ggml-org/llama.cpp/releases/tag/b13098), [whisper.cpp v1.9.6](https://github.com/ggml-org/whisper.cpp/releases/tag/v1.9.6), [whisper.cpp b5907](https://github.com/ggml-org/whisper.cpp/releases/tag/b5907), [Node v22.23.5 checksums](https://nodejs.org/dist/v22.23.5/SHASUMS256.txt).
