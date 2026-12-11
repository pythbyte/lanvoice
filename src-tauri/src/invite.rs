//! Invite deep links: `lanvoice://join/<room-code>`.
//!
//! The signaling server's `/join/<code>` page links here instead of only
//! showing the code, so a browser visitor lands straight in the room:
//!
//! ```text
//! browser ──lanvoice://join/CODE──▶ Windows protocol handler
//!   ──▶ LanVoice.exe "lanvoice://join/CODE"
//!     ├─ app not running: cold launch parses argv, stores the code as a
//!     │   pending invite; the frontend pulls it on init and asks the user
//!     │   to confirm before joining.
//!     └─ app already running (incl. hidden in tray): the single-instance
//!         plugin hands the second launch's argv to the first process,
//!         which stores the code as pending and emits `invite-link`.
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
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY_CURRENT_USER, KEY_CREATE_SUB_KEY,
        KEY_SET_VALUE, REG_SZ,
    };

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub fn register_scheme() {
        let Ok(exe) = std::env::current_exe() else {
            return;
        };
        let cmd = format!("\"{}\" \"%1\"", exe.to_string_lossy());
        let root = r"Software\Classes\lanvoice";
        let _ = set_string_value(root, None, "URL:LanVoice invite link");
        let _ = set_string_value(root, Some("URL Protocol"), "");
        let _ = set_string_value(&format!(r"{root}\shell\open\command"), None, &cmd);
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
}

#[cfg(windows)]
pub use imp::register_scheme;

#[cfg(not(windows))]
pub fn register_scheme() {}

pub fn show_main_window(app: &tauri::AppHandle) {
    use tauri::Manager;
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

pub fn deliver(app: &tauri::AppHandle, code: String) {
    use tauri::{Emitter, Manager};
    app.state::<crate::state::AppState>()
        .set_pending_invite(code.clone());
    let _ = app.emit_to("main", "invite-link", code);
    show_main_window(app);
}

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
