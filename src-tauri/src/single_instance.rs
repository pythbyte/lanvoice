//! Single-instance guard: a second launch (e.g. double-clicking the
//! desktop shortcut while the app is already running, possibly hidden in
//! the tray) must not spawn a rival process competing for the embedded
//! server port and the same WebView profile. It focuses the existing
//! window instead and exits.
//!
//! Windows implementation: a named mutex in the local session namespace.
//! The first process to create it owns the app; later launches see
//! ERROR_ALREADY_EXISTS and bail out after raising the first window.

#[cfg(windows)]
mod imp {
    use std::sync::OnceLock;
    use windows_sys::Win32::{
        Foundation::{GetLastError, ERROR_ALREADY_EXISTS},
        System::Threading::CreateMutexW,
        UI::WindowsAndMessaging::{
            BringWindowToTop, FindWindowW, IsIconic, SetForegroundWindow, ShowWindow,
            SW_RESTORE, SW_SHOW,
        },
    };

    /// Keeps the mutex handle alive for the process lifetime (dropping it
    /// would release the name and let a second instance in).
    static MUTEX: OnceLock<usize> = OnceLock::new();

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub fn is_first_instance() -> bool {
        let name = wide("Local\\dev.lanvoice.app.single-instance");
        let handle = unsafe { CreateMutexW(std::ptr::null(), 1, name.as_ptr()) };
        if handle.is_null() {
            // Could not determine: better to start than to block the app.
            return true;
        }
        let _ = MUTEX.set(handle as usize);
        let last_error = unsafe { GetLastError() };
        last_error != ERROR_ALREADY_EXISTS
    }

    pub fn focus_existing() {
        let title = wide("LanVoice");
        let class = wide("Tauri Window");
        let hwnd = unsafe { FindWindowW(class.as_ptr(), title.as_ptr()) };
        let hwnd = if hwnd.is_null() {
            unsafe { FindWindowW(std::ptr::null(), title.as_ptr()) }
        } else {
            hwnd
        };
        if hwnd.is_null() {
            return;
        }
        unsafe {
            // The window may be hidden in the tray (close = hide) or minimized.
            let cmd = if IsIconic(hwnd) != 0 {
                SW_RESTORE
            } else {
                SW_SHOW
            };
            ShowWindow(hwnd, cmd);
            BringWindowToTop(hwnd);
            SetForegroundWindow(hwnd);
        }
    }
}

#[cfg(windows)]
pub use imp::{focus_existing, is_first_instance};

#[cfg(not(windows))]
pub fn is_first_instance() -> bool {
    true
}

#[cfg(not(windows))]
pub fn focus_existing() {}
