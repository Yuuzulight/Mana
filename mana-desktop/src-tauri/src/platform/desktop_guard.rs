//! #1333: Tauri host input watcher for instant desktop-control take-over and Esc stop.

use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter};

pub const DESKTOP_CONTROL_INTERRUPT_EVENT: &str = "mana://desktop-control-interrupt";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopControlInterruptPayload {
    pub reason: String,
}

#[derive(Clone, Default)]
pub struct DesktopInputGuard {
    armed: Arc<AtomicBool>,
    watcher_running: Arc<AtomicBool>,
}

impl DesktopInputGuard {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_armed(&self) -> bool {
        self.armed.load(Ordering::SeqCst)
    }

    pub fn set_armed_state(&self, armed: bool) -> bool {
        self.armed.store(armed, Ordering::SeqCst);
        self.is_armed()
    }

    pub fn set_armed(&self, armed: bool, app: Option<AppHandle>) -> bool {
        self.set_armed_state(armed);
        if armed {
            if let Some(handle) = app {
                self.ensure_watcher(handle);
            }
        }
        self.is_armed()
    }

    #[cfg(target_os = "windows")]
    fn ensure_watcher(&self, app: AppHandle) {
        if self
            .watcher_running
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }
        let armed = Arc::clone(&self.armed);
        let running = Arc::clone(&self.watcher_running);
        std::thread::spawn(move || {
            windows_watch_loop(armed, app);
            running.store(false, Ordering::SeqCst);
        });
    }

    #[cfg(not(target_os = "windows"))]
    fn ensure_watcher(&self, _app: AppHandle) {}
}

pub fn emit_interrupt(app: &AppHandle, reason: &str) {
    let _ = app.emit(
        DESKTOP_CONTROL_INTERRUPT_EVENT,
        DesktopControlInterruptPayload {
            reason: reason.to_string(),
        },
    );
}

#[cfg(target_os = "windows")]
mod win_hook_state {
    use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};

    // 0 = none, 1 = user_input, 2 = escape_key
    pub static INTERRUPT_CODE: AtomicU8 = AtomicU8::new(0);
    pub static HOOK_ACTIVE: AtomicBool = AtomicBool::new(false);

    pub fn reset() {
        INTERRUPT_CODE.store(0, Ordering::SeqCst);
        HOOK_ACTIVE.store(true, Ordering::SeqCst);
    }

    pub fn stop() {
        HOOK_ACTIVE.store(false, Ordering::SeqCst);
    }

    pub fn take_reason() -> Option<&'static str> {
        match INTERRUPT_CODE.swap(0, Ordering::SeqCst) {
            2 => Some("escape_key"),
            1 => Some("user_input"),
            _ => None,
        }
    }
}

#[cfg(target_os = "windows")]
unsafe fn is_mana_foreground() -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetWindowThreadProcessId,
    };
    let hwnd = GetForegroundWindow();
    if hwnd.is_null() {
        return false;
    }
    let mut fg_pid: u32 = 0;
    GetWindowThreadProcessId(hwnd, &mut fg_pid);
    fg_pid != 0 && fg_pid == std::process::id()
}

#[cfg(target_os = "windows")]
unsafe extern "system" fn keyboard_ll_proc(
    code: i32,
    wparam: windows_sys::Win32::Foundation::WPARAM,
    lparam: windows_sys::Win32::Foundation::LPARAM,
) -> windows_sys::Win32::Foundation::LRESULT {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, KBDLLHOOKSTRUCT, WM_KEYDOWN, WM_SYSKEYDOWN,
    };

    const LLKHF_INJECTED_FLAG: u32 = 0x10;
    const VK_ESCAPE_CODE: u32 = 0x1B;

    if code >= 0 && win_hook_state::HOOK_ACTIVE.load(Ordering::Relaxed) {
        let msg = wparam as u32;
        if msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN {
            let kb = &*(lparam as *const KBDLLHOOKSTRUCT);
            if kb.vkCode == VK_ESCAPE_CODE {
                win_hook_state::INTERRUPT_CODE.store(2, Ordering::SeqCst);
            } else if (kb.flags & LLKHF_INJECTED_FLAG) == 0 && !is_mana_foreground() {
                win_hook_state::INTERRUPT_CODE
                    .compare_exchange(0, 1, Ordering::SeqCst, Ordering::SeqCst)
                    .ok();
            }
        }
    }
    CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam)
}

