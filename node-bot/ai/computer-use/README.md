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

[Warm samples and phase timings](benchmark.json) were recorded on Windows 10.0.26300 with Node v22.23.4 and a .NET 10 Release build. The helper launches a separate, below-normal-priority fixture. That process creates a private non-input desktop, runs the WinForms message loop and reads commands on a separate thread. The helper opens only that desktop in fixture mode and pins the child process and both top-level HWNDs from its startup pipe. The demo verifies both PIDs remain stable, then checks the child exits on pipe closure.

Three warmup rounds precede 25 measured rounds. Each sample includes the Node request, validation, synchronous UIA work, decoded reply, another RPC to read state on the fixture UI thread and assertions. The focus sample starts after confirming the alternate window has focus. No dispatch wait is subtracted. The JSON includes nearest-rank percentiles, raw samples in milliseconds, reply-only timings and helper phase durations. The full benchmark took 2054.605 ms including startup and cleanup.

| Method | Verified median ms | Verified p95 ms | Reply-only p95 ms | Checked each round |
|---|---:|---:|---:|---|
| snapshot | 26.865 | 30.516 | 29.982 | Prior text, focus, button and filtered fields |
| click | 10.613 | 13.171 | 12.904 | Exactly one counter increment |
| type | 11.990 | 15.142 | 14.663 | Exact Unicode text |
| focus_window | 3.325 | 4.739 | 4.422 | Focus moved back from alternate window |

The cold demo took 651.326 ms including startup and cleanup. Ping took 370.222 ms, list 17.133, alternate focus 15.687, return focus 4.283, snapshot 125.461, type 19.549, select all 13.155, Enter 14.341, Escape 12.430 and click 9.772. The first snapshot exceeded 100 ms. The three hotkeys were checked against the selected text and key counters.

### Diagnosing the two-second wait

The [original samples](benchmark-baseline.json) at `846b7ec7` used an in-process fixture and stopped timing at the decoded reply. Original median/p95 ms were 18.661/22.764 for snapshot, 2014.785/2020.922 for click, 2013.262/2023.854 for type and 2.866/4.492 for focus. The old demo took 4589.108 ms. Fixture and timing differences prevent a direct comparison of small changes.

Single cold diagnostic runs isolated time inside the pattern call, in ms.

| Configuration | Invoke dispatch | SetValue dispatch |
|---|---:|---:|
| Managed UIA, original in-process fixture | 2008.6457 | 2007.0209 |
| Managed UIA, separate pumped process | 2005.6247 | 2012.6862 |
| Native UIA, separate process, automatic focus on | 2004.1556 | 2017.7959 |
| Native UIA, separate process, automatic focus off | 0.7652 | 3.2075 |

Run `node scripts/demo-computer-use.mjs --compare-focus` to reproduce automatic focus on the private fixture only. Compare with the ordinary demo. Changing this setting alone reproduced the wait. The exact internal Windows timeout was not traced. No RPC deadline was shortened. With automatic focus off, warm p95 dispatch was 0.3088 ms for Invoke and 2.0615 ms for SetValue.

For HWND-backed Invoke and Value controls the helper now uses IUIAutomation2 with AutoSetFocus disabled. It verifies the native child belongs to the checked foreground root and PID and matches the managed runtime ID, then revalidates the original ref before dispatch. Failed native binding is refused. The caller remains responsible for explicit window focus.

### Limits

These results cover a small WinForms UI on a private desktop. Fixture focus uses Form.Activate and the root of GetFocus on its UI thread. Production uses SetForegroundWindow and GetForegroundWindow. Real foreground policy, minimized restore, elevated targets, other providers and live model sessions were not exercised. Virtual controls without HWNDs, Toggle and SelectionItem keep the managed path and may still incur automatic focus delays. The harness never switched the input desktop or interacted with other applications.
