use serde::Serialize;

#[derive(Clone, Serialize)]
pub struct MouseButton {
    pub button: u8,
    pub pressed: bool,
}

pub type Callback = Box<dyn Fn(MouseButton) + Send + 'static>;

#[cfg(windows)]
mod imp {
    use super::{Callback, MouseButton};
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Once, OnceLock,
    };
    use windows_sys::Win32::{
        Foundation::{LPARAM, LRESULT, WPARAM},
        System::LibraryLoader::GetModuleHandleW,
        UI::WindowsAndMessaging::{
            CallNextHookEx, GetMessageW, SetWindowsHookExW, HC_ACTION, MSG, MSLLHOOKSTRUCT,
            WH_MOUSE_LL, WM_MBUTTONDOWN, WM_MBUTTONUP, WM_XBUTTONDOWN, WM_XBUTTONUP,
        },
    };

    static EVENTS: OnceLock<mpsc::Sender<MouseButton>> = OnceLock::new();
    static ENABLED: AtomicBool = AtomicBool::new(false);
    static HOOK_STARTED: Once = Once::new();

    unsafe extern "system" fn hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code == HC_ACTION as i32 && ENABLED.load(Ordering::Relaxed) {
            let message = wparam as u32;
            let button = match message {
                WM_MBUTTONDOWN | WM_MBUTTONUP => Some(3u8),
                WM_XBUTTONDOWN | WM_XBUTTONUP => {
                    let data = &*(lparam as *const MSLLHOOKSTRUCT);
                    match (data.mouseData >> 16) & 0xffff {
                        1 => Some(4u8),
                        2 => Some(5u8),
                        _ => None,
                    }
                }
                _ => None,
            };
            if let (Some(button), Some(sender)) = (button, EVENTS.get()) {
                let pressed = message == WM_MBUTTONDOWN || message == WM_XBUTTONDOWN;
                let _ = sender.send(MouseButton { button, pressed });
            }
        }
        CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam)
    }

    pub fn start(callback: Callback) {
        let (sender, receiver) = mpsc::channel::<MouseButton>();
        if EVENTS.set(sender).is_err() {
            return;
        }
        std::thread::spawn(move || {
            while let Ok(event) = receiver.recv() {
                callback(event);
            }
        });
    }

    pub fn set_enabled(enabled: bool) {
        ENABLED.store(enabled, Ordering::Relaxed);
        if enabled {
            HOOK_STARTED.call_once(|| {
                std::thread::spawn(|| unsafe {
                    let module = GetModuleHandleW(std::ptr::null());
                    let handle = SetWindowsHookExW(WH_MOUSE_LL, Some(hook), module, 0);
                    if handle.is_null() {
                        return;
                    }
                    let mut msg: MSG = std::mem::zeroed();
                    while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {}
                });
            });
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::Callback;

    pub fn start(_callback: Callback) {}

    pub fn set_enabled(_enabled: bool) {}
}

pub use imp::{set_enabled, start};

#[tauri::command]
pub fn set_mouse_hook(enabled: bool) {
    set_enabled(enabled);
}
