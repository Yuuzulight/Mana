use crate::{AppState, ManaSettings};
use std::time::Duration;
use tauri::{Emitter, Manager};
use windows_sys::Win32::{
    Foundation::*,
    Graphics::{Dwm::*, Gdi::*},
    System::Threading::*,
    UI::{
        HiDpi::*,
        Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON, VK_RBUTTON},
        WindowsAndMessaging::*,
    },
};

const PERIOD: Duration = Duration::from_millis(220);

fn valid(r: RECT) -> bool {
    r.right > r.left && r.bottom > r.top
}
fn eligible(visible: bool, minimized: bool, cloaked: Option<u32>, own: bool) -> bool {
    visible && !minimized && cloaked == Some(0) && !own
}
fn covers(r: RECT, m: RECT) -> bool {
    r.left <= m.left + 2 && r.top <= m.top + 2 && r.right >= m.right - 2 && r.bottom >= m.bottom - 2
}
fn listed(name: &str, extra: &[String]) -> bool {
    name.eq_ignore_ascii_case("ffxiv_dx11.exe")
        || (!name.is_empty() && extra.iter().any(|n| name.eq_ignore_ascii_case(n.trim())))
}
fn seat(r: RECT, target: RECT, screen: RECT, offset: i32) -> Option<(i32, i32)> {
    let w = r.right - r.left;
    let h = r.bottom - r.top;
    let lo = target.left.max(screen.left);
    let hi = target.right.min(screen.right);
    if hi <= lo || target.top < screen.top + h || target.top > screen.bottom {
        return None;
    }
    let x = if hi - lo >= w {
        r.left.clamp(lo, hi - w)
    } else {
        lo + (hi - lo - w) / 2
    };
    Some((
        x.clamp(screen.left, (screen.right - w).max(screen.left)),
        (target.top - h + offset.clamp(-300, 300)).clamp(screen.top, screen.bottom - h),
    ))
}
fn region(r: RECT) -> RECT {
    // Match CSS scale(0.66) around bottom center. Round margins inward
    // to exclude partially covered pixels at fractional monitor scales.
    let dx = ((r.right - r.left) * 17 + 99) / 100;
    let dy = ((r.bottom - r.top) * 34 + 99) / 100;
    RECT {
        left: r.left + dx,
        right: r.right - dx,
        top: r.top + dy,
        bottom: r.bottom,
    }
}

fn choose_bounds(dwm: Option<RECT>, fallback: impl FnOnce() -> Option<RECT>) -> Option<RECT> {
    dwm.filter(|r| valid(*r))
        .or_else(fallback)
        .filter(|r| valid(*r))
}
unsafe fn bounds(hwnd: HWND) -> Option<RECT> {
    let mut r: RECT = std::mem::zeroed();
    let ok = DwmGetWindowAttribute(
        hwnd,
        DWMWA_EXTENDED_FRAME_BOUNDS as u32,
        (&mut r as *mut RECT).cast(),
        std::mem::size_of::<RECT>() as u32,
    ) >= 0;
    choose_bounds(ok.then_some(r), || physical_rect(hwnd))
}
unsafe fn physical_rect(hwnd: HWND) -> Option<RECT> {
    let mut r: RECT = std::mem::zeroed();
    // Only accept unvirtualized coordinates alongside DWM physical pixels.
    let old = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    if old.is_null() {
        return None;
    }
    let ok = GetWindowRect(hwnd, &mut r) != 0;
    SetThreadDpiAwarenessContext(old);
    ok.then_some(r)
}
unsafe fn monitor(hwnd: HWND) -> Option<RECT> {
    let mut info: MONITORINFO = std::mem::zeroed();
    info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
    (GetMonitorInfoW(MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST), &mut info) != 0)
        .then_some(info.rcMonitor)
}
unsafe fn process(pid: u32) -> String {
    let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
    if handle.is_null() {
        return String::new();
    }
    let mut path = [0u16; 1024];
    let mut len = path.len() as u32;
    let ok = QueryFullProcessImageNameW(handle, 0, path.as_mut_ptr(), &mut len);
    CloseHandle(handle);
    if ok == 0 {
        return String::new();
    }
    String::from_utf16_lossy(&path[..len as usize])
        .rsplit(char::from(92))
        .next()
        .unwrap_or_default()
        .to_owned()
}

