# Opt-in local self-work agent

Study 138, NVIDIA NOCA ccf20b8, suggested separating planning, execution profiles and recovery. This implementation uses Mana's own worktree tools, local llama-server tool loop, approval gate and reviewer. It has no NOCA service dependency. The normal self-work and chat entry points do not start it.

## Run the isolated demonstration

On Windows with Node 22.23.4 (including node:sqlite) and Mana's normal node-bot dependencies installed, run from node-bot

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
  - For desktop use `{ id: windowId }`. The trusted driver must supply verifyWindow(id) and readScreenForWindow(id, options), identify the same window before and after reading and return successful accessibility data with its windowId. Active-window-only drivers cannot participate. No screenshot fallback. The optional Windows fixture uses a dedicated hidden window and a private pipe.
- Local review reads Git's ordinary text diff without external helpers or text conversion. Hunk offsets, counts, context, changes and unchanged spans must reproduce the HEAD and working texts. Supported files are mode 100644 UTF-8 with a final newline, LF in Git and optional CRLF checkout normalization. Binary, abbreviated, filtered and custom-diff inputs fail closed. The agent rechecks the approved diff before staging the target and compares the staged blob with its contents. This does not protect against a malicious concurrent local writer.
- The full issue including number and title must fit the adversarial reviewer's 1,500-character input. Diffs over 6,000 characters are refused. A passing scoped test on the current tree, all self-work review passes, an independent holds verdict and successful full-goal review are required. An unavailable reviewer blocks completion. This is neither a full-suite result nor independent model diversity.
- `handle.pause()` interrupts for restart. `handle.stop()` or aborting `request.signal` closes the run. Wait for settlement before reopening with the same request plus `resume: true`. An adapter error may reject the result promise. The checkpoint remains at `handle.checkpoint` under the linked worktree Git admin directory. Do not copy or edit checkpoints. An exclusive SQLite transaction holds the OS file lock across the run. Process exit releases it. Explicit resume checks the previous PID, removes an empty legacy guard only after ruling out a live owner, and writes a fresh ownership token. Contention, a malformed token, PID reuse and a nonempty guard fail closed. Do not mix old and new executables on a worktree.
- Restart checks the request, HEAD, tracked changes, source and test content and rejects unexpected files. It recognizes an interrupted edit only at its preimage or predicted postimage. For an uncertain test, observation or finish, inspect the pending operation and its effects first. A failure once staging starts can leave the index changed. Compare git diff --cached HEAD and git diff HEAD before reconciling. Only after it has settled, set `reconciled: true` on the resume request. This does not authorize a test. Resume rereads, replans, obtains fresh approval and repeats verification and reviews. Drift requires manual investigation. Ignored dependencies, host configuration and malicious local writers are outside the fingerprint.
- Recall keeps the latest six run-specific action references with phase, tree hash and optional review pass. Two lookups per start. No raw outputs, file text, model messages, approval tokens or issue text are stored there. The live prompt still contains the issue and sanitized tool results. Keep credentials out of inputs.

## One approved interaction

Interactions are off by default. In the trusted host, set `request.observe`, `request.observationTarget`, and `request.button` to the selected profile, the unique host-assigned target ID and one fixed button name. Supply the same ID and button in `localSources.binding`. Use only dedicated disposable targets. The model can request `run__press_button` once after observation, without arguments. The ordinary coding sequence then continues. There is no cursor, general script, navigation or text entry capability.

- The browser source requires a current browser tool grant and the exact dedicated session. Construct it with `createBrowserSession({ page, localAgentTarget: id })` on an isolated offline about:blank page. Restrict the host to a known document. The visible button must have type button and matching ID and label. It receives a DOM click after the adapter checks the original element handle again. The adapter cannot isolate arbitrary page event handlers.
- The desktop source requires an enabled, unpaused session with the app explicitly allowed. `tools/owned-window.js` binds a cooperating child process using private pipes and a PID plus form and control handles. Its companion must validate those handles and the named button on every command. See `test/fixtures/owned-button.ps1` for the protocol. The test sends a WinForms button notification to the hidden owner window. There is no arbitrary foreground-window driver.
- Use Mana's shared approvalGate in the host. The Windows Waiting panel and chat card show the requested button, profile, target, abbreviated run and expiration with Allow once and Deny. The gate refuses standing decisions. The default lifetime is 60 seconds, adjustable via approvalMs from 50 to 120000 milliseconds. A rejection, expiry or cancellation withdraws the pending decision. Approval authorizes an attempt. The adapter can still refuse a changed target. The host launches runs through the native entry above. The panel only answers requests.
- Before dispatch the checkpoint records the pending action. After a crash, inspect the effect independently. Resume with reconciled true and interactionResolution set to applied to suppress repetition, or not-applied to ask for fresh approval. Leave the run paused if the effect cannot be determined. A dispatched action cannot be undone by cancellation.

