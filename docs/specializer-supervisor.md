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
{"domain":"mana-resource-v1","runId":"<48 lowercase hex>","issuedMs":0,"device":"RTX 5080","competingJobs":0,"gameplay":false,"stop":false,"offline":true,"exclusive":true,"ramPercent":55,"freeGpuMiB":6000}
```

The parent checks startup, the pin acknowledgement and each 250 ms tick. Future, stale (at least one second), rolled-back, conflicting and incorrectly signed samples fail. Require at least 5350 MiB free at start and 1280 MiB while running. Both reported and independently observed physical RAM must meet the existing limits. This only implements a consumer. The tests generate signed synthetic readings. No hardware or gameplay telemetry was collected from a real guard producer. No guard input can enable GPU mode.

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

**GPU and general model launch remain disabled** in both the watchdog and launcher. The previous host HTTP launch and lease procedure is obsolete. Aether serve requires a compatible isolated transport, a read-only weights mapping outside disposable scratch, trusted full backend and weights hashes, independent GPU and gameplay monitoring, coordinated resource release and fresh review. Signed guard input tests use simulated telemetry only. The CPU path neither queries nor reserves GPU resources. There are no host firewall changes, loopback exemptions or privileged operations.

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