unsafe fn foreground() -> Option<(RECT, RECT, u32)> {
    checked_target(GetForegroundWindow())
}
unsafe fn checked_target(hwnd: HWND) -> Option<(RECT, RECT, u32)> {
    if hwnd.is_null() || hwnd == GetShellWindow() || hwnd == GetDesktopWindow() {
        return None;
    }
    let mut pid = 0;
    GetWindowThreadProcessId(hwnd, &mut pid);
    let mut cloak = 0u32;
    let hr = DwmGetWindowAttribute(
        hwnd,
        DWMWA_CLOAKED as u32,
        (&mut cloak as *mut u32).cast(),
        4,
    );
    if !eligible(
        IsWindowVisible(hwnd) != 0,
        IsIconic(hwnd) != 0,
        (hr >= 0).then_some(cloak),
        pid == 0 || pid == std::process::id(),
    ) {
        return None;
    }
    Some((bounds(hwnd)?, monitor(hwnd)?, pid))
}

pub fn foreground_game(s: &ManaSettings) -> bool {
    s.gaming_mode_detection && is_game(s, unsafe { foreground() })
}

fn is_game(s: &ManaSettings, fg: Option<(RECT, RECT, u32)>) -> bool {
    fg.is_some_and(|(r, m, pid)| covers(r, m) || listed(&unsafe { process(pid) }, &s.game_processes))
}

unsafe fn refresh(hwnd: HWND, s: &ManaSettings) -> bool {
    let fg = if s.gaming_mode_detection || s.companion_anchor == "window" {
        foreground()
    } else {
        None
    };
    let game = s.gaming_mode_detection && is_game(s, fg);
    let target = match s.companion_anchor.as_str() {
        "window" => fg.map(|(r, m, _)| (r, m)),
        "taskbar" => {
            let bar = FindWindowW(windows_sys::w!("Shell_TrayWnd"), std::ptr::null());
            checked_target(bar).map(|(r, m, _)| (r, m))
        }
        _ => None,
    };
    if let Some((t, m)) = target {
        let Some(mut r) = bounds(hwnd) else {
            return game;
        };
        let original = (r.left, r.top);
        // Follow horizontal moves as well as vertical ones. On the taskbar,
        // preserve the user-selected horizontal position.
        if s.companion_anchor == "window" {
            let width = r.right - r.left;
            r.left = t.left + (t.right - t.left - width) / 2;
            r.right = r.left + width;
        }
        let offset = *s
            .companion_offsets
            .get(s.active_avatar_slug.as_deref().unwrap_or(""))
            .unwrap_or(&0);
        if let Some((x, y)) = seat(r, t, m, offset) {
            if (x, y) != original
                && GetAsyncKeyState(primary(GetSystemMetrics(SM_SWAPBUTTON) != 0)) >= 0
            {
                SetWindowPos(hwnd, HWND_TOPMOST, x, y, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE);
            }
        }
    }
    game
}
fn overlay_style(old: u32, ignore: bool) -> u32 {
    let mut next = old | WS_EX_NOACTIVATE;
    if ignore {
        next |= WS_EX_TRANSPARENT | WS_EX_LAYERED
    } else {
        next &= !WS_EX_TRANSPARENT
    }
    next
}

fn primary(swapped: bool) -> i32 {
    if swapped {
        VK_RBUTTON as i32
    } else {
        VK_LBUTTON as i32
    }
}
fn verified(error: u32, actual: u32, expected: u32) -> bool {
    error == 0 && actual & WS_EX_NOACTIVATE != 0 && actual == expected
}
const TAG: *const u16 = windows_sys::w!("Mana.Presence.Live");
unsafe fn live(hwnd: HWND) -> bool {
    let mut pid = 0;
    let thread = GetWindowThreadProcessId(hwnd, &mut pid);
    thread == GetCurrentThreadId() && pid == std::process::id() && GetPropW(hwnd, TAG) == hwnd
}
#[derive(Clone, Copy, Debug, Default, serde::Serialize)]
pub struct RegionSnapshot {
    version: u64,
    compact: bool,
}