#[cfg(target_os = "windows")]
unsafe extern "system" fn mouse_ll_proc(
    code: i32,
    wparam: windows_sys::Win32::Foundation::WPARAM,
    lparam: windows_sys::Win32::Foundation::LPARAM,
) -> windows_sys::Win32::Foundation::LRESULT {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, MSLLHOOKSTRUCT, WM_LBUTTONDOWN, WM_MBUTTONDOWN, WM_MOUSEWHEEL,
        WM_RBUTTONDOWN,
    };

    const LLMHF_INJECTED_FLAG: u32 = 0x01;

    if code >= 0 && win_hook_state::HOOK_ACTIVE.load(Ordering::Relaxed) {
        let msg = wparam as u32;
        if msg == WM_LBUTTONDOWN
            || msg == WM_RBUTTONDOWN
            || msg == WM_MBUTTONDOWN
            || msg == WM_MOUSEWHEEL
        {
            let ms = &*(lparam as *const MSLLHOOKSTRUCT);
            if (ms.flags & LLMHF_INJECTED_FLAG) == 0 && !is_mana_foreground() {
                win_hook_state::INTERRUPT_CODE
                    .compare_exchange(0, 1, Ordering::SeqCst, Ordering::SeqCst)
                    .ok();
            }
        }
    }
    CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam)
}

#[cfg(target_os = "windows")]
fn windows_watch_loop(armed: Arc<AtomicBool>, app: AppHandle) {
    use std::mem::zeroed;
    use std::time::{Duration, Instant};
    use windows_sys::Win32::Foundation::{GetLastError, POINT};
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        DispatchMessageW, GetCursorPos, PeekMessageW, SetWindowsHookExW, TranslateMessage,
        UnhookWindowsHookEx, MSG, PM_REMOVE, WH_KEYBOARD_LL, WH_MOUSE_LL,
    };

    const VK_ESCAPE: i32 = 0x1B;

    // Brief grace window so toggling the switch itself doesn't self-interrupt.
    let grace_until = Instant::now() + Duration::from_millis(250);
    let mut initial_cursor = POINT { x: 0, y: 0 };
    unsafe {
        GetCursorPos(&mut initial_cursor);
    }

    win_hook_state::reset();
    let k_hook = unsafe { SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_ll_proc), std::ptr::null_mut(), 0) };
    let m_hook = unsafe { SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_ll_proc), std::ptr::null_mut(), 0) };
    if k_hook.is_null() || m_hook.is_null() {
        let _ = unsafe { GetLastError() };
    }

    let mut msg: MSG = unsafe { zeroed() };
    while armed.load(Ordering::SeqCst) {
        unsafe {
            while PeekMessageW(&mut msg, std::ptr::null_mut(), 0, 0, PM_REMOVE) != 0 {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }

        let esc_down = unsafe { (GetAsyncKeyState(VK_ESCAPE) as u16 & 0x8000) != 0 };
        if esc_down {
            armed.store(false, Ordering::SeqCst);
            emit_interrupt(&app, "escape_key");
            break;
        }

        if let Some(reason) = win_hook_state::take_reason() {
            if reason == "escape_key" || Instant::now() >= grace_until {
                armed.store(false, Ordering::SeqCst);
                emit_interrupt(&app, reason);
                break;
            }
        }

        std::thread::sleep(Duration::from_millis(30));
    }

    win_hook_state::stop();
    unsafe {
        if !k_hook.is_null() {
            UnhookWindowsHookEx(k_hook);
        }
        if !m_hook.is_null() {
            UnhookWindowsHookEx(m_hook);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{DesktopInputGuard, DESKTOP_CONTROL_INTERRUPT_EVENT};

    #[test]
    fn guard_starts_disarmed_and_toggles_atomic_state() {
        let guard = DesktopInputGuard::new();
        assert!(!guard.is_armed());
        assert!(guard.set_armed_state(true));
        assert!(guard.is_armed());
        assert!(!guard.set_armed_state(false));
        assert!(!guard.is_armed());
        assert_eq!(
            DESKTOP_CONTROL_INTERRUPT_EVENT,
            "mana://desktop-control-interrupt"
        );
    }
}
