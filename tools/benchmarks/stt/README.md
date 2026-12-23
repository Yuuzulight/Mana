# Local STT evaluation (#1621)

Run from tools/benchmarks/stt on CPython 3.14.5. No production changes.
For a serial, standard-library-only test use `python -B -m unittest -v`.
Tests generate silent PCM in temporary storage and replay invented outputs.
Fixture timings measure harness overhead only. Never rank fixtures.

## Delta audit at b7f87726

* node-bot/whisper-discovery.js prefers an existing WHISPER_MODEL, then
  WHISPER_MODEL_PROFILE and discovered files (base.en first, multilingual
  preferred for non-en including auto, #1059). D:\Mana\node-bot\.env on
  this host points at ggml-large-v3-turbo-q5_0.bin and whisper-cuda Release
  whisper-cli.exe, threads 2. The sibling whisper-server.exe exists.
  This is configuration evidence only. Recheck effective overrides before running.
* node-bot/server.js, ai/whisper-server-runtime.js and ai/speech-runtime.js
  use a resident whisper.cpp server (8093) for final and partial requests
  with CLI fallback. Server best-of 5, beam 5, no-speech .45, temperature 0,
  carry initial prompt, 2 threads (gaming cap 2). CPU normally reloads
  between requests, CUDA skips reload. WHISPER_LANGUAGE overrides Settings
  (default en). Parakeet is opt-in.
* whisper-prompt.js (#667) seeds Singapore English, Mana and wake up
  (exact base in backends.py), adds sanitized names, frequent terms,
  saved words and WHISPER_VOCABULARY within 30 terms/450 characters.
  WHISPER_PROMPT replaces it. Freeze the approved effective prompt in
  a private lock for production parity. The harness never reads memory.
* DictationService.cs passes the backend result through DictationCleaner
  (#849). Score raw text first. Only report cleanup when separately
  supplied. Keep upload/output deletion (#1044) intact. CLI sidecars
  live in a temporary directory. Like frontier-2026/voice-shootout.js,
  missing measurements cannot qualify a candidate.

## Private manifest schema

Keep manifests, locks, audio, reports and personal vocabulary outside Git.
Use licensed public or explicitly consented local recordings only. Keep
license/consent, source revision and split assignment in a private ledger.
Use opaque metadata labels. SHA-256 covers the complete file bytes.
Example shape (replace digest and remove fixture for real data)

```json
{"revision":"corpus-v1","clips":[
 {"audio":"clips/01.wav","sha256":"64 lowercase hex digits","reference":"Mana 你好",
  "language":"zh","scenario":"switch","split":"test","code_switch":true,
  "wake":["Mana"],"names":[],"timestamps_ms":[[0,800]],
  "fixture":{"text":"Mana 你好","timestamps_ms":[[10,800]]}}
]}
```

Required fields are revision, nonempty clips and each audio (relative to
manifest or absolute), sha256, reference (empty for silence), language,
scenario and split. Others are optional except fixture.text for replay.
Use JSON booleans for code_switch and runtime server/reload flags.
Supply names and wake as arrays of nonempty lexical strings. Reference
and hypothesis timestamps_ms must be arrays of nonoverlapping, ordered
[start, end] pairs within the WAV duration, including both endpoints.
All boundaries and wrapper timings must be finite nonnegative JSON numbers.
Omit unsupported fields. Invalid wrapper values fail the run without
including the offending value in diagnostics or reports.

Use 16 kHz mono signed 16-bit PCM WAV. Freeze order, manifest hash and
speaker-disjoint splits before testing. Include clean/noisy/distant,
Singapore English/Singlish, English-Mandarin switches, Japanese, commands,
long audio and silence. Use a test-only manifest for final comparisons.
Run `python -B bench.py C:\STT\fixture.json --out C:\STT\smoke`
for replay. Each output folder must be new.

## Deferred Windows RTX 5080 run

Only after Rin releases the GPU and hardware execution is authorized.
Verify Windows 11, Ryzen 7 5800X, 32 GiB and RTX 5080 16 GiB at index 0.
Check actual runtime build, model identity, license, revision, quantization,
device support and available memory before installing anything. No weights
are fetched. Use an isolated environment and trusted offline executables.
The first two prompts below take verified build and model revision strings.
Freeze the resulting lock and compare hashes before reusing it.

```powershell
Get-CimInstance Win32_OperatingSystem | Select-Object Caption,TotalVisibleMemorySize
Get-CimInstance Win32_Processor | Select-Object Name
nvidia-smi --query-gpu=index,name,memory.total,driver_version --format=csv
python -m pip install -r requirements.txt
$root = 'C:\STT'
$exe = 'D:\Mana\tools\whisper-cuda\Release\whisper-server.exe'
$model = 'D:\Mana\tools\whisper\models\ggml-large-v3-turbo-q5_0.bin'
$lock = @{
 backend='mana'; device='cuda'; precision='q5_0'; server=$true
 version=(Read-Host 'Verified whisper.cpp build'); revision=(Read-Host 'Verified model revision')
 exe=$exe; model=$model; threads=2; language='en'; profile='personalized'
 exe_sha256=(Get-FileHash $exe).Hash.ToLowerInvariant()
 model_sha256=(Get-FileHash $model).Hash.ToLowerInvariant()
 prompt=[IO.File]::ReadAllText("$root\effective-prompt.txt")
}
$lock | ConvertTo-Json | Set-Content -Encoding utf8 "$root\mana.json"
python -B bench.py "$root\test.json" --backend mana --lock "$root\mana.json" --warmups 1 --repeats 3 --workload isolated --out "$root\mana-gpu"
$lock.backend='large-v3-turbo'
$lock.profile='controlled'
$lock.language='auto'
$lock.Remove('prompt')
$lock | ConvertTo-Json | Set-Content -Encoding utf8 "$root\turbo.json"
python -B bench.py "$root\test.json" --backend large-v3-turbo --lock "$root\turbo.json" --out "$root\turbo-gpu"
$lock.device='cpu'
$lock | ConvertTo-Json | Set-Content -Encoding utf8 "$root\cpu.json"
python -B bench.py "$root\test.json" --backend large-v3-turbo --lock "$root\cpu.json" --out "$root\turbo-cpu"
```

These compare settings on the same model. For other supported precisions
change model, revision, precision and hash together. Reuse the same prompt
and language across controlled comparisons. For cold CLI set server false,
replace exe and hash with whisper-cli and use --warmups 0. Compare prefix
WAVs against final clips in separate manifests for partial stability.
This exercises fallback explicitly, not automatic failover or native streaming.
Repeat each isolated command with --workload llm-tts-avatar and a new
--out while independently running the same fixed concurrent workload.

## Adapter contract and limits

* mana and large-v3-turbo launch a dedicated loopback server on an ephemeral
  port. Server load ends at /health readiness. Reset after inference is
  outside request latency. CLI process latency includes load. Avoid using
  private prompts on CLI where arguments may be visible.
* parakeet-tdt-0.6b-v3 uses Mana's -otxt interface. Require a verified
  CPU-only parakeet-cli build and GGML model. CUDA selection unverified.
* cohere-transcribe-2, cohere-transcribe-2-nano and qwen3-asr-0.6b need
  independently verified offline executable wrappers. Set protocol to
  json-v1 in the same lock shape, model to a pinned model file or bundle
  manifest, exe to the wrapper. Send one UTF-8 JSON object on stdin with
  config and audio path. Return one object on stdout with text, optionally
  cleaned, timestamps_ms, load_ms, ttfp_ms and eos_to_final_ms. Wrappers
  must enforce artifact hashes, device and precision, synchronize GPU
  before returning, avoid logging content and remove temporary files.
  No vendor implementations or support claims are bundled.
* Missing locks/runtimes produce unsupported reports. Runtime errors
  stop the run. OOM count covers detected memory errors and explicit CLI
  out-of-memory diagnostics only. Investigate server failures separately.
  Verify actual GPU dispatch independently. Synchronous final responses
  bound wall time, not kernel timing. Batch EOS is submission of the full
  clip. TTFP is absent without real partial events.
* results.json contains summary, cohort counts and sample rows.
  summary.csv, samples.csv and summary.md provide flat views. Missing
  values are unavailable. Tree RSS sums working sets (shared pages may
  repeat), NVML sums compute allocations by PID at 100 ms intervals.
  Windows WDDM may hide VRAM. Sampling can miss short peaks. Baseline
  precedes launch, peaks include startup and warmups. Reject incomplete
  telemetry for resource decisions. Only successful measured passes
  enter nearest-rank percentiles. RTF is elapsed divided by audio duration.

## Scoring and provisional gates

Use text_* for the full raw run. Compare paired_text_* with paired_cleaned_*
only. These use exactly the same clip and repeat IDs. Each row marks paired
availability. Summary and cohort paired_samples and paired_coverage count
paired observations and their fraction of successful observations.
Legacy cleaned_* summary metrics stay empty unless all planned observations
have cleanup and the run succeeded. Treat partial pairs as descriptive only.
Require identical complete coverage for ranking across runs.

Corpus edit totals divided by reference units. Raw WER splits whitespace.
Normalized WER uses NFKC, casefold, punctuation/symbol boundaries and
individual Han/kana characters alongside alphanumeric runs. CER joins
normalized tokens and counts Unicode code points for zh/ja. Mixed ER
uses normalized units on annotated switching clips. Recall counts exact
normalized annotated phrase occurrences capped by reference count.
Silence counts any lexical output per silent clip. Segment boundary MAE
pairs ordered equal-count segments only. Report coverage alongside MAE.

Freeze before real runs. Accuracy 30% (non-switch English WER and recall),
latency 25%, VRAM 15%, RAM 15%, multilingual/code-switch 10% (zh/ja CER
and mixed ER), deployment 5%. Keep multilingual samples out of English
accuracy. Provisional interactive gates are p95 EOS <= 1 s for short
commands, no OOM or privacy regression, no worse wake recall or silence
rate than Mana. Exclude failed runs. Prefer Pareto-efficient candidates,
keep Whisper fallback and defer recommendations to hardware review.
