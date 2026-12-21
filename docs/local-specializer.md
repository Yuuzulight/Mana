# Local self-work specialist

This first loop tests a narrow coding task, choosing a nonnegative integer for a JavaScript constant. It uses the existing self-work benchmark, lesson store and forced human review. It does not change the live assistant, its model, draft recovery, GitHub or deployment state.

Run from node-bot with dependencies installed, Git and Node 22. Use a fresh output directory outside the repository. In PowerShell:

```powershell
$out = Join-Path $env:TEMP "mana-specialist-$([guid]::NewGuid())"
node bench/specialize.js demo $out
node bench/specialize.js verify $out
node --test --test-concurrency=1 test/specializer.test.js
```

Demo uses a scripted responder sensitive to a specific hint and simulates approval inside a new fixture-only store. It exercises ten disposable Git worktrees and checks rollback. Expected development scores are 1, 2, 1 and held-out scores are 0, 2. These results establish harness behavior only.

## Local inference

The original development adapter accepts only a separately supervised Aether server bound to IPv4 loopback port 57670 with /model.gguf, 4096 context, one slot and an RTX 5080. Use the isolated environment described below. Keep the experiment directory and local receipt key persistent across commands. Do not run during gaming or another GPU evaluation. Replace the example report path with your own.

```powershell
$report = 'bench/results/my-local-run'
node bench/specialize.js inspect $report
$out = Join-Path $env:TEMP "mana-specialist-$([guid]::NewGuid())"
node bench/specialize.js run $out $report 57670 model.gguf --review
node bench/specialize.js verify $out
node bench/specialize.js solve $out 'Set the limit to two dozen items.' 57670 model.gguf
node bench/specialize.js rollback $out
```

Inspect reads report.json and matching per-repeat .trace.jsonl files. The first case ID component identifies an issue group. Only failed non-Claude rows contribute. Duplicate group/reason pairs collapse. Raw tool arguments are compared by digest and discarded. Harness errors, scope violations and edit errors produce review-only proposals. Repeated calls or exhausted rounds select two fixed, versioned hints. A local pass followed by hidden failure is weak evidence and defers any weight work. Unexplained failures stay unclassified. A run without a prompt signal stops after routes.json. No trace text enters prompts.

Development uses capacity and offset. Only a unique improvement without losing a baseline pass advances to timeout and mask. These groups are fixed and excluded from source signals. The held-out set is unseen during selection within a run. Repeated tuning against these public tasks would invalidate that claim. Replace the held-out families before a new research cycle.

Every arm uses one completion with seed 42, temperature zero, 64 tokens and a 30-second timeout. Requests go directly to IPv4 loopback without redirects or fallback. The runner checks the bench game, memory and backend gates before inference. It cannot detect every other GPU user. Missing or truncated completions, mismatched model IDs and invalid literals abort the experiment.

The constrained adapter supplies the same three self-work calls for every arm. The model chooses only the literal. The existing runCase path applies the edit in an isolated worktree with benchTestGate. The bench host runs a fixed, checked-in text checker. It never imports or evaluates the proposed edit. This does not exercise AppContainer, arbitrary model-generated programs or autonomous tool selection. The verifier checks the complete matrix, prompts, budgets, tool sequence, patch lines, observed values and process exits against the task definitions. It recomputes scores and rejects inconsistent claims. Execution and approval receipts are authenticated using a per-user key outside the experiment directory. Older unsigned bundles fail closed. This assumes trusted local code and a protected home directory. It does not protect against another process running as the same user.

The default remains baseline. Only a fresh verified winner with --review and interactive ACTIVATE can become a standing rule in that experiment's specialist-lessons.json. Approval uses the existing forced-review gate. No approval resumes from imported evidence. The solve command checks the model, endpoint, execution digest and rule each time. A mismatch uses baseline. Rollback supersedes the standing rule while preserving the evidence. Neither fixture approval nor real approval installs rules in Mana's production lesson store.

## Isolated live measurement

Use bench/specializer-live.js for a separate measurement-only comparison. The runner has no dependency on the stored decisions or the Git adapter. It sends eight serial requests in alternating baseline and check-v1 order within each split. Packing and stride are development families. Calendar and ratio are fresh holdouts. Neither arm is tuned using these answers. A trusted arithmetic oracle scores the integer replies without running model-generated code.

