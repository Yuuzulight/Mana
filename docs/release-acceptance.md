# Mana Windows Release Acceptance Checklist

This checklist verifies clean-machine installation, First-Run Setup Wizard onboarding (zero-terminal), and in-place Velopack updates before cutting a public Windows release.

## 1. Build & Stage Validation (Build Machine)

1. Build the release package (including portable Kokoro voice Python):
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-release.ps1 -Version 1.0.0
   ```
   Pass `-SkipVoicePython` only for fast smoke builds when testing without portable voice Python.
2. Run the automated staged-layout & upgrade-persistence verifier:
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/verify-release-acceptance.ps1 -RequireVoicePython
   ```
   Confirm it reports `Acceptance checks PASSED.` and verifies:
   - `.installed`, `ManaNativeLauncher.exe`, `node_bin\node.exe`, `node-bot\`, `plugins\`, `tts-service\`, and `windows-native-launcher\assets\turn\smart-turn-v3.2-cpu.onnx` are present.
   - `portable-python\tts-service\python.exe` is present (when `-RequireVoicePython` is passed).
   - `tools\searxng`, `windows-native-launcher\assets\avatar\model*`, `node-bot\.env`, and `node-bot\data` are **absent**.
   - `MANA_USER_DATA_DIR` user files persist byte-for-byte across a `v1.0.0` -> `v1.0.1` app-dir swap.

## 2. Clean Windows Machine Install

Test on a clean Windows 10/11 VM or account **without** pre-installed `node`, `python`, or `git`:

1. Copy `Mana-win-Setup.exe` from `release-artifacts\` onto the clean machine and run it.
2. Confirm Mana installs under `%LOCALAPPDATA%\Mana` (Velopack app directory) and launches without opening a console window or prompting for UAC.
3. Verify the tray icon appears and `ManaNativeLauncher` reports `Backend`, `Memory search`, and `Web search` starting cleanly.
4. Confirm `%LOCALAPPDATA%\Mana\logs\backend.log` is created and shows `node-bot` booting via `node_bin\node.exe`.

## 3. First-Run Setup Wizard & Clean-Machine Voice Setup

On first launch (before models/avatar are configured), confirm the **Mana Setup Wizard** opens automatically:

1. **Card 1 — Local AI & Voice**
   - Verify Kokoro status shows either:
     - `Kokoro TTS: Bundled portable runtime ready` (when built with portable voice Python, and **Set up Voice** shows `Voice Ready` disabled), **or**
     - `Kokoro TTS: Not set up yet — click 'Set up Voice'` (when built without portable voice Python).
   - If testing a build without bundled portable Python on a machine with Python 3.11+: click **Set up Voice**, confirm progress updates appear, and verify `%LOCALAPPDATA%\Mana\venvs\kokoro\Scripts\python.exe` is created and status flips to `Voice Ready`.
   - Click **Scan PC for GGUF Models** or **Choose GGUF File...** (or drop a `.gguf` into `%LOCALAPPDATA%\Mana\models`) and verify LLM status turns green (`Ready`).
2. **Card 2 — Live2D Runtime (Cubism Core Native)**
   - Click **Open Live2D SDK Page** or drag-and-drop the downloaded `CubismSdkForNative-*.zip` / `Live2DCubismCore.dll` onto the wizard window.
   - Confirm status updates to `Cubism Core Native: Installed and ready` and `%LOCALAPPDATA%\Mana\native\cubism-core\Live2DCubismCore.dll` exists.
3. **Card 3 — Desktop Avatar**
   - Drag-and-drop (or click **Import Live2D Avatar ZIP...**) a Live2D avatar ZIP (e.g. DeepSeek-chan).
   - Confirm status updates to `Live2D Model: Found (...)` and the Live2D avatar renders on the desktop overlay.
4. Check **Don't show automatically on startup** if desired, click **Finish**, and confirm voice input (microphone / wake word) + Kokoro TTS reply + avatar lip-sync work end-to-end.

## 4. In-Place Velopack Update (`v1.0.0` -> `v1.0.1`)

1. Build a `v1.0.1` release into a local feed directory (or GitHub Release):
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-release.ps1 -Version 1.0.1 -OutDir C:\mana-feed
   ```
2. Point the running `v1.0.0` install at the feed (for local testing, set `MANA_UPDATE_REPO_URL=C:\mana-feed` in `%LOCALAPPDATA%\Mana\mana.env` and restart Mana).
3. Open tray menu -> **Maintenance** -> **Check for updates...**.
4. Confirm the prompt shows `Mana 1.0.1 is available (currently 1.0.0)` and click **Yes**.
5. Verify the update sequence completes cleanly:
   - Download finishes in the background before any running services stop.
   - `node-bot` and any spawned child services exit cleanly (no lingering `node.exe` or Python service processes locking files in the app directory).
   - The single-instance mutex is released before restart so the newly launched `v1.0.1` window does **not** exit immediately.
   - After relaunch, tray -> **Maintenance** -> **Check for updates...** reports `You're already on Mana 1.0.1`.
   - Confirm all user data in `%LOCALAPPDATA%\Mana` (`mana.env`, `node-bot-data\`, `avatars\`, `models\`, `venvs\`, `native\`, `logs\`) is intact and settings/chat history survived the update.
