# Opt-in local self-work agent

Study 138, NVIDIA NOCA ccf20b8, suggested separating planning, execution profiles and recovery. This implementation uses Mana's own worktree tools, local llama-server tool loop, approval gate and reviewer. It has no NOCA service dependency. The normal self-work and chat entry points do not start it.

## Run the isolated demonstration

On Windows with Node 22 and Mana's normal node-bot dependencies installed, run from node-bot

~~~powershell
node --test --test-concurrency=1 test/local-agent.test.js
~~~

The suite creates disposable local Git repositories and detached linked worktrees, applies actual source replacements, runs fixed known fixture bytes with Node's test runner, reviews diffs and removes the fixtures. The model, approval decisions, reviewer answers and Windows AppContainer boundary are test doubles. The browser session and tool adapter read a simulated page. The lock test forces an overlapping acquisition at the stale-owner check in one process. The finish test injects an exception immediately after a real fixture git add and reopens the checkpoint in the same process. No real browser, desktop, GPU or external service is needed. These Windows integration tests skip on other platforms.

## Native entry

Use the trusted Windows host with local-only enabled, the existing human approval UI and a configured local llama-server runtime. Supply a new, clean, detached linked worktree outside the live checkout for each job. Use a trusted checkout, Git configuration and dependencies. Keep the worktree exclusive to this run. From node-bot, the following host function takes existing Mana dependencies and returns a handle.

~~~js
const { createSelfWork } = require("./self-work");
const { refuteEdit } = require("./ai/adversarial-verifier");

function startLocal({ runtime, approvalGate, resourceCoordinator, isGaming, localSources }, request) {
  const agent = createSelfWork({
    localAgentOnly: true,
    localRuntime: runtime, // createLlamaServerRuntime with the same local-only environment
    approvalGate, resourceCoordinator, isGaming, localSources,
    reviewEdit: proposal => refuteEdit({
      ...proposal, runLocalReply: runtime.runLocalReplyIfSafelyLoaded,
    }),
  });
  return agent.localAgent(request);
}

// Example for a checkout containing the fixture files
const request = {
  issue: { number: 42, title: "Fix add", body: "Make add return the sum and run the util tests." },
  worktree: String.raw`D:\Mana-worktrees\detached-add`,
  target: "node-bot/util.js",
  test: "node-bot/test/util.test.js",
};
~~~

Call `const handle = startLocal(host, request)` and await `handle.result`. Only status `done` represents accepted evidence. The agent can stage the diff during finish. Inspect it with `git diff HEAD`. It never commits, pushes, publishes, opens a PR or invokes a remote fallback. The host supplies trusted dependencies, never model-provided adapters. Do not inject a remote runner or a substitute test executor. The local runtime can load a model under the host's existing settings. No live inference was used to qualify this entry.

## Scope and controls

- A serial plan has exactly five nodes, read, plan, edit, terminal and review. Optional `request.plan` entries have the form `{ id: "edit", after: ["plan"] }`. Use those five IDs in order, an empty first dependency list, and include each immediate predecessor thereafter. Duplicate, missing, forward and cyclic dependencies fail validation. Model steps describe the change and grant no authority.
- One tracked JS source under node-bot and one tracked node-bot/test/*.test.js are in scope. Only exact single replacements are supported. The terminal profile exposes the scoped sandbox test, with fresh forced approval. No general shell, unrestricted retry, creation or deletion. No automatic approval. A failed test, failed match or rejected review can restart discovery. Two repair cycles, 32 actions, five starts and 24 rounds per start bound the loop. A ten-minute cancellation timer is cooperative. An already running adapter may take longer to return.
- Optional `request.observe` selects `browser` or `desktop`. The host must supply `localSources.sessionId`, the matching trusted tool source and `localSources.binding`. Set `request.observationTarget` to the binding's nonempty ID. Only bound, successful text observations enter the loop. A generic tool source exposing only executeTool cannot satisfy this contract.
  - For browser use `{ id: "page", session, url: "about:blank" }` with a dedicated private createBrowserSession fixture. The adapter checks the exact session object and URL around capture, skipping screenshots. This is limited to a trusted fixed page. A URL alone cannot distinguish unrelated pages.
  - For desktop use `{ id: windowId }`. The trusted driver must supply verifyWindow(id) and readScreenForWindow(id, options), identify the same window before and after reading and return successful accessibility data with its windowId. Active-window-only drivers cannot participate. No screenshot fallback. Only simulated drivers were exercised.
- Local review reads Git's ordinary text diff without external helpers or text conversion. Hunk offsets, counts, context, changes and unchanged spans must reproduce the HEAD and working texts. Supported files are mode 100644 UTF-8 with a final newline, LF in Git and optional CRLF checkout normalization. Binary, abbreviated, filtered and custom-diff inputs fail closed. The agent rechecks the approved diff before staging the target and compares the staged blob with its contents. This does not protect against a malicious concurrent local writer.
- The full issue including number and title must fit the adversarial reviewer's 1,500-character input. Diffs over 6,000 characters are refused. A passing scoped test on the current tree, all self-work review passes, an independent holds verdict and successful full-goal review are required. An unavailable reviewer blocks completion. This is neither a full-suite result nor independent model diversity.
- `handle.pause()` interrupts for restart. `handle.stop()` or aborting `request.signal` closes the run. Wait for settlement before reopening with the same request plus `resume: true`. An adapter error may reject the result promise. The checkpoint remains at `handle.checkpoint` under the linked worktree Git admin directory. Do not copy or edit checkpoints. Each lock carries a PID and unique owner token. A short directory mutex serializes acquisition, stale recovery and release. Contention fails closed. A crash while holding the directory mutex can leave a .guard directory requiring manual inspection.
- Restart checks the request, HEAD, tracked changes, source and test content and rejects unexpected files. It recognizes an interrupted edit only at its preimage or predicted postimage. For an uncertain test, observation or finish, inspect the pending operation and its effects first. A failure once staging starts can leave the index changed. Compare git diff --cached HEAD and git diff HEAD before reconciling. Only after it has settled, set `reconciled: true` on the resume request. This does not authorize a test. Resume rereads, replans, obtains fresh approval and repeats verification and reviews. Drift requires manual investigation. Ignored dependencies, host configuration and malicious local writers are outside the fingerprint.
- Recall keeps the latest six run-specific action references with phase, tree hash and optional review pass. Two lookups per start. No raw outputs, file text, model messages, approval tokens or issue text are stored there. The live prompt still contains the issue and sanitized tool results. Keep credentials out of inputs.

## Serialized request regression fixtures

The Windows correctness test asserts the first and cumulative UTF-8 byte counts of actual serialized request bodies at the fetch boundary of Mana's tool reply and goal review loops. The same fixed add issue, scripted calls and deterministic test summary are used on stock bench and this entry. Retry inserts a failed match, reread and replan. Use Node 22 with stock self-work defaults, three review passes, standard Git diff headers and seven-digit object abbreviations. Different Git or model settings can change these byte counts. Both paths include three review calls, finish, forced final answer and goal review.

| Scenario | Requests | Stock bytes | Profiled bytes |
| --- | ---: | ---: | ---: |
| First input | 1 | 7,569 | 2,974 |
| Successful run | 10 | 89,336 | 62,795 |
| With retry | 13 | 122,945 | 84,742 |

Sampling fields are empty in the harness. The separately scripted adversarial verdict adds no HTTP request. The figures exclude chat templates, generation, cache behavior, model loading and any extra production reviewer traffic. They measure this fixture only. Aether compatibility, tokens, live sandbox behavior, latency and model success rates remain unverified.
