//! Installed Windows font families for the experimental UI-font picker
//! (Settings -> Оформление). Enumerated through GDI
//! (`EnumFontFamiliesExW`), which yields the exact family names the
//! font system (and the WebView) resolve — including per-user fonts.
//! Registry parsing was rejected: value names mix family and style
//! ("Segoe UI Semibold (TrueType)") and stripping style suffixes
//! merges distinct families ("Arial Black" into "Arial").

/// Trim, drop empties, sort and dedupe raw family names from the
/// enumeration callback (one entry per font face, so a family with
/// several styles arrives many times).
fn dedupe_sorted(names: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = names
        .into_iter()
        .map(|n| n.trim().to_string())
        .filter(|n| !n.is_empty())
        .collect();
    out.sort();
    out.dedup();
    out
}

#[cfg(windows)]
#[tauri::command]
pub fn list_fonts() -> Vec<String> {
    imp::list()
}

#[cfg(not(windows))]
#[tauri::command]
pub fn list_fonts() -> Vec<String> {
    Vec::new()
}

#[cfg(windows)]
mod imp {
    use super::dedupe_sorted;
    use windows_sys::Win32::Foundation::LPARAM;
    use windows_sys::Win32::Graphics::Gdi::{
        CreateCompatibleDC, DeleteDC, EnumFontFamiliesExW, FONTENUMPROCW, LOGFONTW,
        DEFAULT_CHARSET,
    };

    /// Font-face callback: collects the family name and returns 1 to
    /// keep enumerating (0 would stop). `lparam` is a `*mut Vec<String>`
    /// owned by `list` for the duration of the call.
    unsafe extern "system" fn enum_callback(
        logfont: *const LOGFONTW,
        _textmetric: *const windows_sys::Win32::Graphics::Gdi::TEXTMETRICW,
        _font_type: u32,
        lparam: LPARAM,
    ) -> i32 {
        if logfont.is_null() || lparam == 0 {
            return 0;
        }
        let lf = &*logfont;
        let end = lf
            .lfFaceName
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(lf.lfFaceName.len());
        if end > 0 {
            let name = String::from_utf16_lossy(&lf.lfFaceName[..end]);
            (*(lparam as *mut Vec<String>)).push(name);
        }
        1
    }

    pub fn list() -> Vec<String> {
        unsafe {
            let hdc = CreateCompatibleDC(std::ptr::null_mut());
            if hdc.is_null() {
                return Vec::new();
            }
            // Empty face name + DEFAULT_CHARSET = enumerate every family.
            let mut filter: LOGFONTW = std::mem::zeroed();
            filter.lfCharSet = DEFAULT_CHARSET;
            let mut names: Vec<String> = Vec::new();
            let callback: FONTENUMPROCW = Some(enum_callback);
            EnumFontFamiliesExW(
                hdc,
                &filter,
                callback,
                &mut names as *mut Vec<String> as LPARAM,
                0,
            );
            DeleteDC(hdc);
            dedupe_sorted(names)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::dedupe_sorted;

    #[test]
    fn dedupes_faces_into_sorted_families() {
        let input = vec![
            "Segoe UI".to_string(),
            "Arial".to_string(),
            "Segoe UI".to_string(),
            "Arial".to_string(),
            "Calibri".to_string(),
        ];
        assert_eq!(
            dedupe_sorted(input),
            vec![
                "Arial".to_string(),
                "Calibri".to_string(),
                "Segoe UI".to_string()
            ]
        );
    }

    #[cfg(windows)]
    #[test]
    fn enumerates_installed_windows_families() {
        let fonts = super::imp::list();
        assert!(!fonts.is_empty(), "GDI enumeration returned no families");
        assert!(fonts.iter().any(|f| f.eq_ignore_ascii_case("Segoe UI")));
    }

    #[test]
    fn trims_and_drops_empties() {
        let input = vec!["  Arial ".to_string(), String::new(), "   ".to_string()];
        assert_eq!(dedupe_sorted(input), vec!["Arial".to_string()]);
        assert!(dedupe_sorted(Vec::new()).is_empty());
    }
}