impl RegionSnapshot {
    fn record(&mut self, compact: bool, succeeded: bool) -> bool {
        if succeeded {
            self.version += 1;
            self.compact = compact;
        }
        succeeded
    }
}

// The UI thread is the sole writer. An unconfigured hidden window has no snapshot.
static APPLIED: std::sync::Mutex<RegionSnapshot> = std::sync::Mutex::new(RegionSnapshot {
    version: 0,
    compact: false,
});
pub fn snapshot() -> Option<RegionSnapshot> {
    let applied = *APPLIED.lock().unwrap();
    (applied.version > 0).then_some(applied)
}

thread_local! {static AREA:std::cell::Cell<Option<(usize,bool,i32,i32)>>=const {std::cell::Cell::new(None)};}
unsafe fn configure(hwnd: HWND, s: &ManaSettings) -> std::io::Result<()> {
    use std::io::Error;
    if !live(hwnd) {
        return Err(Error::other("Invalid companion or UI thread"));
    }
    SetLastError(0);
    let old = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
    if old == 0 && GetLastError() != 0 {
        return Err(Error::last_os_error());
    }
    let next = overlay_style(old, s.avatar_click_through);
    let mut error = 0;
    if old != next {
        SetLastError(0);
        if SetWindowLongW(hwnd, GWL_EXSTYLE, next as i32) == 0 {
            error = GetLastError();
        }
    }
    if !verified(error, GetWindowLongW(hwnd, GWL_EXSTYLE) as u32, next) {
        return Err(Error::other("Companion no-activate style failed"));
    }
    let auto = s.companion_auto_pass && !s.avatar_click_through;
    let mut r: RECT = std::mem::zeroed();
    if GetClientRect(hwnd, &mut r) == 0 {
        return Err(Error::last_os_error());
    }
    let key = Some((hwnd as usize, auto, r.right, r.bottom));
    if AREA.get() != key {
        let a = region(r);
        let shape = if auto {
            CreateRectRgn(a.left, a.top, a.right, a.bottom)
        } else {
            std::ptr::null_mut()
        };
        if auto && shape.is_null() {
            return Err(Error::last_os_error());
        }
        let succeeded = SetWindowRgn(hwnd, shape, 1) != 0;
        let error = (!succeeded).then(Error::last_os_error);
        if !APPLIED.lock().unwrap().record(auto, succeeded) {
            if auto {
                DeleteObject(shape);
            }
            return Err(error.unwrap());
        }
        AREA.set(key);
    }
    Ok(())
}
pub fn hide(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("companion") {
        if let Ok(h) = win.hwnd() {
            unsafe {
                if live(h.0 as HWND) {
                    ShowWindow(h.0 as HWND, SW_HIDE);
                    let _ = win.emit("presence-game", false);
                    let _ = win.emit("presence-hidden", ());
                }
            }
        }
    }
}
pub fn show(win: &tauri::WebviewWindow) -> tauri::Result<()> {
    let hwnd = win.hwnd()?.0 as HWND;
    let s = win.state::<AppState>().settings.lock().unwrap().clone();
    unsafe {
        configure(hwnd, &s)?;
        if let Some(applied) = snapshot() {
            let _ = win.emit("presence-region", applied);
        }
        if SetWindowPos(
            hwnd,
            HWND_TOPMOST,
            0,
            0,
            0,
            0,
            SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
        ) == 0
        {
            return Err(std::io::Error::last_os_error().into());
        }
    }
    let _ = win.emit("presence-shown", ());
    Ok(())
}
fn throttle(visible: bool, detect: impl FnOnce() -> bool) -> bool {
    visible && detect()
}
pub fn start(app: tauri::AppHandle) {
    let Some(win) = app.get_webview_window("companion") else {
        return;
    };
    let Ok(h) = win.hwnd() else { return };
    unsafe {
        if SetPropW(h.0 as HWND, TAG, h.0 as HWND) == 0 {
            return;
        }
    }
    // Only queue one tick at a time. Resolve the current window on the UI thread.
    std::thread::spawn(move || {
        let mut last = None;
        let mut repeat = 0u8;
        loop {
            std::thread::sleep(PERIOD);
            let (tx, rx) = std::sync::mpsc::channel();
            let handle = app.clone();
            if app
                .run_on_main_thread(move || unsafe {
                    let Some(win) = handle.get_webview_window("companion") else {
                        return;
                    };
                    let Ok(h) = win.hwnd() else { return };
                    let hwnd = h.0 as HWND;
                    if !live(hwnd) {
                        return;
                    }
                    let visible = IsWindowVisible(hwnd) != 0;
                    let game = throttle(visible, || {
                        let s = handle.state::<AppState>().settings.lock().unwrap().clone();
                        let previous = AREA.get();
                        match configure(hwnd, &s) {
                            Ok(()) if previous != AREA.get() => {
                                if let Some(applied) = snapshot() {
                                    let _ = win.emit("presence-region", applied);
                                }
                            }
                            Ok(()) => {}
                            Err(e) => eprintln!("Companion configuration failed: {e}"),
                        }
                        refresh(hwnd, &s)
                    });
                    if last != Some(game) || (visible && repeat == 0) {
                        let _ = win.emit("presence-game", game);
                        repeat = 5;
                    }
                    let _ = tx.send((Some(game), repeat.saturating_sub(1u8)));
                })
                .is_err()
            {
                break;
            }
            let Ok(state) = rx.recv() else { break };
            (last, repeat) = state;
        }
    });
}
#[cfg(test)]
mod tests {
    use super::*;
    fn rect(left: i32, top: i32, right: i32, bottom: i32) -> RECT {
        RECT {
            left,
            top,
            right,
            bottom,
        }
    }
    #[test]
    fn failed_removal_keeps_compact_snapshot_and_version() {
        let mut state = RegionSnapshot::default();
        assert!(state.record(true, true));
        assert!(!state.record(false, false));
        assert_eq!((state.version, state.compact), (1, true));
        assert!(state.record(false, true));
        assert_eq!((state.version, state.compact), (2, false));
        assert!(state.record(true, true));
        assert_eq!((state.version, state.compact), (3, true));
    }
    #[test]
    fn fractional_dpi_regions_stay_inside_bottom_center_artwork() {
        for percent in [100, 125, 150, 175, 225] {
            let w = (310 * percent + 50) / 100;
            let h = (420 * percent + 50) / 100;
            let client = rect(0, 0, w, h);
            for auto in [true, false, true, false] {
                let a = if auto { region(client) } else { client };
                if !auto {
                    assert_eq!((a.left, a.top, a.right, a.bottom), (0, 0, w, h));
                    continue;
                }
                assert!((0..100).contains(&(100 * a.left - 17 * w)));
                assert!((0..100).contains(&(100 * a.top - 34 * h)));
                assert_eq!((a.right, a.bottom), (w - a.left, h));
                if percent == 100 {
                    assert_eq!(a.top, 143);
                }
            }
        }
    }
    #[test]
    fn rapid_entries_and_swapped_buttons() {
        let a = region(rect(0, 0, 300, 400));
        unsafe {
            let shape = CreateRectRgn(a.left, a.top, a.right, a.bottom);
            assert!(!shape.is_null());
            for swapped in [false, true] {
                assert_eq!(
                    primary(swapped),
                    if swapped { VK_RBUTTON } else { VK_LBUTTON } as i32
                );
                for x in [0, 150, 299, 150] {
                    assert_eq!(PtInRegion(shape, x, 200) != 0, x == 150);
                }
            }
            DeleteObject(shape);
        }
    }
    #[test]
    fn noactivate_requires_success_and_readback() {
        let expected = WS_EX_NOACTIVATE | WS_EX_TOPMOST;
        assert!(verified(0, expected, expected));
        assert!(!verified(5, expected, expected));
        assert!(!verified(0, WS_EX_TOPMOST, expected));
        assert!(!verified(0, 0, 0));
    }
    #[test]
    fn unknown_cloak_is_ineligible() {
        assert!(!eligible(true, false, None, false));
    }
    #[test]
    fn hidden_resets_game_without_probing() {
        assert!(throttle(true, || true));
        assert!(!throttle(false, || panic!()));
    }
    #[test]
    fn fallback_restores_virtualized_thread_context() {
        unsafe {
            let original = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_UNAWARE);
            assert!(!original.is_null());
            let result = physical_rect(GetDesktopWindow());
            let restored = AreDpiAwarenessContextsEqual(
                GetThreadDpiAwarenessContext(),
                DPI_AWARENESS_CONTEXT_UNAWARE,
            );
            SetThreadDpiAwarenessContext(original);
            assert!(result.is_some_and(valid));
            assert_ne!(restored, 0);
        }
    }
    #[test]
    fn dwm_first_and_safe_fallback() {
        let good = rect(2, 1, 99, 88);
        assert_eq!(choose_bounds(Some(good), || panic!()).unwrap().left, 2);
        for missing in [None, Some(rect(0, 0, 0, 0))] {
            assert_eq!(choose_bounds(missing, || Some(good)).unwrap().right, 99);
            assert!(choose_bounds(missing, || None).is_none());
        }
    }
    #[test]
    fn negative_monitor_and_offsets() {
        let m = rect(-1920, -100, 0, 980);
        let a = rect(500, 0, 800, 400);
        let t = rect(-1920, 930, 0, 980);
        assert_eq!(seat(a, t, m, -15), Some((-300, 515)));
        assert_eq!(seat(a, t, m, 15), Some((-300, 545)));
        assert_eq!(seat(a, rect(-600, 500, -500, 700), m, 0), Some((-700, 100)));
        assert!(seat(a, m, m, 0).is_none());
        assert!(seat(a, a, m, 0).is_none());
    }
    #[test]
    fn excludes_hidden_minimized_cloaked_and_self() {
        assert!(eligible(true, false, Some(0), false));
        assert!(!eligible(false, false, Some(0), false));
        assert!(!eligible(true, true, Some(0), false));
        assert!(!eligible(true, false, Some(2), false));
        assert!(!eligible(true, false, Some(0), true));
    }
    #[test]
    fn fullscreen_or_named() {
        let m = rect(-1200, 0, 0, 900);
        assert!(covers(rect(-1199, 0, 0, 899), m));
        assert!(!covers(rect(-1200, 0, 0, 850), m));
        assert!(listed("FFXIV_DX11.EXE", &[]));
        assert!(listed("abc.exe", &[" AbC.exe ".into()]));
        assert!(!listed("xabc.exe", &["abc.exe".into()]));
        assert!(!listed("", &["".into()]));
        assert!((Duration::from_millis(200)..=Duration::from_millis(250)).contains(&PERIOD));
    }
    #[test]
    fn toggles_preserve_topmost_and_never_activate() {
        let base = WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_LAYERED;
        let pass = overlay_style(base, true);
        assert_eq!(pass, base | WS_EX_NOACTIVATE | WS_EX_TRANSPARENT);
        assert_eq!(overlay_style(pass, false), base | WS_EX_NOACTIVATE);
        assert_eq!(overlay_style(pass, true), pass);
    }
    #[test]
    fn margins_and_model_core() {
        let pass = |r, p: POINT| {
            let a = region(r);
            p.x < a.left || p.x >= a.right || p.y < a.top || p.y >= a.bottom
        };
        let a = rect(-300, 0, 0, 400);
        assert!(pass(a, POINT { x: -290, y: 100 }));
        assert!(pass(a, POINT { x: -150, y: 30 }));
        assert!(!pass(a, POINT { x: -150, y: 150 }));
    }
    #[test]
    fn legacy_defaults_and_roundtrip() {
        let mut s: ManaSettings = serde_json::from_str("{}").unwrap();
        assert_eq!(s.companion_anchor, "free");
        assert!(!s.companion_auto_pass);
        assert!(s.game_processes.is_empty());
        s.companion_offsets.insert("one".into(), -10);
        s.companion_offsets.insert("two".into(), 12);
        let json = serde_json::to_value(&s).unwrap();
        assert_eq!(json["companionOffsets"]["two"], 12);
        assert_eq!(
            serde_json::from_value::<ManaSettings>(json)
                .unwrap()
                .companion_offsets,
            s.companion_offsets
        );
    }
}
