# Mana Colab QLoRA

Upload one notebook to [Colab](https://colab.research.google.com/), choose a fresh Python L4 or A100 runtime, review Drive access and select a new RUN. Run cells in order. Existing directories fail closed. Interrupted runs need a new directory and a fresh runtime. No private checkout, desktop capture, credentials or Mana logs are required. Disconnect and delete the runtime when finished.

## 32B to 7B distillation

Upload [mana_32b_to_7b_distillation.ipynb](mana_32b_to_7b_distillation.ipynb) alone. This notebook requires **one A100 80GB**, Python 3.11+ and Google Drive. Check the accelerator allocation, credit balance, local disk and Drive space first. Budget space for both full model downloads, the merged student, FP16 and Q4 files locally, plus checkpoints, adapter and final GGUF on Drive. Four-bit loading still downloads the original weights. Review the dependency cell and change RUN before Run all. Grant Drive access only in a trusted runtime. Stop and delete the runtime after copying results. There is no automatic resume.

The pinned [32B teacher](https://huggingface.co/Qwen/Qwen2.5-Coder-32B-Instruct/tree/381fc969f78efac66bc87ff7ddeadb7e73c218a7) and [7B student](https://huggingface.co/Qwen/Qwen2.5-Coder-7B-Instruct/tree/c03e6d358207e414f1eca0bb1891e29f1db0e242) cards both list Apache-2.0. Preserve the applicable licenses, notices, attribution and a record of modifications for distribution. Review synthetic outputs separately. The workflow uses [Transformers Trainer](https://github.com/huggingface/transformers/blob/v4.55.4/src/transformers/training_args.py), [PEFT preparation](https://github.com/huggingface/peft/blob/v0.17.1/src/peft/utils/other.py) and [LoRA merge](https://github.com/huggingface/peft/blob/v0.17.1/src/peft/tuners/lora/model.py), then [llama.cpp conversion](https://github.com/ggml-org/llama.cpp/blob/b6500/convert_hf_to_gguf.py) and [quantization](https://github.com/ggml-org/llama.cpp/blob/b6500/tools/quantize/quantize.cpp).

1. The NF4 teacher gets 64 synthetic scenarios with 11 next-action prompts each. Prior actions are scripted public fixtures. One separate demonstration per task guides formatting. No private prompts, live tools, desktop data or third-party datasets enter this notebook.
2. Accept strict single JSON objects only. Check nested fields, exact evidence and scenario values, constrained plan wording, canonical single-file diffs, Python AST and JavaScript syntax via Node --check on stdin. Never run generated code or dispatch calls. Refuse unapproved edits and refresh stale UIA references. Stop if any task or either edit language has no accepted example. Inspect accepted.json for coverage. These are narrow synthetic labels with a known answer, not proof of general code correctness.
3. Add accepted rows only to the 1,792 public training rows. Keep 224 validation and 224 test rows separate by scenario index. Test the untouched NF4 student before attaching LoRA. Train with BF16 compute, cosine decay and answer-only labels. Restore the lowest validation loss checkpoint. Compare greedy responses on the same held-out prompts in comparison.csv. JSON and exact-match rates use all test rows, tool name and judge schema use their respective subsets. Shared templates limit generalization. Judge schema alone cannot establish truth.
4. Merge into a fresh BF16 student and export MyDrive/Mana/RUN/mana-distilled-7b-Q4_K_M.gguf plus SHA256SUMS. Verify the Drive copy and file magic. The table measures the adapter on the quantized training base. Separately qualify the merged GGUF in the target runtime before deployment.

Only offline CPU fixtures and notebook structure are tested locally. Teacher yield, Colab dependencies, accelerator fit, training, checkpoint restoration, model quality, conversion, Drive persistence and inference remain unverified. No measured improvement or cost estimate is available.

## Other models and evidence

The coder SIZE setting selects [1.5B](https://huggingface.co/Qwen/Qwen2.5-Coder-1.5B-Instruct), [7B default](https://huggingface.co/Qwen/Qwen2.5-Coder-7B-Instruct) or [14B](https://huggingface.co/Qwen/Qwen2.5-Coder-14B-Instruct). Vision uses [Qwen2.5-VL-7B-Instruct](https://huggingface.co/Qwen/Qwen2.5-VL-7B-Instruct). All four cards list Apache-2.0. The notebooks pin model and dataset revisions. Retain licenses, attribution, modification notices and any applicable NOTICE files. Dataset card licenses do not clear every underlying code fragment, screenshot or third-party right. Review before redistribution.

The offline contract extractor reads only named literals under node-bot. Compare [coding](../../node-bot/ai/coding-tool-source.js), [memory](../../node-bot/ai/memory-tool-source.js), [Elysia](../../node-bot/elysia-memory.js), [UIA](../../node-bot/ai/computer-use/index.js), [self-work](../../node-bot/self-work.js) and [judge](../../node-bot/ai/llama/goal-review.js). Elysia method examples and refusal/recovery labels are training conventions. Never dispatch generated JSON without runtime validation and approval.

Run the builder with Python 3.10+, requests and ijson in an empty output folder. It writes train.jsonl, validation.jsonl and test.jsonl and overwrites those names. Adjust --code 420 --calls 180 --repair 300 or notebook QUOTAS. Zero disables a source. Keep 2,500-4,000 total including 2,240 synthetic rows. Short quotas raise. The notebook also filters for 2,048 tokens. Default counts are 2,692 train, 224 validation and 224 test.

* [Magicoder OSS Instruct](https://huggingface.co/datasets/ise-uiuc/Magicoder-OSS-Instruct-75K) lists MIT. Use problem and solution only.
* [Hermes function calling v1](https://huggingface.co/datasets/NousResearch/hermes-function-calling-v1) lists Apache-2.0. Parse a single structured call from a five-turn transcript or teach a follow-up after a tool result.
* [CommitPackFT](https://huggingface.co/datasets/bigcode/commitpackft) lists MIT. Select Python fixes tagged mit or apache-2.0 individually, preserve repository and commit metadata and derive unified diffs.
* [ScreenSpot](https://huggingface.co/datasets/bevaya/ScreenSpot) lists Apache-2.0. All 1,272 test rows are evaluation only. Set SCREENSPOT_LIMIT to a positive integer for a shorter first-N smoke run. Normalized xyxy boxes become original-image pixel centers.

Public text stays in training. Duplicate normalized prompts are excluded across splits. Mana holds out entire scenario indices. Shared templates limit generalization claims. Pattern checks reject common credentials and control tokens but cannot prove arbitrary public data secret-free. Treat all downloaded content as untrusted. No protection against base pretraining overlap is claimed.

## Interpretation and export

Both use [PEFT quantization](https://huggingface.co/docs/peft/en/developer_guides/quantization), BF16 NF4 compute, language attention adapters, assistant-only labels and [Transformers Trainer](https://huggingface.co/docs/transformers/v4.55.4/en/main_classes/trainer) with cosine warmup and aligned validation/save steps. The untouched quantized model and lowest validation-loss adapter decode the same held-out examples greedily. Inspect comparison.csv before deployment. These scores precede merging and requantization.

Coder measures strict JSON objects, tool names on call rows, coherent judge schema on judgment rows and exact answers overall. Windows-style canvases use disjoint seeds for 2,048 training, 128 validation and 256 test scenes at 100-200% scale. See [grounding](../../node-bot/ai/computer-use/local-vision-grounder.js). Invalid unique responses miss 10-pixel accuracy and are excluded from mean distance. Exact abstention F1 requires the right negative status, grid1000 and two integer zeros. ScreenSpot has no negatives. Center distance differs from official box-hit scoring. Synthetic controls do not establish safe desktop performance.

Final cells reload BF16 weights, merge locally and build [llama.cpp b6500](https://github.com/ggml-org/llama.cpp/tree/b6500) with two CPU jobs. Its [converter](https://github.com/ggml-org/llama.cpp/blob/b6500/convert_hf_to_gguf.py) supports Qwen2.5-VL and experimental --mmproj. An isolated venv installs converter requirements. F16 text becomes Q4_K_M. Keep the F16 projector paired with the same run. Copy mana-coder-Q4_K_M.gguf or both mana-vl-Q4_K_M.gguf and mana-vl-mmproj.gguf from MyDrive/Mana/<RUN>/ to C:/Models/. Verify GGUF loading and behavior separately. Allow roughly 70 GB local scratch for 7B or 120 GB for 14B including caches, plus Drive space for checkpoints and outputs. Use A100 for 14B because BF16 weights alone exceed L4 memory.

## Planning compute units

Illustrative budgets assume one epoch, batch one, two greedy passes and connected build time. Allow 1-3 hours for 7B coder on L4 (5-15 CU) or 0.75-2 hours on A100 (9-24 CU). Vision has 3,056 generations across both passes. At roughly 3-7 seconds each plus training and export, allow 4-9 hours on L4 (20-45 CU) or 2-5 hours on A100 (24-60 CU). These are planning scenarios using rounded historical rates of 5 and 12 CU/hour respectively, not measurements or current quotes. Check [reported L4 rates](https://www.reddit.com/r/GoogleColab/comments/1c1r8aa), [historical GPU comparisons](https://upcommons.upc.edu/server/api/core/bitstreams/d11a4ffa-d48f-48d4-940e-11c4f4f0cdff/content#page=47) and the live Colab resource panel. Multiply its rate by connected hours. [Limits vary](https://research.google.com/colaboratory/faq.html). Long decoding, throttling, downloads, memory limits or interruptions can exceed these ranges. Colab installation, runtime compatibility, training, conversion, quality and Windows launch remain unverified.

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

## Serial CPU checks

Install Pillow >=10.1, nbformat and Node.js 22. From the repository root run

```powershell
python -B training/colab/test_colab.py
node --test --test-concurrency=1 --test-name-pattern='^(createCodingToolSource|isCodingToolName|listToolSchemas|propose_edit|reject nonlocal|invalid endpoint|HTTP errors|explicit units)' node-bot/test/coding-tool-source.test.js node-bot/test/local-vision-grounder.test.js
```

## Local GGUF registration and paired evaluation

Use Python 3.11+, Node 22 and Pillow >=10.1 from the Mana root. Keep each trusted 7B run in its own local directory outside the checkout. Copy its SHA256SUMS and the files below. Registration streams 1 MiB blocks, checks GGUF magic, requires exactly the listed manifest entries and creates a new relative mana-profile.json beside the files. It never starts a server, moves weights or edits settings.

| Kind | Files covered by the same SHA256SUMS |
| --- | --- |
| coder | mana-coder-Q4_K_M.gguf |
| distilled | mana-distilled-7b-Q4_K_M.gguf |
| vision | mana-vl-Q4_K_M.gguf and mana-vl-mmproj.gguf |

For older coder and vision runs, obtain hashes from the trusted export before transfer. Write one ASCII line per file with lowercase SHA256, two spaces and the exact basename. Confirm SIZE was 7B independently because other sizes share the coder filename. Never trust checksums generated solely from an unverified download. Projector pairing relies on one trusted run manifest. Hashes and headers alone cannot prove provenance, parameter count, compatibility or inference quality.

~~~powershell
$cli = 'training/colab/gguf_local.py'
python $cli register coder C:/Models/coder
python $cli register distilled C:/Models/distilled
python $cli register vision C:/Models/vision --vision-port 18947
python $cli verify vision C:/Models/vision
~~~

Use a fresh PowerShell session for each opt-in. The profile command regenerates the override from verified files so downloaded profile contents never supply executable arguments. For text, set the private Aether binary and explicit RAM and VRAM budgets as in the Windows section, clear any higher-priority model selection, then apply the following before starting Mana. Substitute distilled for coder in both places to switch students. Aether serving requires separate GPU headroom.

~~~powershell
$dir = 'C:/Models/coder'
$p = python $cli profile coder $dir | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or !$p) { throw 'Verification failed' }
$env:LLAMA_MODEL = (Resolve-Path (Join-Path $dir $p.env.LLAMA_MODEL)).Path
$env:MANA_AETHER_KV = $p.env.MANA_AETHER_KV
$env:MANA_LOCAL_ONLY = $p.env.MANA_LOCAL_ONLY
~~~

For LocalVisionGrounder use the verified server_args from the vision directory with a trusted multimodal llama-server. Apply the three values from env in the separate Mana shell as in the Windows example. Keep desktop control isolated. Live grounding can transmit unredacted pixels and cause clicks.

~~~powershell
$dir = 'C:/Models/vision'
$p = python $cli profile vision $dir --vision-port 18947 | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or !$p) { throw 'Verification failed' }
$serverArgs = $p.server_args
Push-Location $dir
try { & C:/Tools/llama/llama-server.exe @serverArgs } finally { Pop-Location }
~~~

For comparison, independently serve the matching untouched 7B base and tuned model on loopback with the same settings and their own projectors for vision. Use the actual server aliases via --base-model and --tuned-model (defaults base and tuned). Check server identity yourself. Ports and aliases do not attest loaded weights. Use new output directories.

~~~powershell
python $cli compare coder --base 8101 --tuned 8102 --out coder-results
python $cli compare distilled --base 8101 --tuned 8103 --out distilled-results
python $cli compare vision --base 8104 --tuned 18947 --tuned-model mana-vl --out vision-results
~~~

Use --limit 14 for a prefix smoke test. Full runs send the same prompts serially to base then tuned at temperature zero via /v1/chat/completions. Both text runs use the coder system prompt and 224 test rows. Vision uses 256 synthetic PNG scenes (seeds 2176 through 2431) without schema enforcement. No desktop capture, external dataset or tool execution occurs. Keep Pillow and font versions fixed and compare holdout hashes. Server nondeterminism and warmup can affect results.

report.json includes per-case measurements and report.md summarizes means and denominators. Exact compares parsed objects ignoring key order. Invalid output counts as a miss. Tool name and Node --check syntax rates cover tool and edit subsets respectively. Syntax checking never runs completions. Vision measures hits within 10 pixels on unique targets, valid-only distance, false abstention on unique targets and exact missing or ambiguous responses on negatives. Latency includes HTTP time. server_tok_s uses timings.predicted_per_second and e2e_tok_s divides usage.completion_tokens by elapsed seconds. Missing measurements are unavailable. Transport or envelope errors abort the comparison. Reports omit prompts, replies, paths and model aliases.

Run all offline Python fixtures with python -B -m unittest discover -s training/colab after installing nbformat.
