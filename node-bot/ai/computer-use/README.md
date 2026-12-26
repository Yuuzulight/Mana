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

The helper accepts UTF-8 JSON-RPC 2.0 requests with integer ids and object params, one per line, one outstanding request per chat turn at a time. It starts lazily and exits at turn completion or pipe EOF. Stop, pause or app revocation cancels an active action. Turn cancellation and the eight-second RPC deadline terminate the helper. Already dispatched actions may have taken effect. Never blindly retry. No shell, global input, clipboard or desktop capture. UIA password flags and field labels filter sensitive subtrees, but unlabeled secrets in ordinary visible text can still appear. Treat window content as untrusted.

## Patterns and client pixels

Use latest refs for `toggle`, `select` and `scroll` (direction `up` or `down`). These bind native TogglePattern, SelectionItemPattern and ScrollPattern. For a virtual item the helper searches up to 256 children of its HWND parent for the identical runtime ID. Unsupported providers fail closed.

`capture_window` returns **unredacted** client pixels, including any visible sensitive text, as base64 PNG. Use only with a dedicated non-sensitive app. The helper calls PrintWindow with PW_CLIENTONLY into a CPU bitmap, capped at 8,388,608 pixels and 8 MiB encoded PNG. Bounds are the client origin in screen pixels and its physical width and height. DPI is GetDpiForWindow. Use integer PNG offsets directly, without rescaling. For example, subtract bounds.x and bounds.y from a UIA screen center and floor both results. Pass hwnd, captureId, x and y to `click_point` or add text for `type_at_point`. Dry capture returns geometry only.

A point must be inside the latest capture and hit a visible direct child HWND supporting the appropriate UIA pattern. The helper checks identity, foreground, geometry, DPI, hit and runtime ID again before dispatch. The operation invokes the control or replaces a writable edit value. It cannot interact with arbitrary canvas pixels. Capture again after actions, listings, snapshots or errors. A token cannot freeze application content. PrintWindow output depends on the target renderer.

`lookup_click` and `lookup_type` accept hwnd and target (exact automation ID or name), plus text for typing. Only a complete, unambiguous miss permits automatic capture. A dry miss returns unresolved without reading pixels. Enable `MANA_WINDOWS_LOCAL_VLM=1` **and** inject a trusted local visionAdapter into createSource with async locate({ target, frame, signal }) returning { x, y }. No model is bundled or started. The demo injects MockVisionGrounder with deterministic fixture centers for missing aliases. This tests routing and dispatch, not visual recognition.

## Measured results

[Raw samples and phase timings](benchmark.json) on Windows 10.0.26300, Node v22.23.4, .NET 10 Release, below normal priority. The separate WinForms fixture runs on a private non-input desktop. Only the two HWNDs and PID from its startup pipe are admitted. The demo checks both PIDs and waits for fixture exit. The verified demo took 3499.647 ms including startup and cleanup. The benchmark took 59142.623 ms.

Cold means first use per operation in one persistent helper, excluding process startup. Cold focus moves to the alternate form. Each warm focus returns from it. Each row has 25 subsequent samples with nearest-rank percentiles. Times include Node RPC, validation, reply, independent fixture state RPC and assertions. No waits are subtracted. Click point excludes the separately measured capture. Selection still spends about two seconds in dispatch.

| Operation | Cold ms | Warm median ms | Warm p95 ms | Verified effect |
|---|---:|---:|---:|---|
| snapshot | 194.366 | 77.982 | 114.410 | Prior text, focus and filtered controls |
| click | 12.096 | 10.993 | 22.562 | One increment |
| type | 20.318 | 13.965 | 20.186 | Unicode value |
| focus_window | 17.175 | 4.368 | 8.771 | Active HWND |
| toggle | 12.903 | 12.688 | 21.121 | Alternating check state |
| select | 2052.789 | 2043.120 | 2060.032 | Alternating selected index |
| scroll | 472.128 | 14.330 | 25.396 | Top row changes by one |
| capture_window | 28.307 | 9.270 | 13.244 | PNG header, dimensions, client bounds and DPI |
| click_point | 21.213 | 19.976 | 27.266 | Second increment |

### Diagnosing the two-second wait

The [original samples](benchmark-baseline.json) at `846b7ec7` used an in-process fixture and stopped timing at the decoded reply. Original median/p95 ms were 18.661/22.764 for snapshot, 2014.785/2020.922 for click, 2013.262/2023.854 for type and 2.866/4.492 for focus. The old demo took 4589.108 ms. Fixture and timing differences prevent a direct comparison of small changes.

Single cold diagnostic runs isolated time inside the pattern call, in ms.

| Configuration | Invoke dispatch | SetValue dispatch |
|---|---:|---:|
| Managed UIA, original in-process fixture | 2008.6457 | 2007.0209 |
| Managed UIA, separate pumped process | 2005.6247 | 2012.6862 |
| Native UIA, separate process, automatic focus on | 2004.1556 | 2017.7959 |
| Native UIA, separate process, automatic focus off | 0.7652 | 3.2075 |

Run `node scripts/demo-computer-use.mjs --compare-focus` to reproduce automatic focus on the private fixture only. Compare with the ordinary demo. Changing this setting alone reproduced the wait. The exact internal Windows timeout was not traced. No RPC deadline was shortened. In the earlier four-operation run, warm p95 dispatch was 0.3088 ms for Invoke and 2.0615 ms for SetValue.

For HWND-backed Invoke and Value controls the helper now uses IUIAutomation2 with AutoSetFocus disabled. It verifies the native child belongs to the checked foreground root and PID and matches the managed runtime ID, then revalidates the original ref before dispatch. Failed native binding is refused. The caller remains responsible for explicit window focus.

### Limits

These results cover a small WinForms UI on a private desktop. Fixture focus uses Form.Activate and the root of GetFocus on its UI thread. Production uses SetForegroundWindow and GetForegroundWindow. Real foreground policy, minimized restore, elevated targets, other providers and live model sessions were not exercised. Generic click can still use managed pattern fallbacks. The fixture only exercises one DPI configuration. The harness never switched the input desktop or interacted with other applications.
