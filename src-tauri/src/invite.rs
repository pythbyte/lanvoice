//! Invite deep links: `lanvoice://join/<room-code>`.
//!
//! The signaling server's `/join/<code>` page links here instead of only
//! showing the code, so a browser visitor lands straight in the room:
//!
//! ```text
//! browser ──lanvoice://join/CODE──▶ Windows protocol handler
//!   ──▶ LanVoice.exe "lanvoice://join/CODE"
//!     ├─ app not running: cold launch parses argv, stores the code as a
//!     │   pending invite; the frontend pulls it on init and auto-joins.
//!     └─ app already running (incl. hidden in tray): the second process
//!         forwards the code over a named pipe, raises the window, exits;
//!         the first process stores it as pending and emits `invite-link`.
//! ```
//!
//! The handler is registered per-user (HKCU) at every first-instance
//! startup, so it works for plain/dev builds without an installer and
//! always points at the exe that actually ran last. The code itself is
//! validated by the frontend (`normalizeRoomCode`); Rust only extracts a
//! sane-looking segment.

/// Bare segment validation shared by URL parsing and pipe payloads:
/// room codes are exactly 8 alphanumerics with an optional dash after the
/// fourth (`K7QX-9M2P`). Anything else (partial words, path/query/shell
/// baggage) is rejected here; the frontend re-validates regardless.
pub fn clean_segment(raw: &str) -> Option<String> {
    let seg = raw.trim();
    let bytes = seg.as_bytes();
    let shape_ok = (seg.len() == 8 && bytes.iter().all(|b| b.is_ascii_alphanumeric()))
        || (seg.len() == 9
            && bytes[4] == b'-'
            && bytes
                .iter()
                .enumerate()
                .all(|(i, b)| i == 4 || b.is_ascii_alphanumeric()));
    if !shape_ok {
        return None;
    }
    Some(seg.to_ascii_uppercase())
}

/// Extract the room code from a `lanvoice://join/<code>` URL (the `join/`
/// prefix is optional, as is the dash). Returns `None` for anything else.
pub fn code_from_url(raw: &str) -> Option<String> {
    let (scheme, rest) = raw.split_once("://")?;
    if !scheme.eq_ignore_ascii_case("lanvoice") {
        return None;
    }
    let rest = rest.strip_prefix("join/").unwrap_or(rest);
    let seg = rest
        .split(|c: char| c == '/' || c == '?' || c == '#' || c.is_whitespace())
        .next()?;
    clean_segment(seg)
}

pub fn code_from_args<I: Iterator<Item = String>>(mut args: I) -> Option<String> {
    args.find_map(|a| code_from_url(&a))
}

/// Frontend pulls a code that arrived before its `invite-link` listener
/// existed (cold launch). Later deliveries arrive as events instead.
#[tauri::command]
pub fn take_pending_invite(
    state: tauri::State<'_, crate::state::AppState>,
) -> Option<String> {
    state.take_pending_invite()
}

#[cfg(windows)]
mod imp {
    use std::time::Duration;

    use tauri::{AppHandle, Emitter, Manager};
    use windows_sys::Win32::{
        Foundation::{
            CloseHandle, GetLastError, ERROR_PIPE_CONNECTED, INVALID_HANDLE_VALUE,
        },
        Storage::FileSystem::{
            CreateFileW, ReadFile, WriteFile, FILE_ATTRIBUTE_NORMAL, OPEN_EXISTING,
        },
        System::{
            Pipes::{
                ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PIPE_READMODE_BYTE,
                PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
            },
            Registry::{
                RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY_CURRENT_USER,
                KEY_CREATE_SUB_KEY, KEY_SET_VALUE, REG_SZ,
            },
        },
    };

    use super::clean_segment;
    use crate::state::AppState;

    const PIPE_NAME: &str = r"\\.\pipe\dev.lanvoice.app.invite";
    /// PIPE_ACCESS_INBOUND (not exported by windows-sys 0.59).
    const PIPE_ACCESS_INBOUND: u32 = 0x0000_0001;
    /// GENERIC_WRITE (not exported by windows-sys 0.59).
    const GENERIC_WRITE: u32 = 0x4000_0000;

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    // --- protocol handler registration (HKCU) -----------------------------

    /// Point the `lanvoice://` scheme at this executable. Idempotent and
    /// self-healing: rewritten on every startup, so whichever build ran
    /// last (install, portable copy, `tauri dev`) owns the association.
    pub fn register_scheme() {
        let Ok(exe) = std::env::current_exe() else {
            return;
        };
        let cmd = format!("\"{}\" \"%1\"", exe.to_string_lossy());
        let root = r"Software\Classes\lanvoice";
        let _ = set_string_value(root, None, "URL:LanVoice invite link");
        // The empty `URL Protocol` marker value is what makes Windows treat
        // the key as a protocol handler rather than a plain class.
        let _ = set_string_value(root, Some("URL Protocol"), "");
        let _ = set_string_value(
            &format!(r"{root}\shell\open\command"),
            None,
            &cmd,
        );
    }

