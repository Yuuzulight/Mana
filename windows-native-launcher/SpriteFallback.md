# Windows PNG fallback

When Live2D is unavailable, the launcher tries the packaged Sylphira C ABI
library. Set `MANA_SYLPHIRA_SPRITES=0` to force the legacy PNG swap. A missing
library or failed sprite load also leaves the legacy renderer available.

Place `idle.png` and optionally `talking.png` in `assets/avatar`. Sylphira
also recognizes state pairs such as `excited.png` and `excited-talking.png`.
A missing pair uses the base pair. A state with only a closed picture keeps
that picture while speaking.

The launcher applies both setters before reading the final BGRA frame.
Either setter can request a redraw. Unchanged frames can still need initial
presentation, a resize, or a retry after a failed blit.

## Historical Windows overlay measurements

[Sylphira benchmark record at 7161597](https://github.com/Yuuzulight/Sylphira/blob/7161597f85e90e6452d6dc698141239bf0af9037/docs/performance.md#mana-native-windows-sprite-fallback)
reports Mana `a794854c` and Sylphira `aa15a3d` on a Ryzen 7 5800X, Windows 11
build 26300. Each cell shows **legacy PNG → Sylphira**, using medians from
four fresh processes per renderer and the same 468 × 576 sprite pair.

| 12-second phase | CPU (% of one core) | Working set (MiB) | Private memory (MiB) | Presented frames |
| --- | ---: | ---: | ---: | ---: |
| Idle after first frame | 3.64 → 4.35 | 54.35 → 56.28 | 15.01 → 17.01 | 0 → 0 |
| Paced speech | 4.36 → 5.20 | 58.81 → 58.55 | 18.80 → 18.43 | 12 → 48 |

CPU samples overlapped. The higher speech frame count reflects mouth
changes. These data do not establish a general CPU or memory saving.
The historical harness presents a layered window, so the measurements
cannot establish zero GPU use by the desktop compositor.

For a CPU-only check, supply the pinned `MANA_SYLPHIRA_FFI_BINARY` from
the [build action](../.github/actions/build-sylphira-ffi/action.yml) and run
this test from the repository root. With the DLL supplied, it checks
redraw signals and pixel values in memory without creating a window.

```powershell
dotnet test windows-native-launcher/ManaNativeLauncher.Tests -m:1 --filter FullyQualifiedName~PackagedLibraryReturnsPerStateFramesAndSkipsUnchangedInputs
```
