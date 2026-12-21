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

Use an already running, trusted local Aether server with the OpenAI-compatible chat endpoint and its exact served model ID. Use a dedicated port. Do not run during gaming or another GPU evaluation. Replace the example values with the actual bench results folder, port and model ID.

```powershell
$report = 'bench/results/my-local-run'
node bench/specialize.js inspect $report
$out = Join-Path $env:TEMP "mana-specialist-$([guid]::NewGuid())"
node bench/specialize.js run $out $report 8100 tiny --review
node bench/specialize.js verify $out
node bench/specialize.js solve $out 'Set the limit to two dozen items.' 8100 tiny
node bench/specialize.js rollback $out
```

Inspect reads report.json and matching per-repeat .trace.jsonl files. The first case ID component identifies an issue group. Only failed non-Claude rows contribute. Duplicate group/reason pairs collapse. Raw tool arguments are compared by digest and discarded. Harness errors, scope violations and edit errors produce review-only proposals. Repeated calls or exhausted rounds select two fixed, versioned hints. A local pass followed by hidden failure is weak evidence and defers any weight work. Unexplained failures stay unclassified. A run without a prompt signal stops after routes.json. No trace text enters prompts.

Development uses capacity and offset. Only a unique improvement without losing a baseline pass advances to timeout and mask. These groups are fixed and excluded from source signals. The held-out set is unseen during selection within a run. Repeated tuning against these public tasks would invalidate that claim. Replace the held-out families before a new research cycle.

Every arm uses one completion with seed 42, temperature zero, 64 tokens and a 30-second timeout. Requests go directly to IPv4 loopback without redirects or fallback. The runner checks the bench game, memory and backend gates before inference. It cannot detect every other GPU user. Missing or truncated completions, mismatched model IDs and invalid literals abort the experiment.

The constrained adapter supplies the same three self-work calls for every arm. The model chooses only the literal. The existing runCase path applies the edit in an isolated worktree with benchTestGate. Hidden checks use the bench host Node runner with trusted generated code. This does not exercise AppContainer, arbitrary model-generated programs or autonomous tool selection. The verifier checks the complete matrix, prompts, budgets, tool sequence, patch lines, observed values and process exits against the task definitions. It recomputes scores and rejects inconsistent claims. Local evidence is not tamper-proof against someone rewriting the complete store.

The default remains baseline. Only a fresh verified winner with --review and interactive ACTIVATE can become a standing rule in that experiment's specialist-lessons.json. Approval uses the existing forced-review gate. No approval resumes from imported evidence. The solve command checks the model, endpoint, execution digest and rule each time. A mismatch uses baseline. Rollback supersedes the standing rule while preserving the evidence. Neither fixture approval nor real approval installs rules in Mana's production lesson store.
