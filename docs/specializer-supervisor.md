# Independent capture for local specialist trials

## CPU reproduction

Run from the exported node-bot directory on Windows with Node 22, Git, installed Mana dependencies, Windows PowerShell, netstat and the existing Mana.AnalysisSandbox bundle. The judge requires the native helper at tools/analysis-sandbox/bundle/Mana.AnalysisSandbox.exe in the repository. It has no host fallback. Tests explicitly skip native coverage when the helper is absent. Check the skip count before reporting qualification.

```powershell
$out = Join-Path $env:TEMP "mana-capture-$([guid]::NewGuid())"
node bench/specializer-supervisor.js capture fixture $out
# Record SUPERVISOR_PIN separately from the output directory.
node bench/specializer-supervisor.js replay fixture "$out/capture.jsonl" TRUSTED_PIN
node --test --test-concurrency=1 test/specializer-supervisor.test.js test/specializer.test.js test/self-work-bench.test.js test/self-work-lessons.test.js
```

The CPU fixture launches a Node test double over inherited pipes in a fresh offline AppContainer. Only the separate numeric bridge exposes a loopback HTTP endpoint. Its tiny model.gguf is a JSON table of scripted action strings. It does not contain a neural model. The fixture deliberately improves Boolean negation and regresses first-character extraction. Each returns to its baseline verdict after the hint is removed. This tests capture, policy, isolation and replay only.

The historical v1 control capture is in the operator's home directory under .mana/specializer-evidence/2026-12-21-285ce4d87629. Its pin is `69466b87acfb7acfb6a047837703e18f2675ea78fb487ccfbd46abb586d5a18d`. The replay checks source and helper hashes, so use the same revision and helper. No old evidence was replaced.

## Native Aether CPU probe

The separate `cpu` mode uses a real Windows Aether CLI and an untrained one-layer Qwen3 GGUF. The 34,976-byte network has diagonal F32 projections and dominant residual coordinates. It is an identity control for inference dispatch. Its predictable tokens provide no evidence of learned skill, task improvement, trained model performance or GPU readiness. The earlier `fixture` mode is a JavaScript responder. The `review` mode remains blocked.

Use the reviewed export procedure below. Verify the bundle using an independent trusted copy first. From the exported node-bot directory use fresh absolute local paths. Supply an operator-reviewed Aether executable at $cli and the approved manifest digest at $trustedBundlePin. The code accepts only the exact executable hash and size pinned in the source. Use separate private output and config files outside the export.

```powershell
@{ backend = $cli; bundlePin = $trustedBundlePin } | ConvertTo-Json | Set-Content -Encoding ascii $config
node --no-global-search-paths bench/specializer-supervisor.js capture cpu $out $config
# Independently record SUPERVISOR_PIN before accepting results.
node --no-global-search-paths bench/specializer-supervisor.js replay cpu $out $trustedRunPin
node --no-global-search-paths --test --test-concurrency=1 test/specializer-supervisor.test.js test/specializer.test.js
```

A trusted broker in the offline job spawns only two fixed CLI invocations. The command is `generate --model model.gguf --tokens 4,5,6 --device cpu --threads 1 --ctx 32 --max-tokens 2 --temp 0 --seed 42 --no-prefix-cache --json`. The second input changes only the last token to 9. The parent locks both source and staged files against write and delete, hashes the staged image and GGUF, and checks the broker's separate hashes and denied write attempts before the first answer. The weights are generated locally and copied only to this job. Locks are released for native scratch cleanup once both invocations exit. The broker receives fixed argv over inherited pipes and collects bounded responses through private scratch files. The child has no shell or network inference endpoint.

The launcher checks exit status, prompt IDs, CPU device, mapped size, allocation, transfer and timing fields. A separate AppContainer verifies both raw answers, token IDs and text against a deterministic oracle. The parent signs both requests, exact base64 stdout and stderr, timings, fresh challenge, verdict and completed cleanup under the pre-answer pin. Replay authenticates the manifest, reviewed bytes, GGUF and closure before running the oracle again. Trust includes the installed OS/runtime, pinned CLI, broker and helper. No independent kernel trace or hardware attestation is implied.

### External guard input

