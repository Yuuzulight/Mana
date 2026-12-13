# First-Run Auto-Detection & Verified Setup (#488)

Mana automatically detects your local AI hardware, existing binaries, and locally stored models on first run and offers one-click installation or adoption directly inside the Windows launcher's **Setup Checklist** (`FirstRunWizardForm`).

## What Mana Auto-Detects (`GET /setup/backends`)

1. **Hardware & Recommendation Tier**
   - Detects GPU vendor, model name, VRAM, and CUDA support (or falls back to system RAM / CPU).
   - Recommends a model tier matching `LLAMA_MODEL_PROFILES`:
     - `fast` (`< 5 GB` LLM VRAM headroom or `< 16 GB` RAM)
     - `default` (`5–8 GB` VRAM or `16–32 GB` RAM)
     - `quality` (`8 GB+` VRAM or `32 GB+` RAM)
   - Recommends a `llama.cpp` build variant (`cuda`, `vulkan`, or `cpu`).

2. **Local Inference & Speech Backends**
   - **`llama.cpp`**: Checks `tools/llama/active.json`, `LLAMA_SERVER_BIN`, `LLAMA_BIN`, `tools/llama/`, `PATH`, and common Windows install directories.
   - **Whisper (`whisper.cpp`)**: Checks `WHISPER_BIN`, `tools/whisper/`, `tools/whisper-cuda/`, `PATH`, and `ggml-*.bin` models under `tools/whisper/`.
   - **Chat GGUF Model**: Checks your configured `selectedModelPath` / `LLAMA_MODEL`, `tools/llama/`, and common external local AI model directories:
     - `~/.lmstudio/models`
     - `~/.cache/lm-studio/models`
     - `~/jan/models`
     - `~/.ollama/models`
     - `%USERPROFILE%\Downloads`
     - `%LOCALAPPDATA%\Mana\models` (or `MANA_MODELS_DIR`)
   - **External Local AI Runtimes**: Non-blocking detection of Ollama, LM Studio, Jan, and ComfyUI (folders and loopback health endpoints).

## Pinned SHA-256 Verification (`FIRST_RUN_CATALOG`)

Every one-click download in `node-bot/first-run-setup.js` (`POST /setup/backends/install`) is verified before activation:

- **Fail-closed hash requirement**: `downloadAndVerifyArtifact` validates a 64-character SHA-256 digest before starting any HTTP transfer.
- **Atomic staging**: Downloads stream into `<destDir>/.staging/<filename>.part` while computing SHA-256 incrementally. Any HTTP error or hash mismatch deletes the `.part` file and fails closed; only an exact match is atomically renamed into `<destDir>/<filename>`.
- **`llama.cpp` builds**: Delegated to `node-bot/llama-builds.js` (`installVariant`), verifying official GitHub Release SHA-256 digests (`cudart` + `llama-server` archives), running `llama-server --version` as a smoke test, and updating `tools/llama/active.json`.
- **GGUF & Whisper models**: Pinned in `FIRST_RUN_CATALOG` (`gguf-fast`, `gguf-default`, `gguf-quality`, `whisper-model-base-en`, `whisper-model-base`, `whisper-model-turbo`, `whisper-bin-cpu`, `whisper-bin-cuda`). After a GGUF install completes, Mana automatically selects the downloaded model path.

## Adopting Existing Local Models (`POST /setup/backends/configure-detected`)

If Mana finds an existing `.gguf` file on disk (for example in LM Studio, Jan, or Downloads) or a running local OpenAI-compatible runtime (such as Ollama or LM Studio), click **Use detected** in the Setup Wizard to adopt it immediately without re-downloading.

## Security

- All `/setup/backends*` routes are rate-limited (`express-rate-limit`), require admin authentication (`checkAdminAuth`), and reject satellite device tokens (`403`).
- `POST /setup/backends/install` and `POST /setup/backends/configure-detected` additionally require a local admin request from the host PC (`isLocalAdminRequest`) and reject path traversal segments.

## Apple Silicon

See [First-run local AI on Apple Silicon](macos_backend_provisioning.md) for the Mana v2 DMG, pinned runtimes and 24 GB hardware smoke test.
