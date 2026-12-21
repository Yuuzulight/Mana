# Independent capture for local specialist trials

## CPU reproduction

Run from node-bot on Windows with Node 22, Git, installed Mana dependencies, Windows PowerShell, netstat and the existing Mana.AnalysisSandbox bundle. The judge requires the native helper at tools/analysis-sandbox/bundle/Mana.AnalysisSandbox.exe in the repository. It has no host fallback. Tests explicitly skip native coverage when the helper is absent. Check the skip count before reporting qualification.

```powershell
$out = Join-Path $env:TEMP "mana-capture-$([guid]::NewGuid())"
node bench/specializer-supervisor.js capture fixture $out
# Record SUPERVISOR_PIN separately from the output directory.
node bench/specializer-supervisor.js replay fixture "$out/capture.jsonl" TRUSTED_PIN
node --test --test-concurrency=1 test/specializer-supervisor.test.js test/specializer.test.js test/self-work-bench.test.js test/self-work-lessons.test.js
```

The fixture starts a local Node HTTP test double. Its tiny model.gguf is a JSON table of scripted action strings. It does not contain a neural model. The fixture deliberately improves Boolean negation and regresses first-character extraction. Each returns to its baseline verdict after the hint is removed. This tests capture, policy, isolation and replay only.

The local control capture is in the operator's home directory under .mana/specializer-evidence/2026-12-21-285ce4d87629. Its pin is `69466b87acfb7acfb6a047837703e18f2675ea78fb487ccfbd46abb586d5a18d`. The replay checks source and helper hashes, so use the same revision and helper. No old evidence was replaced.

## What is attested

The parent holds Windows read handles denying writes and deletion while it streams the entire backend executable, model file and any fixture script through Node SHA-256. It checks the resolved executable path and the owner's PID for the exact loopback listener before and after requests. It checks health, loaded-model list and model path before and after each completion. The server is stopped and the listening socket checked on normal return or failure. A closed marker is operational metadata, separate from the signed chain.

The parent generates an ephemeral Ed25519 key after launching the backend. The key never enters child environment, files, prompts or the AppContainer. The parent commits the fresh run ID, public key, actual process identity, file hashes, task schedule and verifier hashes into the printed pin. Store the pin in an independent operator log before accepting results. A directory that supplies its own replacement pin establishes no provenance.

Each signed payload binds the previous payload hash, manifest pin, run ID, index, fresh challenge, exact UTF-8 request and response bodies, elapsed request time, server probes and judge output. The judge is a separate Node process with a minimal environment and no signing interface. It recreates the task from the reviewed plan, accepts only a bounded tool sequence and a whitelisted edit, then uses createSelfWork.bench in a disposable Git repository. After the tool loop closes it copies the verified edit and a hidden checker into a new workspace. The existing sandbox-only test gate launches the AppContainer helper. The signed result includes actual action names, process exit, challenge, final edit digest and checker verdict. Malformed or truncated answers are failures without an execution claim. Infrastructure failure aborts the capture. Incomplete chains cannot pass replay.

Replay authenticates the entire ordered chain before starting a judge. It reruns each signed response through a new policy workspace and sandbox challenge. The CLI reports observed outcomes only. It cannot activate or publish a rule.

## Review before a live run

The proposed review suite in bench/specializer-trials.js has two development families (rounding buckets and extracting text after a delimiter) and two separate held families (stable deduplication and half-open interval membership). The hidden vectors in bench/specializer-hidden.cjs enter only the final sandbox. Keep this source and review discussions away from the evaluated model. The tasks are withheld from inference, not secret from maintainers. The control tasks use different families. No live model has been evaluated on this suite in this work.

Each family gets baseline, candidate and rollback. The first two reverse order between tasks within each split. Rollback restores the exact baseline request body. All arms use the same seed, temperature, 64-token cap, 540-second HTTP deadline, fixed tool grammar and one completion. The backend chooses the inspection order and replacement expression from a short menu. This is a one-shot constrained coding probe. There is no iterative tool feedback, persistent activation or autonomous coding qualification.

For independent review, inspect both files and the judge and compute `node bench/specializer-supervisor.js review-digest` on the proposed Windows host. The current review digest is `d5f36e8363b8992d93281e518640bce36baefc77b0155b8e840ce768434588e7`. A changed helper or reviewed source requires a fresh digest. Real held families are reserved once using the operator ledger.

Live capture is **unqualified and requires separate GPU coordination**. It needs a Windows-native Aether executable, canonical weights path ending in model.gguf, trusted full hashes of both, and a fresh 48-hex-character run ID. A signed-off local config must supply backend, weights, backendSha256, weightsSha256, runId and reviewSha256. The external guard must provide MANA_SUPERVISED_HANDOFF matching the run ID and own the process tree, memory and gameplay cutoffs, network isolation, power-loss cleanup and exclusive device lease. This variable is an interlock only. Without those controls do not launch. The earlier WSL server is not an adoptable backend. A WSL/Linux equivalent of the Windows file lock, listener check and sandbox handoff still needs separate qualification.

The guarded command form is `node bench/specializer-supervisor.js capture review NEW_DIR CONFIG_JSON`. Record its pin and verify with `node bench/specializer-supervisor.js replay review NEW_DIR/capture.jsonl TRUSTED_PIN`. Keep the review suite fresh. Treat any regressions or incomplete evidence as disqualifying.

## Numeric compatibility

The separate `node bench/specializer-bridge.js review NEW_DIR CONFIG_JSON` service launches the same pinned backend under the same external guard. It reserves loopback port 57670, permits only fixed local inference routes, signs fresh v2 health and completion challenges over observed bytes and records receipts.jsonl. Keep stdin open until the client has finished, then close it. Authenticate the printed BRIDGE_PIN against the SHA-256 of bridge.json before trusting its identity field. Only the operator may provision this identity for the existing numeric verifier. The service never changes the user's trust store or promotes an experiment. Keys rotate on restart. The fixture version uses an ephemeral port and synthetic device identity and cannot qualify as the live RTX backend.

## Limits

The supervisor depends on trusted host code, filesystem ACLs, Node, Windows, system libraries, the AppContainer helper and an honest backend implementation. File and listener identity cannot prove which kernel executed or that every byte was used. Dynamic libraries and dependencies are not exhaustively measured. This is process separation, not protection against a malicious administrator, same-user process injection or a compromised signer. The signing key is intentionally transient. There is no remote attestation or unattended GPU watchdog in this component.
