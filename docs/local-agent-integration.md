# Network enforcement and shutdown integration

The original local integration 039df319 applies the complete diff from 3c30e5d214333b6adf0e1d8d3ee86cd64a124424 to Beluga e3d714f160e483cdc3d674c83ae8b042ab8c45ea on Cichlid cf108a394bf64ec260b1ae7dbc94e1a4ac57cd7c. The remaining changes in that integration are this note and integration tests appended to node-bot/test/local-agent.test.js. The PR rebases the agent onto the merged Specializer and defers access to runtime state until the startup module is used.

Run from node-bot on Windows with Node 22.23.4, normal dependencies and a checkout-local ws package.

~~~powershell
node --test --test-concurrency=1 --test-name-pattern='combined host|server local agent host|loopback shutdown' test/local-agent.test.js
node --test --test-concurrency=1 test/local-only.test.js test/agent-failure-proposals.test.js test/approval-gate.test.js test/self-work-test-approval.test.js test/llama-server-runtime.test.js test/llama-shutdown.test.js test/llama-health-shutdown.test.js test/llama-adapter-shutdown.test.js test/lora-adapters.test.js test/resource-integration.test.js test/chat-models.test.js
~~~

The first command checks default-off behavior, missing or replaced network guards and combined runtime ownership. A real authenticated loopback shutdown request arrives while a fixture test approval is pending. A deliberate delay holds the agent open while the test checks withdrawal, late approval rejection, repeated host and listener close, and retention of proposal ownership. It then checks settlement, a single proposal release, browser teardown and exit ordering, and fresh host startup. Browser shutdown and process exit are intercepted. No browser or model is launched.

The lifecycle fixture also checks contention from separate Node processes, replay deduplication, repair, fresh approval, review and revocation. Model responses, human decisions and the Windows sandbox boundary are scripted. Node executes the fixed fixture test in a disposable worktree. The second command includes process-death recovery, approval cancellation and local network guard tests. The Node guard covers TCP and fetch and permits local network access. It does not isolate subprocesses.

The second command also tests a harmless Node child with a delayed exit, already-exited child handling and a simulated 15-second timeout with late recovery. An authenticated loopback test substitutes a timeout in the runtime and checks HTTP 503 without browser shutdown or process exit. In-flight cancellation and executor failure use controlled promises to verify that only the consumed approval disappears. No live model or native AppContainer execution is involved.

Authenticated shutdown permanently blocks new shared llama-server starts before agent pause. A simulated resource coordinator delays admission through concurrent requests and ignores cancellation. The tests cover release before and after the 15-second deadline using a mock clock, with one lease release and zero spawns. A timeout leaves the fence up and the admin route reports failure. A retry can drain after settlement. Ordinary unloads and model swaps retain restart behavior. This scope excludes standalone host disposal and does not bound arbitrary agent cleanup.

A harmless Node child owns an ephemeral loopback listener and stalls before sending health headers. The authenticated shutdown test uses a real fetch redirected to this listener, checks child exit before browser cleanup and rebinds the port. Process exit and browser cleanup are intercepted. Separate controlled promises check late response decoding and retry wakeup. A transport ignoring cancellation may continue its own work, but cannot resume startup.

Three more authenticated shutdown cases stall adapter GET headers, JSON decoding and POST headers on disposable Node listeners. The tests return synthetic success after native fetch cancellation and verify no extra POST, adapter publication or restart, child exit before browser cleanup and successful port reuse. A POST already received by a server cannot be undone by cancellation. Controlled admission fixtures release grants arriving after shutdown at both the turn and operation queues. Residency startup still uses the bounded drain and prior-child exit retains its existing deadline.