For CPU guard integration tests, optional config fields `guardKey`, `guardFile` and `runId` must be supplied together. Pin the Ed25519 public PEM separately from the writer. Use an absolute private heartbeat file and a fresh 48-hex run ID. An external trusted sampler must atomically replace a JSON object with a UTF-8 JSON string `payload` and a base64 Ed25519 `signature` over those exact string bytes. The payload fields are illustrated with synthetic data below. Replace issuedMs with the current UTC epoch milliseconds.

```json
{"domain":"mana-resource-v1","runId":"<48 lowercase hex>","issuedMs":0,"device":"RTX 5080","uuid":"GPU-11223344-1234-1234-1234-123456789abc","cpuPercent":12,"gpuPercent":0,"competingJobs":0,"gameplay":false,"stop":false,"offline":true,"exclusive":true,"ramPercent":55,"freeGpuMiB":6000}
```

The parent checks startup, the pin acknowledgement and each 250 ms tick. Future, stale (at least one second), rolled-back, conflicting and incorrectly signed samples fail. Require at least 5350 MiB free at start and 1280 MiB while running. Both reported and independently observed physical RAM must meet the existing limits. Both CPU and GPU percentages and a GPU UUID are mandatory. These percentages are telemetry. RAM, free GPU memory, exclusivity, competing clients and gameplay drive the stop decision. No guard input can enable GPU mode.

### Independent producer

Use a separate trusted operator terminal with the verified export. Run the observation below with absolute paths, an absent output directory and the local game registry. Observation writes a signed stop record and never grants use of hardware.

```powershell
node --no-global-search-paths bench/specializer-guard.js $out $gameWikis
```

The producer reads two host RAM and CPU snapshots, System32 nvidia-smi inventory, free memory, utilization and compute-client IDs, and a tasklist process snapshot. It matches the built-in Mana games plus LeagueClient and the supplied game registry. It records counts and flags without persisting process names or PIDs. WDDM may include ordinary desktop clients. Every reported client blocks exclusivity. Unknown games may evade process-name matching. An empty or malformed process listing, missing GPU inventory or client header, stale sample, unknown device, inaccessible registry or failed query cannot yield a usable lease. An error stops the producer. A prior lease expires in under one second.

For later coordinated use only, a third argument names a protected operator grant file. The grant contains a fresh 48-character lowercase hexadecimal runId, the approved deviceUuid, isolation set to AppContainer-stdio, exclusive true, stop false and expiresMs within 180 seconds. The producer rereads it on each cycle. The grant provides an operator assertion of exclusivity and containment. It cannot establish either fact independently. Use a trusted local directory protected from evaluator writes, record GUARD_PIN separately and compare it against SHA-256 of public.json before provisioning those three public fields in the consumer config. The private Ed25519 key stays in the producer. The consumer never trusts a key from the lease itself. Confirm a fresh valid lease before launch. The CLI uses fixed read-only queries. It changes no system policy and starts no model.

### Scoped staging and coding review

The existing CPU path locks the source before staging. The copy helper requires a canonical single-link regular GGUF, exact size up to 512 MiB and an approved SHA-256. It streams at most that size into a create-only scratch file, checks magic and hash, and removes an incomplete or mismatched copy. The parent locks the staged file against write and deletion before the AppContainer starts, hashes the staged bytes again and requires the broker's write-denial probe. Only the relative model filename enters the CPU job. This works for the tiny synthetic model. The dedicated coding path pins one trained artifact. No trained execution is claimed.

Run `node bench/specializer-coding.js` to export a proposed 12-request one-shot schedule. The two development families cover own-property detection and hexadecimal formatting. The held families cover strictly positive counts and cyclic minute normalization. Within each split the first two arms reverse order across families. Rollback restores exact baseline argv. Every arm uses the same Qwen chat framing, one CPU thread, context 512, seed 42, greedy decoding, 64-token cap, no prefix cache, one attempt and 60-second deadline. The model selects a bounded action sequence and a replacement by index. Only reviewed expressions can reach the independent AppContainer checker. A cap hit is incomplete. For trained coding the CLI must include an explicit final Qwen chat EOS ID in its returned token array. Short output alone cannot establish termination.

### Signed coding protocol

