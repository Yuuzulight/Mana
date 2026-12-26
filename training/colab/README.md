# Mana Colab recipes

These standalone notebooks are experiments. No GPU run, installation, dataset download, training, quality result, conversion, credit charge or Windows model launch was validated here. Upstream packages and model revisions can change. Record exact revisions and package versions before reproducing a run.

## Start one notebook

1. Read the model terms first. [Qwen2.5-VL-3B-Instruct](https://huggingface.co/Qwen/Qwen2.5-VL-3B-Instruct/blob/main/LICENSE) has a **research license**. Check eligibility before use or distribution. [Qwen2.5-Coder-1.5B-Instruct](https://huggingface.co/Qwen/Qwen2.5-Coder-1.5B-Instruct) is Apache 2.0. Preserve applicable notices.
2. In [Colab](https://colab.research.google.com/) choose File > Upload notebook and select just the desired ipynb. Review the code before granting Drive access. Use a dedicated account with space for the base, checkpoints and export. No Mana checkout, credentials, screenshots or logs are needed.
3. Runtime > Change runtime type > Python 3. Select L4 for either small run, A100 for more vision headroom or H100 for coder if offered. Use a fresh runtime for each notebook. Check the current compute unit rate before connecting.
4. Run the install cell once. Runtime > Restart session. Run from the Drive cell onward in order. Authorize the mount at /content/drive. Outputs live under MyDrive/Mana/<RUN>. Keep external data disabled initially. If memory runs short, reduce vision max_pixels or use a larger runtime with a new RUN.
5. After disconnect, reinstall in a fresh runtime, restart and repeat with the same data, software and RUN. Trainer resumes the latest checkpoint every ten optimizer steps, retaining two. If a write was interrupted, explicitly set resume to the last complete checkpoint directory. Only load trusted checkpoints. An adapter alone lacks optimizer state.
6. Review held-out metrics before running the export cell. Download only finished artifacts, then Runtime > Disconnect and delete runtime. Re-evaluate exported weights separately before enabling actions.

### Estimate compute units

Use the rate R shown for the actual runtime in units/hour. For planning, budget R times connected hours including setup, evaluation, export and idle time. [Colab limits and availability vary](https://research.google.com/colaboratory/faq.html). These scenarios use assumed elapsed times, not benchmarks or quoted rates.

| Recipe | One epoch at effective batch 4 | Illustrative elapsed assumptions | Units |
| --- | --- | --- | --- |
| Vision L4/A100 | 160 images, 40 steps | 15 min setup + 40 x 30 s + 10 min eval/merge | 0.75 R |
| Coder L4/A100/H100 | 396 examples, 99 steps | 15 min setup + 99 x 5 s + 20 min eval/export | 0.721 R approximately |

For example at a hypothetical 6 units/hour that is 4.5 and about 4.33 units. Substitute measured seconds per optimizer step after logging starts. Add conversion time if still connected. A faster GPU may cost more per hour.

## What is measured

- Vision uses [PEFT LoRA](https://huggingface.co/docs/peft/en/developer_guides/lora) on language attention only and the [Qwen processor](https://huggingface.co/Qwen/Qwen2.5-VL-3B-Instruct). The system prompt and four-field response follow [LocalVisionGrounder](../../node-bot/ai/computer-use/local-vision-grounder.js). Example {"status":"unique","unit":"grid1000","x":500,"y":500}. Scale independently by (dimension - 1)/1000 and round half up. Normalized fractions use 0 through 1. Client pixel integers must be inside [0,width) and [0,height). Missing and ambiguous targets never authorize clicks. The Python grader intentionally rejects float literals for integer units even when integral. Unique misses count against 10-pixel accuracy. Mean distance excludes invalid responses. Negative examples use exact abstention objects.
- Synthetic Windows-style grids hold out seeds, with shared templates. [ScreenSpot](https://huggingface.co/datasets/bevaya/ScreenSpot) is Apache 2.0 per mirror card, test only, pixel xyxy in this mirror. SCREENSPOT evaluates the first 16 separately. [WaveUI](https://huggingface.co/datasets/agentsea/wave-ui) uses train only and assumes pixel xyxy per viewer examples. Verify source coordinates, [each original license](https://huggingface.co/datasets/agentsea/wave-ui/blob/main/LICENSE.md), privacy and split overlap before setting WAVE_SOURCES to a tuple of reviewed exact source names. Streaming can fetch mixed-source shards. Only enable if permitted. The loader filters the first 16 records and may yield none. Name filtering cannot prove independence. Never use benchmark-derived sources for training.
- Coder uses [Unsloth QLoRA and GGUF export](https://unsloth.ai/docs/basics/running-and-saving-models/saving-to-gguf). Exact JSON grading rejects duplicate keys, extra prose, wrong types and extra fields. The 44 held-out prompts vary identifiers within the same templates. This measures formatting, not autonomous coding ability. The JSON name/arguments envelope represents the inner call only. Native tool framing and actual execution require separate tests.
- The builder reads only fixed public source files, extracting exact allowlisted literals and synthesizing arguments for [self-work](../../node-bot/self-work.js), [judge](../../node-bot/ai/llama/goal-review.js), [memory](../../node-bot/ai/memory-tool-source.js) and [UIA](../../node-bot/ai/computer-use/index.js). [Elysia](../../node-bot/elysia-memory.js) get/put examples describe decimal-string method arguments, separate from public memory tools. Never dispatch generated JSON directly. The embedded notebook snapshot uses the same generator. Regenerate local train.jsonl and test.jsonl in an empty output directory by invoking build_mana_dataset.py by absolute path. Existing output names are overwritten.

## Vision conversion

Copy the complete merged folder to a Linux host with a current [llama.cpp checkout](https://github.com/ggml-org/llama.cpp/discussions/14357). From that checkout with merged beside it, in a fresh virtual environment run

```bash
python -m pip install -r requirements.txt
python convert_hf_to_gguf.py ../merged --outtype f16 --outfile mana-vl-f16.gguf
python convert_hf_to_gguf.py ../merged --mmproj --outtype f16 --outfile mana-vl-mmproj.gguf
cmake -S . -B build -DGGML_CUDA=OFF
cmake --build build --target llama-quantize -j 1
build/bin/llama-quantize mana-vl-f16.gguf mana-vl-Q4_K_M.gguf Q4_K_M
```

Keep this projector with this model. If conversion rejects the architecture or projector, stop and retain the merged directory. Do not substitute another projector.

## Windows PowerShell from the Mana root

Use separate sessions for each recipe with an already configured Mana install. Adjust paths to real files. These settings were checked against source and focused fixture tests only.

**Coder.** Copy the exported GGUF into C:/Models. [Aether architecture](https://github.com/Yuuzulight/Aether/blob/0100f46831838d6aa4eb51e9a36e707afdb423d4/ARCHITECTURE.md) documents Qwen2 and Q4_K/Q6_K support. [Mana server config](../../node-bot/ai/llama/server-config.js) requires a local text model, explicit executable, free port and bounded memory. AQ4_0 here applies to KV. Adjust example budgets for available headroom.

```powershell
$env:LLAMA_SERVER_BIN = (Resolve-Path C:/Tools/Aether/aether-cli.exe -ErrorAction Stop).Path
$env:LLAMA_MODEL = (Resolve-Path C:/Models/mana-coder-Q4_K_M.gguf -ErrorAction Stop).Path
$env:MANA_LOCAL_ONLY = '1'
$env:MANA_AETHER_KV = 'aq4_0'
$env:MANA_AETHER_VRAM_MB = '4096'
$env:MANA_AETHER_RAM_MB = '4096'
$env:LLAMA_SERVER_PORT = '57670'
npm --prefix node-bot start
```

Check the launched --model path. Saved model settings or dedicated profile choices may override the default. Select the exported file explicitly in Mana if necessary. Confirm valid tool framing on harmless requests before enabling self-work.

**Vision.** Use a separate llama.cpp server with multimodal support. In terminal one run

```powershell
& C:/Tools/llama/llama-server.exe -m C:/Models/mana-vl-Q4_K_M.gguf --mmproj C:/Models/mana-vl-mmproj.gguf --host 127.0.0.1 --port 18947 -a mana-vl -c 4096 -np 1
```

In terminal two use a dedicated trusted test application and the .NET 10 Windows Desktop SDK per the [UIA guide](../../node-bot/ai/computer-use/README.md).

```powershell
dotnet build node-bot/ai/computer-use/helper -c Release -m:1 -p:UseSharedCompilation=false -p:NuGetAudit=false --source .
if ($LASTEXITCODE) { throw 'Helper build failed' }
$env:MANA_WINDOWS_UIA_EXE = (Resolve-Path C:/Tools/TestCanvas.exe -ErrorAction Stop).Path
$env:MANA_WINDOWS_UIA = '1'
$env:MANA_WINDOWS_LOCAL_VLM = '1'
$env:MANA_WINDOWS_VLM_ENDPOINT = 'http://127.0.0.1:18947/v1/chat/completions'
$env:MANA_WINDOWS_VLM_MODEL = 'mana-vl'
npm --prefix node-bot start
```

Enable Desktop Control for the test chat and approve only the isolated app. A complete UIA miss can send unredacted client pixels to loopback and trigger an actual click. Dry runs skip vision. Check server schema support and warm latency against the 8-second deadline first. Stop processes and close the temporary shells to discard these environment overrides.

## CPU checks

With Pillow and nbformat installed, run from repository root

```powershell
python -B training/colab/test_colab.py
node --test --test-concurrency=1 --test-name-pattern='^(explicit local Aether|invalid or unbounded|reject nonlocal|invalid endpoint|HTTP errors|explicit units)' node-bot/test/aether-kv.test.js node-bot/test/local-vision-grounder.test.js
```