Launch only under an external resource supervisor with its own network namespace, loopback alone, a read-only GGUF mount and a dedicated Aether process. The client cannot enforce host memory or gameplay policy on its own. For this run the supervisor required a fresh post-WSL window at or below 67.67% RAM, 5350 MiB free VRAM and no competing jobs. It stopped at 78% RAM, under 1280 MiB free VRAM, gameplay or stale heartbeat. The server used two threads, 4096 context, 3328 MiB VRAM budget, 1 MiB RAM budget, no prefix cache, 4800 MiB cgroup maximum and no swap. Do not serve a shared port or launch a second model.

Within that namespace, run `node bench/specializer-live.js capture`. Save stdout, independently record the initial PIN before answers arrive, and preserve the supervisor identity and resource logs. Verify outside the namespace with `node bench/specializer-live.js replay RUN_LOG TRUSTED_PIN`. The public key inside a log is insufficient to establish trust. Replay authenticates the complete ordered capture chain and checks the request bodies, server identity before and after, timing and usage. A replaced log with its own newly supplied pin is outside this threat model. The 16-token, seed 42, temperature zero requests share a 540-second limit. This mode never promotes a hint.

## Opt-in self-work

Within the same isolated setup, `node bench/specialize.js self-work EXPERIMENT_DIR` uses a fresh disposable repository and Mana's actual self-work policy. The local tool-aware loop chooses actions. Only the designated integer edit and fixed test path are allowed. Windows test requests use the existing sandbox approval gate. Non-Windows command execution is denied. An independent text comparison checks the edit. No server spawn, unrestricted test rerun or cloud fallback is allowed. The selected lesson and prompt digest are reported, along with observed action names. Repeat after rollback to measure removal. Rollback writes a separate revocation tombstone, including while approval is pending. The scripted fixture exercises this integration but cannot establish model-driven coding gains.
## 2026-12-21 local measurement

The offline Aether run used Qwen3.6-35B-A3B-UD-Q4_K_M.gguf on an RTX 5080. This was a paired numeric test only. No prompt was promoted. Both arms passed 1/2 development and 1/2 held-out cases.

| Split | Family | Expected | Baseline output (seconds) | check-v1 output (seconds) |
|---|---|---:|---|---|
| Development | Packing | 14 | 14 (83.90) | 14 (107.78) |
| Development | Stride | 96 | Empty, length truncated (111.61) | Empty, length truncated (151.89) |
| Held out | Calendar | 4 | 3 (83.19) | 3 (112.94) |
| Held out | Ratio | 75 | 75 (72.10) | 75 (102.43) |

The two empty replies exhausted the 16-token cap and count as failures. Baseline used 148 prompt tokens and 36 completion tokens in 350.80 seconds. The hint used 220 and 36 in 475.03 seconds. Single trials under a tight memory budget cannot establish general performance. Peak sampled host RAM was 60.60%, minimum free GPU memory was 10,443 MiB, and the server cgroup peaked at 805,818,368 bytes. The process was reaped, the group was empty and removed, and the independent cleanup check verified zero workloads or listeners at 13:30:41 SGT.

The retained local evidence directory is under the operator's home directory. The model was checked by its dedicated read-only mount, file size, GGUF header digest and metadata, plus live Aether health, props and loaded-model checks. No full 22 GB file hash was performed. To replay without any server or GPU from node-bot:

```powershell
$proof = Join-Path $HOME '.mana/specializer-evidence/2026-12-21-7121541c2a38'
node bench/specializer-live.js replay "$proof/run.log" 0e2c8b5c460f060406e05c8ca507fbce1c0e5e5a536b63456bcfeb5943b458d5
```

The capture client ran in a private network namespace with only loopback and separate bubblewrap process and filesystem isolation. The numeric trial executed no model-generated code. The evidence directory includes the exact capture client, supervisor scripts, raw logs, replay, summary and SHA256SUMS. The client key fingerprint above was recorded before the first completion. The evidence is local and should remain private.

The compact action harness in bench/specializer-actions.js is a separate opt-in experiment. Its one model response selects up to four actions in order (locate, read, plan, integer edit) on a disposable repository. It cannot issue a shell command or supply arbitrary source. Run it only within the external isolation and resource supervisor. Replay with `node bench/specializer-actions.js replay LOG TRUSTED_PIN EXPERIMENT_DIR`. The GPU was released after the numeric trial, so model-driven self-work and AppContainer behavior remain unverified. CPU fixtures cover policy calls and rollback.