The upstream [revision metadata](https://huggingface.co/api/models/Qwen/Qwen2.5-0.5B-Instruct-GGUF/revision/9217f5db79a29953eb74d5343926648285ec7e67?blobs=true) and [raw Git LFS pointer](https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/raw/9217f5db79a29953eb74d5343926648285ec7e67/qwen2.5-0.5b-instruct-q4_k_m.gguf) identify `qwen2.5-0.5b-instruct-q4_k_m.gguf` at revision `9217f5db79a29953eb74d5343926648285ec7e67`. The 134-byte pointer has Git blob ID `a0ee18ee2bcb22c2b6c95360b292c2c40a2d7a03`. Expected size is 491400032 bytes and SHA-256 is `74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db`. The cached file matched the complete upstream digest during locked hash-only verification. A future launch must check it again. The exact filename and revision directory, streamed digest and independent staged checks are mandatory after coordinated release. The approved CLI is 1406976 bytes with SHA-256 `2f03d09cb2adb4b30919443117718daf374288a4d8a4b9030a4eba921dcfc064`.

The signed manifest binds the reviewed bundle, deployment config hash, mode, backend, model, schedule digest `942fcc24d22afa4dcfb57ceb755217582f2dd37e83a65b6f066a0f9c8d0e7301`, allowances, fresh run and key before answers. Each argv is checked against its precommitted positional hash inside the broker. One atomic batch commit covers the claims for both held families and normalized content. Keep the same protected ledger for replay. Partial claims after a crash fail closed. The standalone diagnostic has no ledger access and consumes no reservation. No automatic retries are allowed.

Only the fixture command is suitable before handoff. Run in a fresh isolated profile with the exported node-bot directory as working directory. Keep this profile for replay. A repeated capture in the same profile must reject reused holdouts.

```powershell
node --no-global-search-paths bench/specializer-supervisor.js capture coding-fixture $out
node --no-global-search-paths bench/specializer-supervisor.js replay coding-fixture $out $independentPin
```

Scripted responses simulate native CLI fields and are accepted only in the separately labelled fixture mode. After all responses, both modes require completed backend shutdown and scratch removal. Each raw receipt is signed before scoring. The supervisor authenticates the ordered receipts, applies the selected actions through self-work and records signed independent AppContainer verdicts. Replay verifies the entire chain, raw log and signed closure before rejudging. Tampering, unsigned or incomplete evidence cannot be scored. Ties, a baseline regression or any rollback token, text or pass mismatch retain baseline. Even a strict improvement has review-only status. No deployment or promotion path is available.

### Standalone digit-7 authorization

The separate export has an exact source allowlist, with no coding schedule, scoring code, hidden checker or ledger implementation. The probe CLI accepts only describe, pin-config, capture and verify. Each capture exits after a single diagnostic or earlier failure. Its process and receipt cannot request scoring. The existing coding ledger remains the only reservation ledger.

From a clean source node-bot directory with the approved helper directory and an absent absolute destination, export and inspect the probe before executing it. Record the approved bundle digest independently. Keep the export read-only and under operator-controlled permissions.

```powershell
node bench/specializer-bundle.js build-probe $bundle $helperDirectory
node bench/specializer-bundle.js verify-probe $bundle $trustedBundlePin
Set-Location "$bundle/node-bot"
node --no-global-search-paths bench/specializer-probe.js describe
node --no-global-search-paths bench/specializer-probe.js pin-config $privateConfig
node --no-global-search-paths bench/specializer-probe.js verify $out $trustedRunPin
```

The mode names are also distinct signed lease scopes. Use `probe-files` for locked file verification with zero CLI invocations, `probe-fixture` for a scripted response using tiny synthetic weights and `probe` exclusively for the independently cleared trained diagnostic. The trained probe needs a fresh run ID, fresh guard and explicit MANA_PROBE_HANDOFF. Hash-only uses MANA_HASH_HANDOFF instead. The two cannot authorize each other. No GPU query or host network change is required.

For a cleared request use the independent producer above with the corresponding scope, probePin in place of schedulePin, bundlePin, operator-approved cpuCeiling, runId, expiresMs, isolation AppContainer-stdio, release true and stop false. The producer takes fresh process-name snapshots through a resident Windows PowerShell child and records CPU and RAM counters. It never renews stale data. It requires an operator-controlled grant directory. The probe parent also samples RAM independently. Pin the producer's public.json from its separate GUARD_PIN output. A guard failure or stale sample stops the owner. The parent signs admitted failures as well as successes. An invalid configuration or untrusted export is refused before admission. A killed signer may leave an incomplete run, which cannot pass verification.

Provision mode, backend, backendSha256, weights, weightsSha256, probePin, bundlePin, guardPin and all public.json fields. Set MANA_PROBE_CONFIG_SHA256 to the independently approved compact configuration digest. Only after separate clearance use `node --no-global-search-paths bench/specializer-probe.js capture ABSOLUTE_OUTPUT ABSOLUTE_CONFIG`. Record the printed run pin independently before accepting a result. Inspect failures without deleting them. The sealed worker verifies canonical single-link paths, source and staged identities under deny-write and deny-delete locks, blocked broker writes and denied network access. Responses must have exactly nine expected prompt IDs and a final EOS 151645 before the cap with no earlier special token. Only CPU reference execution with zero VRAM and zero reported transfers qualifies. The parent checks signed lease history, a 900 ms maximum sampling gap, 90 seconds for setup, 60 for the single request and 15 for cleanup. The fixture fields simulate runtime output and never qualify as trained evidence.

A future coding run requires a separate operator decision, the literal authorization field `separate-scoring-release`, probeDir, probeRunPin and probeBundlePin in the coding config, a previously verified successful trained probe with a different run ID, and the separately reviewed coding lease and configuration. There is no automatic transition. Scripted or hash-only success cannot unlock coding. The schedule pin is unchanged.

### CPU-only release requirements

The protected operator grant for coding adds scope `coding-cpu`, release true, stop false, cpuCeiling in (0,100], bundlePin, schedulePin, isolation `AppContainer-stdio`, fresh 48-hex runId and expiresMs at most 20 minutes ahead. Use the same independent producer command with this grant as its third argument. This scope reads CPU, RAM and the game registry and task list. GPU client PIDs alone cannot identify active work. CPU authorization does not use these PIDs or query the GPU. The separate GPU guard remains conservative and unchanged. Never stop other clients. No GPU inference is enabled.

Pin the producer public.json independently as guardPin and provision its guardKey, guardFile and runId in the protected trained configuration. Also include bundlePin, schedulePin, weightsSha256, backendSha256 and absolute canonical backend and weights paths. The watchdog requires MANA_SUPERVISED_HANDOFF equal to runId and MANA_CODING_CONFIG_SHA256 equal to SHA-256 of the UTF-8 compact JSON.stringify of the parsed configuration. These are external operator interlocks. Use only after release and independent review. The command form then uses capture coding OUT CONFIG and replay coding OUT PIN. Signed CPU telemetry is mandatory at launch, pin acknowledgement, every watchdog tick, each generation boundary, cleanup and closure. Unleased, stale, expired, wrong-scope, missing or unsafe samples abort. Local independent RAM gates still apply. The native job and denied socket control check confinement independently.

In the separately authorized probe the disjoint prompt containing only digit 7 must tokenize as [151644,882,198,22,151645,198,151644,77091,198]. Every coding prompt must retain the same Qwen user/assistant framing. Generation must end in 151645 below the cap with no earlier special token. The CLI must report Aether CPU Reference Backend, exact mapped bytes, no VRAM or MoE transfers and exit zero. The pinned CPU device argument, one thread and observed fields provide software evidence. No kernel attestation is claimed. If the tokenizer cannot recognize special tokens or the CLI omits the final ID, stop for review.

The signed coding budget allows 90 seconds setup, a reserved 60-second margin, 12 serial one-shot generations of 60 seconds each, 15 seconds cleanup, 20 seconds per independent judge and 15 seconds for closure. Total watchdog limit is 1140 seconds. The backend is shut down before judging to keep inference within the existing 900-second native job. Stdout is bounded to 32768 bytes for coding. Stderr must be empty. The separate tiny CPU probe retains shorter limits.

No Aether patch was necessary for one-shot native generation. Persistent multi-turn use would need a reviewed socket-free command such as `serve --stdio` accepting framed generation, identity and health requests with request IDs, bounded responses, cancellation and shutdown. Large models also require a host-enforced scoped read-only mapping outside the helper's disposable scratch quota. Neither path is enabled.

## What is attested

The launcher locks the source executable, JSON fixture and script against replacement, copies them to disposable scratch and hashes the actual staged bytes. The native helper starts the fixture suspended, assigns its Windows Job Object before resuming, and supplies an AppContainer with no network capabilities. A host connection must reach a temporary loopback listener. The same connection from the sandbox must fail with access denied or timeout and the listener must observe no sandbox connection. This is a behavioral control for loopback. No external address is contacted. The backend has no HTTP listener. The trusted broker exchanges framed JSON on inherited pipes and checks health, model list and path. The helper has a kernel handle to the supervisor, enforces the standard execution profile and drains the job on supervisor death. A signed close requires successful cleanup.

The parent generates an ephemeral Ed25519 key after launching the backend. The key never enters child environment, files, prompts or the AppContainer. The parent commits the fresh run ID, public key, actual process identity, file hashes, task schedule and verifier hashes into the printed pin. Store the pin in an independent operator log before accepting results. A directory that supplies its own replacement pin establishes no provenance.

Each signed payload binds the previous payload hash, manifest pin, run ID, index, fresh challenge, exact UTF-8 request and response bodies, elapsed request time, server probes and judge output. The judge is a separate Node process with a minimal environment and no signing interface. It recreates the task from the reviewed plan, accepts only a bounded tool sequence and a whitelisted edit, then uses createSelfWork.bench in a disposable Git repository. After the tool loop closes it copies the verified edit and a hidden checker into a new workspace. The existing sandbox-only test gate launches the AppContainer helper. The signed result includes actual action names, process exit, challenge, final edit digest and checker verdict. Malformed or truncated answers are failures without an execution claim. Infrastructure failure aborts the capture. Incomplete chains cannot pass replay.

Replay authenticates the entire ordered chain before starting a judge. It reruns each signed response through a new policy workspace and sandbox challenge. The CLI reports observed outcomes only. It cannot activate or publish a rule.

## Review before a live run

The proposed review suite in bench/specializer-trials.js has two development families (rounding buckets and extracting text after a delimiter) and two separate held families (stable deduplication and half-open interval membership). The hidden vectors in bench/specializer-hidden.cjs enter only the final sandbox. Keep this source and review discussions away from the evaluated model. The tasks are withheld from inference, not secret from maintainers. The control tasks use different families. No live model has been evaluated on this suite in this work.

Each family gets baseline, candidate and rollback. The first two reverse order between tasks within each split. Rollback restores the exact baseline request body. All arms use the same seed, temperature, 64-token cap, 540-second HTTP deadline, fixed tool grammar and one completion. The backend chooses the inspection order and replacement expression from a short menu. This is a one-shot constrained coding probe. There is no iterative tool feedback, persistent activation or autonomous coding qualification.

## Exact review export

Use a clean checkout and the same approved helper and installed dependencies. From the source node-bot directory, choose an absent output directory outside the checkout. Run in a clean environment without NODE_OPTIONS or NODE_PATH overrides.

```powershell
$bundle = Join-Path $env:TEMP "review-$([guid]::NewGuid())"
node bench/specializer-bundle.js build $bundle $helperDirectory $nodeModulesDirectory
node bench/specializer-bundle.js verify $bundle $trustedBundlePin
Set-Location "$bundle/node-bot"
node bench/specializer-supervisor.js review-digest
```

The exporter normalizes CRLF in tracked source to LF once. It copies installed dependency and native helper bytes unchanged. The inventory covers all exported files except the manifest itself, including the holdout ledger implementation, hidden checker, native DLLs and helper executable. Review the manifest with a trusted verifier outside the export before executing any bundle code. Compare both pins against the independent review record. Extract the archived directory into an empty location and verify again before reusing it. Keep the export read-only to other principals and store output elsewhere. Changing any byte requires re-review.

Historical LF and CRLF checkouts of 93efa728 on Node 22.23.4 yielded the same bundle pin `d2f339cb149271c9d8a140bbeb6e8a32942c059c53a6cfe8814a99fef17358fc` and review digest `494d4125e5d6a253c072852049041d58e9a9b9cb09f7b80379182ddede7ab7ba`. These pins apply only to the earlier HTTP fixture archive. Both negative exports failed verification after appending a byte to the holdout implementation or native executable. The retained reviewed.tar archive has SHA-256 `1d17dee75022235656a29a7ab22a0ea1cbc96b2961657b105f982eadec8fe285`. Archive metadata may differ on rebuild. Compare the manifest and review pins for reproducibility.

## Watchdog and close protocol

The CLI watchdog writes and flushes OUT.pin before acknowledging the child over IPC. No trial answer is requested before acknowledgement. Copy the pin to an independent operator record. The parent samples physical RAM and cumulative host CPU times from the OS at startup and every 250 ms into OUT.resources.jsonl. It refuses startup above 67.67 percent RAM and stops the supervisor at 78 percent RAM, sampler failure or a three-minute fixture timeout. The CPU counters cover the host, not a per-process attribution. Resource logs are operational evidence outside the signed verdict. The child exits on IPC loss and the detached helper watches its owner independently. Synchronous work may delay IPC delivery. A separate native job also bounds sandboxed judge execution.

After shutdown the supervisor signs the exact log hash, length in rows, final chain hash, pin, run, PID, port and closure status. Replay requires the signed close and full schedule before judging any row. The bridge verifies its signed log hash, count, challenges and receipt signatures via `node bench/specializer-bridge.js verify NEW_DIR TRUSTED_BRIDGE_PIN`. Its close proves the recorded stream under the trusted signer. Experiment completeness remains the numeric policy's responsibility. Legacy unsigned close markers cannot qualify for this protocol.

## Current qualification boundary

**GPU and general model launch remain disabled** in both the watchdog and launcher. The previous host HTTP launch and lease procedure is obsolete. Aether serve requires a compatible isolated transport, a read-only weights mapping outside disposable scratch, trusted full backend and weights hashes, independent GPU and gameplay monitoring, coordinated resource release and fresh review. Signed input regression tests use simulated telemetry. The separate observation command reads actual host counters. The CPU path neither queries nor reserves GPU resources. There are no host firewall changes, loopback exemptions or privileged operations.

## Numeric compatibility

Use a dedicated fixture bridge per experiment. The signed closure is mandatory before scoring or approval. Verification reconstructs exactly one health, answer and health triplet per row in execution order, checks the manifest pin, launch mode, key, backend and weights, compares each answer with its trial capture and authenticates every signature. Extra requests, missing close, forged close and reordered or incomplete logs fail closed. A standalone bridge log can be authenticated separately with `node bench/specializer-bridge.js verify ABSOLUTE_DIR TRUSTED_PIN`. This command alone does not establish eligibility.

Operator-pinned identities are archived for historical verification only. Current use requires the original pinned identity. A fresh bridge key cannot inherit approval. After shutdown an old approval establishes no live service continuity. Offline rollback records a scope and trial tombstone using the locally authenticated execution. Restoring the old key and lesson file does not remove it. Back up the trust store, HMAC key, ledger and revocations together. A stale full-store restore can undo these safeguards.

## Read-only CPU reproduction

Use a fresh export, trusted local absolute paths without junctions, an isolated test profile and no NODE_PATH or NODE_OPTIONS. The verifier resolves each packaged dependency entry inside the inventory. The watchdog and judge disable global module search. Set the read-only attribute on the exported files and verify their hashes again after testing. File attributes do not substitute for operator-managed ACLs. The operating system, Git, PowerShell, Node runtime and built-in modules remain trusted.

```powershell
$env:MANA_CPU_PROOF = (New-Item -ItemType Directory -Path (Join-Path $env:TEMP ([guid]::NewGuid()))).FullName
node --no-global-search-paths --test --test-concurrency=1 test/specializer-supervisor.test.js test/specializer.test.js test/self-work-bench.test.js test/self-work-lessons.test.js
```

The original and rotated directories contain independent fixture manifests, raw logs, signatures, close markers and adjacent watchdog pins and samples. These are private CPU artifacts.

## Limits

The supervisor depends on trusted host code, filesystem ACLs, Node, Windows, system libraries, the AppContainer helper and an honest backend implementation. File and listener identity cannot prove which kernel executed or that every byte was used. Dynamic libraries and dependencies are not exhaustively measured. This is process separation, not protection against a malicious administrator, same-user process injection or a compromised signer. The signing key is intentionally transient. There is no remote attestation. Independent resource monitoring and operator approval remain external.
