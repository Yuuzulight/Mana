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

A point must be inside the latest capture and less than ten seconds old. The helper rechecks identity, foreground, geometry, DPI and hit. For a direct child HWND it verifies the UIA runtime ID, then invokes a control or replaces a writable edit value. It never redirects a failed child operation to the root.

For a childless top-level canvas the helper requires active keyboard focus on the root, no foreign mouse capture, no menu or move loop, and an identical second PrintWindow rendering before dispatch. A dry run checks these conditions without delivering input. The helper addresses WM_LBUTTONDOWN and WM_LBUTTONUP to that exact HWND. Typing clicks first and sends WM_CHAR for each of 1 to 256 BMP characters excluding controls and surrogates. This inserts text according to the target's own handling. No global input, cursor motion, clipboard, synthetic key chords or cross-window routing. Each message rechecks target identity, geometry, hit and focus. SendMessageTimeout allows up to 250 ms per message with a three-second sequence budget and the outer eight-second RPC deadline. Partial delivery remains possible. Do not replay a failure. Successful delivery does not prove an arbitrary app accepted the action.

Capture again after an action, listing, snapshot or error. A token cannot freeze application content. PrintWindow output depends on the renderer. A changing canvas may be refused. Canvas pixels carry no accessible labels or password flags. Only use dedicated, non-sensitive windows.

`lookup_click` and `lookup_type` accept hwnd and target (exact automation ID or name), plus text for typing. Only a complete, unambiguous miss permits automatic capture. A dry miss returns unresolved without reading pixels. Set the three variables below or supply a trusted visionAdapter to createSource with the same opt-in flag. No model is bundled or started. The demo injects MockVisionGrounder with fixed client points on a custom-painted form that has no child HWNDs and an empty UIA snapshot. Independent fixture counters verify down/up counts and the exact typed string. This tests routing and dispatch, not visual recognition.

## Measured results

[Raw samples and phase timings](benchmark.json) on Windows 10.0.26300, Node v22.23.4, .NET 10 Release, below normal priority. The separate WinForms fixture runs on a private non-input desktop. Only the two HWNDs and PID from its startup pipe are admitted. The demo checks both PIDs and waits for fixture exit. The verified demo took 3764.084 ms including startup and cleanup. The benchmark took 59324.232 ms.

Cold means first use per operation in one persistent helper, excluding process startup. Cold focus moves to the alternate form. Each warm focus returns from it. Each row has 25 subsequent samples with nearest-rank percentiles. Times include Node RPC, validation, reply, independent fixture state RPC and assertions. No waits are subtracted. Capture and point click now use the smaller, childless canvas. Their timings are not directly comparable to the prior main-window UIA path. Point click excludes initial capture and includes the fresh rendering check. Selection still spends about two seconds in dispatch.

| Operation | Cold ms | Warm median ms | Warm p95 ms | Verified effect |
|---|---:|---:|---:|---|
| snapshot | 247.689 | 88.624 | 108.718 | Prior text, focus and filtered controls |
| click | 19.452 | 14.928 | 18.557 | One increment |
| type | 35.025 | 18.921 | 23.204 | Unicode value |
| focus_window | 21.033 | 5.145 | 7.353 | Active HWND |
| toggle | 21.446 | 16.335 | 19.453 | Alternating check state |
| select | 2060.208 | 2054.515 | 2068.010 | Alternating selected index |
| scroll | 496.696 | 17.735 | 23.508 | Top row changes by one |
| capture_window | 40.753 | 5.143 | 7.808 | Canvas PNG dimensions, bounds and DPI |
| click_point | 12.268 | 7.369 | 12.309 | Canvas increment and two messages |

### Selection and snapshot profiling

The [81b3a98b baseline](benchmark-81b3a98b.json) remains separate. Its snapshot p95 was 114.410 ms, of which the walk phase had p95 112.854 ms. The helper now requests UIA metadata together for each visited element, preserving the traversal limits. Values are read only after filtering and rechecking sensitive flags. No subtree or text-value prefetch is used. All action validation remains live. Walk p95 measured 106.9399 ms. Total snapshot p95 fell to 108.718 ms but median rose from 77.982 to 88.624 ms. Machine load varied, so this does not establish a general speedup.

The native client reads back AutoSetFocus after setting it. Two consecutive selections with automatic focus enabled took 2026.351 and 2024.679 ms inside Select. A diagnostic using native FindFirst by runtime ID with automatic focus disabled still took 2021.080 and 2014.593 ms, including the second selection with unchanged list focus. The bounded production walker was retained. With automatic focus off, the full benchmark recorded a median 2016.8328 ms inside Select. Neither trial established a faster selection mechanism. No inaccessible provider delay was subtracted or replaced with a fixture shortcut.

### Earlier Invoke and SetValue diagnostic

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

## Opt-in local HTTP vision

```powershell
$env:MANA_WINDOWS_LOCAL_VLM = "1"
$env:MANA_WINDOWS_VLM_ENDPOINT = "http://127.0.0.1:18947/v1/chat/completions"
$env:MANA_WINDOWS_VLM_MODEL = "qwen35"
```

Use a trusted offline server. It receives the unredacted client PNG and target and must support OpenAI chat completions with strict JSON schema. Mana pins localhost to 127.0.0.1 and also accepts literal 127.0.0.1 or [::1]. Only plain HTTP at this exact route is supported. Direct connections bypass DNS and proxies. Redirects fail. The deadline is 8 seconds and the response limit is 64 KiB. Warm the server before grounding. No retry occurs on error.

Only one completed unique result is accepted. Integer pixel values are zero-based. Normalized fractions 0 through 1 and grid1000 integers 0 through 1000 map independently to the first through last client pixels. No screen offset or DPI multiplier applies. Valid coordinates can still hit the wrong control. Verify the resulting state before continuing, especially before typing.

### Private canvas trial on RTX 5080

Used local llama-server b10507 CUDA 12.4 with Qwen3.5-9B-Q4_K_M.gguf and mmproj-Qwen3.5-9B-F16.gguf from D:/Mana/tools/llama/gguf-models. Server options included `--offline --host 127.0.0.1 --port 18947 -a qwen35 -ngl 99 -c 4096 -np 1 --reasoning off --image-min-tokens 1024`. After a blank-image warmup, set `MANA_TEST_PRIVATE_VLM=1` only for the real test. Otherwise the test starts a loopback stub. Run after building the helper.

```powershell
node --test --test-concurrency=1 node-bot/test/local-vision-grounder.test.js
```

Single samples in ms. Total includes snapshot through click reply, excluding setup and independent state checks.

| Path | Snapshot | Capture | HTTP including decoding | Click | Total | Client point | Count change |
|---|---:|---:|---:|---:|---:|---|---:|
| Stub | 55.048 | 23.889 | 2.619 | 10.107 | 91.869 | 40,24 | +1 |
| Warm grid1000 | 56.102 | 19.564 | 1234.065 | 10.449 | 1320.496 | 75,30 | +1 |

Both verified two messages on an isolated childless canvas. The real fixture PID was 31936 and HWND 11274994. Server logs reported 33/33 layers offloaded, 1024 image tokens, 534.15 ms prompt evaluation and 615.12 ms generation. Sampled host RAM peaked at 73.95% for this run and 74.67% across trials with an 82% stop threshold. GPU memory after inference was 9027 MiB including other workloads. After teardown the GPU returned to P8.

Earlier calibration attempts included a cold timeout (no click) and two warm misses with the prior fraction-oriented prompt at (105,50) and (112,60). Each miss left the counter unchanged. One successful grid sample cannot establish general accuracy or latency.