To exercise real controls with a locally installed Chrome and playwright-core, run from node-bot in PowerShell. The browser uses a new offline headless context with GPU disabled. The dedicated form is never shown. No personal session is used.

~~~powershell
$env:MANA_OWNED_FIXTURES = '1'
node --test --test-concurrency=1 --test-name-pattern='owned HWND|fresh headless|process death' test/local-agent.test.js
~~~

The tests programmatically answer the real gate. They do not drive the launcher UI. The crash test terminates a separate Node process immediately after a local file effect and checks that restart cannot silently replay it. This is a deterministic substitute for crashing during a real GUI operation.

## Opt-in runtime host

Install the combined tree including Beluga e3d714f1. The server mounts no host by default. Enable both MANA_LOCAL_ONLY=1 and MANA_LOCAL_AGENT=1 in the process environment. The server entry installs the local-only network guard at boot. Embedded hosts must call require("./local-only").installLocalOnlyGuard() before loading the server. Injected settings alone are rejected. Host creation and each start verify the installed socket and fetch wrappers. The guard covers Node TCP and fetch, allows local network addresses and does not sandbox subprocesses. The native caller can then use `app.locals.localAgentHost.localAgent(request)` with the request above. The host receives Mana's local model loop, reviewer, game check, resource coordinator and shared approval gate. Pass dedicated adapters as `createApp({ localAgentSources })` only from trusted host code. No chat command, HTTP endpoint or automatic job is added. Missing integration modules or disabled local-only mode prevent startup when explicitly enabled.

The private proposal directory defaults to local-agent under Mana's data directory. Only one host owns it. Await `app.locals.localAgentHost.close()` before reusing it with a fresh gate. Shutdown pauses running jobs and releases proposal ownership after settlement. The built-in HTTP listener and authenticated shutdown endpoint await the same close promise before closing the listener or tearing down dependencies. Embedded listeners should use createManaHttpServer(app) or explicitly await the host close. Cancelled sandbox test approvals disappear without counting as denials. Starting a test consumes its exact approval even if native execution subsequently fails. The authenticated shutdown endpoint waits up to 15 seconds for the owned llama-server child to exit. A timeout returns HTTP 503 and leaves the backend running for a retry. A withdrawn browser grant is checked again after asynchronous validation and immediately before DOM activation.

## Optional Specializer callback

Pass `onAgentFailure({ runId, stepId, phase, code, evidenceRefs })` in createSelfWork options. The notification runs asynchronously without blocking the run. Observer throws and rejected promises are isolated. Delivery is best effort. No file contents, issue, tool arguments, target IDs, error messages or outputs are included.

- runId is the lowercase v4 UUID. stepId is runId + "/" + the positive decimal action number. evidenceRefs contains up to six earlier same-run step IDs, oldest first.
- Phases are observe, interact, read, plan, edit, terminal, review, finish and done. Codes are action_failed, test_failed, review_failed, approval_denied, approval_expired, cancelled and target_changed. A declined interaction is never evidence of a software defect.
- With the separate Beluga adapter at e3d714f1, use createLocalAgentHost from local-agent-host.js with a private absolute dataDir outside the worktree and normal self-work options. It supplies the callback and returns localAgent and proposals. List drafts with proposals.list(), explicitly request review with proposals.review(id) and revoke with proposals.rollback(id). Draft review does not activate changes or file an issue. Cichlid runs independently without this optional module.

## Serialized request regression fixtures

The Windows correctness test asserts the first and cumulative UTF-8 byte counts of actual serialized request bodies at the fetch boundary of Mana's tool reply and goal review loops. The same fixed add issue, scripted calls and deterministic test summary are used on stock bench and this entry. Retry inserts a failed match, reread and replan. Use Node 22 with stock self-work defaults, three review passes, standard Git diff headers and seven-digit object abbreviations. Different Git or model settings can change these byte counts. Both paths include three review calls, finish, forced final answer and goal review.

| Scenario | Requests | Stock bytes | Profiled bytes |
| --- | ---: | ---: | ---: |
| First input | 1 | 7,569 | 2,974 |
| Successful run | 10 | 89,336 | 62,795 |
| With retry | 13 | 122,945 | 84,742 |

Sampling fields are empty in the harness. The separately scripted adversarial verdict adds no HTTP request. The figures exclude chat templates, generation, cache behavior, model loading and any extra production reviewer traffic. They measure this fixture only. Aether compatibility, tokens, live sandbox behavior, latency and model success rates remain unverified.