    fn set_string_value(key_path: &str, value_name: Option<&str>, value: &str) -> bool {
        unsafe {
            let sub = wide(key_path);
            let mut hkey: windows_sys::Win32::System::Registry::HKEY = std::ptr::null_mut();
            let rc = RegCreateKeyExW(
                HKEY_CURRENT_USER,
                sub.as_ptr(),
                0,
                std::ptr::null(),
                0,
                KEY_SET_VALUE | KEY_CREATE_SUB_KEY,
                std::ptr::null(),
                &mut hkey,
                std::ptr::null_mut(),
            );
            if rc != 0 {
                return false;
            }
            let name = value_name.map(wide);
            let mut data: Vec<u16> = value.encode_utf16().collect();
            data.push(0);
            let bytes = std::slice::from_raw_parts(data.as_ptr() as *const u8, data.len() * 2);
            let rc = RegSetValueExW(
                hkey,
                name.as_ref().map(|n| n.as_ptr()).unwrap_or(std::ptr::null()),
                0,
                REG_SZ,
                bytes.as_ptr(),
                bytes.len() as u32,
            );
            RegCloseKey(hkey);
            rc == 0
        }
    }

    // --- named-pipe forwarding to the running instance --------------------

    /// Second process (launched by the protocol handler while the app is
    /// already running): hand the code to the first instance. Best effort
    /// with a short retry loop to cover the server thread recreating the
    /// pipe between messages.
    pub fn send_to_existing(code: &str) {
        for _ in 0..20 {
            if try_send(code) {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn try_send(code: &str) -> bool {
        unsafe {
            let name = wide(PIPE_NAME);
            let handle = CreateFileW(
                name.as_ptr(),
                GENERIC_WRITE,
                0,
                std::ptr::null_mut(),
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                std::ptr::null_mut(),
            );
            if handle == INVALID_HANDLE_VALUE {
                return false;
            }
            let bytes = code.as_bytes();
            let mut written: u32 = 0;
            let ok = WriteFile(
                handle,
                bytes.as_ptr(),
                bytes.len() as u32,
                &mut written,
                std::ptr::null_mut(),
            );
            CloseHandle(handle);
            ok != 0 && written as usize == bytes.len()
        }
    }

    /// First instance: serve the pipe on a background thread for the whole
    /// app lifetime. Each accepted message is stored as a pending invite,
    /// emitted to the frontend, and raises the (possibly tray-hidden)
    /// window.
    pub fn start_pipe_server(app: AppHandle) {
        std::thread::spawn(move || loop {
            let handle = unsafe {
                let name = wide(PIPE_NAME);
                CreateNamedPipeW(
                    name.as_ptr(),
                    PIPE_ACCESS_INBOUND,
                    PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
                    PIPE_UNLIMITED_INSTANCES,
                    4096,
                    4096,
                    0,
                    std::ptr::null(),
                )
            };
            if handle == INVALID_HANDLE_VALUE {
                std::thread::sleep(Duration::from_millis(250));
                continue;
            }
            // Blocking connect: parks here until a second process writes.
            let connected = unsafe { ConnectNamedPipe(handle, std::ptr::null_mut()) };
            if connected == 0 && unsafe { GetLastError() } != ERROR_PIPE_CONNECTED {
                unsafe {
                    CloseHandle(handle);
                }
                std::thread::sleep(Duration::from_millis(250));
                continue;
            }
            let mut data: Vec<u8> = Vec::new();
            let mut buf = [0u8; 1024];
            loop {
                let mut read: u32 = 0;
                let ok = unsafe {
                    ReadFile(
                        handle,
                        buf.as_mut_ptr(),
                        buf.len() as u32,
                        &mut read,
                        std::ptr::null_mut(),
                    )
                };
                if ok == 0 || read == 0 {
                    break;
                }
                data.extend_from_slice(&buf[..read as usize]);
                if data.len() > 4096 {
                    break;
                }
            }
            unsafe {
                DisconnectNamedPipe(handle);
                CloseHandle(handle);
            }
            let text = String::from_utf8_lossy(&data);
            if let Some(code) = clean_segment(text.trim()) {
                deliver(&app, code);
            }
        });
    }

    fn deliver(app: &AppHandle, code: String) {
        app.state::<AppState>().set_pending_invite(code.clone());
        let _ = app.emit("invite-link", code);
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
    }
}

#[cfg(windows)]
pub use imp::{register_scheme, send_to_existing, start_pipe_server};

#[cfg(not(windows))]
pub fn register_scheme() {}

#[cfg(not(windows))]
pub fn send_to_existing(_code: &str) {}

#[cfg(not(windows))]
pub fn start_pipe_server(_app: tauri::AppHandle) {}

#[cfg(test)]
mod tests {
    use super::{code_from_args, code_from_url};

    #[test]
    fn extracts_code_from_invite_url() {
        assert_eq!(
            code_from_url("lanvoice://join/K7QX-9M2P").as_deref(),
            Some("K7QX-9M2P")
        );
        assert_eq!(
            code_from_url("lanvoice://k7qx9m2p").as_deref(),
            Some("K7QX9M2P")
        );
        assert_eq!(
            code_from_url("LANVOICE://join/ABCD-EFGH?x=1").as_deref(),
            Some("ABCD-EFGH")
        );
    }

    #[test]
    fn rejects_non_invite_urls() {
        assert_eq!(code_from_url("https://lanvoice-signaling.fly.dev/join/K7QX-9M2P"), None);
        assert_eq!(code_from_url("lanvoice://"), None);
        assert_eq!(code_from_url("lanvoice://join/"), None);
        assert_eq!(code_from_url("lanvoice://join/K7QX 9M2P"), None);
        assert_eq!(code_from_url("just-a-string"), None);
    }

    #[test]
    fn finds_url_among_launch_args() {
        let args = vec![
            "LanVoice.exe".to_string(),
            "lanvoice://join/K7QX-9M2P".to_string(),
        ];
        assert_eq!(code_from_args(args.into_iter()).as_deref(), Some("K7QX-9M2P"));
    }
}
