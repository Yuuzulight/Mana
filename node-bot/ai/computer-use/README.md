# Local Windows UI Automation

Off by default. Requires Windows and the .NET 10 SDK with Windows Desktop packs. From the repository root in PowerShell, build and verify serially. These commands use a private desktop and need no app configuration.

```powershell
[System.Diagnostics.Process]::GetCurrentProcess().PriorityClass = 'BelowNormal'
dotnet build node-bot/ai/computer-use/helper -c Release -m:1 -p:UseSharedCompilation=false -p:NuGetAudit=false --source .
node --test --test-concurrency=1 node-bot/test/windows-computer-use.test.js
node scripts/demo-computer-use.mjs
node scripts/demo-computer-use.mjs --benchmark
```

Build before testing. Native tests skip without the Windows binary. The demo and benchmark fail if isolation or verification fails. The benchmark rewrites [benchmark.json](benchmark.json).

## Operating boundaries

Set `MANA_WINDOWS_UIA=1` and `MANA_WINDOWS_UIA_EXE` to one trusted, fully qualified local executable path in the bot environment. Restart Mana, enable Desktop Control for the chat and approve the app when prompted. Choose a dedicated app with no private data. The exact path limits what the helper can access, while existing session approvals use the executable basename. Avoid broadly capable applications. This gate applies to the new tools only. Existing desktop controls remain separate.

Local user chat exposes `computer_use__` tools. Start with `ping` and `list_windows`. Use the returned decimal string hwnd to `focus_window`, then `snapshot` the listed foreground window (hwnd optional). Use the latest ref and hwnd for `click`, `type` (replace the entire writable value), or `hotkey` (key enum Ctrl+A, Enter, Escape on focused native edits). Set `dryRun: true` on any action to validate without dispatch. Take another snapshot to confirm results. Listing, focusing, a new snapshot, or a helper error clears refs. Re-list after title changes. The helper checks executable, PID, creation time, thread, title, visibility, elevation and foreground. Windows can deny activation. UIA providers can change between validation and invocation.

The helper accepts UTF-8 JSON-RPC 2.0 requests with integer ids and object params, one per line, one outstanding request per chat turn at a time. It starts lazily and exits at turn completion or pipe EOF. Stop, pause or app revocation cancels an active action. Turn cancellation and the eight-second RPC deadline terminate the helper. Already dispatched actions may have taken effect. Never blindly retry. No shell, global input, clipboard, screenshots or coordinate fallback. UIA password flags and field labels filter sensitive subtrees, but unlabeled secrets in ordinary visible text can still appear. Treat window content as untrusted.

## Measured results

Windows 10.0.26300, Node v22.23.4, Release build. One helper PID with two self-created WinForms windows on a separate desktop that was never switched onto the display. Three warmup rounds followed by 25 measured rounds. Timings run from the Node call to the decoded reply and exclude independent state checks. Percentiles use nearest rank.

| Method | Median ms | p95 ms | Checked each round |
|---|---:|---:|---|
| snapshot | 18.661 | 22.764 | Previous value, focus, button and filtered fields |
| click | 2014.785 | 2020.922 | Exactly one counter increment |
| type | 2013.262 | 2023.854 | Exact Unicode text |
| focus_window | 2.866 | 4.492 | Focus moved back from alternate window |

The demo took 4589.108 ms including startup and cleanup. In order, ping took 297.552 ms, list 15.367, alternate focus 17.825, return focus 1.781, snapshot 115.652, type 2020.325, select all 14.802, Enter 17.349, Escape 16.564 and click 2011.479. Selection and both key handlers were verified.

Click and type each took about two seconds even warm. The cause was not isolated. These are real UIA calls to an in-process harness on a separate thread. On this non-input desktop the fixture uses Form.Activate and the root of GetFocus on the UI thread. Production uses SetForegroundWindow and GetForegroundWindow. Production foreground policy, minimized restore, elevated targets, cross-process providers, Toggle and SelectionItem were not exercised. No real desktop apps or live model sessions were tested.
