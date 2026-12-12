//! Debug-key gate: developer/debug features (the Settings developer-mode
//! toggle and everything behind it) unlock only when a `debug.key` file
//! sits next to the executable. Presence is enough — the file's content
//! is never read.

use std::path::{Path, PathBuf};

/// Path of the gate file next to a given executable.
fn debug_key_path(exe: &Path) -> Option<PathBuf> {
    exe.parent().map(|dir| dir.join("debug.key"))
}

/// Whether `debug.key` sits next to the running executable.
#[tauri::command]
pub fn debug_key_present() -> bool {
    std::env::current_exe()
        .ok()
        .and_then(|exe| debug_key_path(&exe))
        .map(|path| path.is_file())
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn debug_key_lives_next_to_exe() {
        let exe = Path::new(r"C:\LanVoice\lanvoice.exe");
        assert_eq!(
            debug_key_path(exe),
            Some(PathBuf::from(r"C:\LanVoice\debug.key"))
        );
        // current_exe() is always absolute in practice; a bare relative
        // name has an empty parent and resolves next to the CWD.
        let exe = Path::new("lanvoice");
        assert_eq!(debug_key_path(exe), Some(PathBuf::from("debug.key")));
    }
}
