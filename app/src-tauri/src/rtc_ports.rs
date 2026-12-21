//! The browser process starts before localStorage is available. Keep the
//! requested range here as the single source of truth, distinct from the one
//! in use until LanVoice (including its tray process) exits.
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{Manager, State, WebviewWindowBuilder};

#[cfg(all(windows, test))]
mod smoke;
#[cfg(windows)]
mod windows;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub(crate) struct PortRange {
    min: u16,
    max: u16,
}

impl PortRange {
    fn valid(self) -> bool {
        self.min >= 1025 && self.min <= self.max
    }
}

#[derive(Clone, Copy, Serialize)]
pub(crate) struct PortSettings {
    saved: Option<PortRange>,
    active: Option<PortRange>,
    unavailable: bool,
}

pub(crate) struct PortState {
    path: PathBuf,
    settings: Mutex<PortSettings>,
}

fn load(path: &Path) -> Option<PortRange> {
    let bytes = fs::read(path).ok()?;
    serde_json::from_slice::<PortRange>(&bytes)
        .ok()
        .filter(|p| p.valid())
}

impl PortState {
    fn save(&self, range: Option<PortRange>) -> Result<PortSettings, ()> {
        if range.is_some_and(|p| !p.valid()) {
            return Err(());
        }
        let mut settings = self.settings.lock().map_err(|_| ())?;
        if let Some(ports) = range {
            let tmp = self.path.with_extension("tmp");
            fs::write(&tmp, serde_json::to_vec(&ports).map_err(|_| ())?).map_err(|_| ())?;
            fs::rename(&tmp, &self.path).map_err(|_| ())?;
        } else if let Err(error) = fs::remove_file(&self.path) {
            if error.kind() != std::io::ErrorKind::NotFound {
                return Err(());
            }
        }
        settings.saved = range;
        if range.is_none() {
            settings.unavailable = false;
        }
        Ok(*settings)
    }
}

#[tauri::command]
pub(crate) fn rtc_port_settings(state: State<'_, PortState>) -> Result<PortSettings, ()> {
    state.settings.lock().map(|s| *s).map_err(|_| ())
}

#[tauri::command]
pub(crate) fn set_rtc_port_range(
    state: State<'_, PortState>,
    range: Option<PortRange>,
) -> Result<PortSettings, ()> {
    state.save(range)
}

pub(crate) fn create_windows(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let dir = app.path().app_local_data_dir()?;
    fs::create_dir_all(&dir)?;
    let path = dir.join("webrtc-ports.json");
    let saved = load(&path);
    #[cfg(windows)]
    let apartment = saved.and_then(|_| windows::Apartment::enter().ok());
    #[cfg(windows)]
    let environment = saved.filter(|_| apartment.is_some()).and_then(|range| {
        match windows::environment(&dir, range) {
            Ok(result) => Some(result),
            Err(error) => {
                eprintln!("WebView2 UDP port configuration failed: {error}");
                None
            }
        }
    });
    #[cfg(windows)]
    let available = environment.as_ref().is_some_and(|(_, queried)| *queried);
    #[cfg(not(windows))]
    let available = false;
    let settings = PortSettings {
        saved,
        active: saved.filter(|_| available),
        unavailable: saved.is_some() && !available,
    };
    app.manage(PortState {
        path,
        settings: Mutex::new(settings),
    });
    // Keep the main profile (settings, history) in place. WebView2 159
    // clears the UDP restriction when a second controller opens on the
    // same environment and profile. The overlay only renders IPC snapshots.
    for config in &app.config().app.windows {
        let builder = WebviewWindowBuilder::from_config(app.handle(), config)?;
        #[cfg(windows)]
        let builder = match &environment {
            Some((env, true)) => {
                let builder = builder.with_environment(env.clone());
                if config.label == "overlay" {
                    builder.profile_identifier(*b"LanVoice-Overlay")
                } else {
                    builder
                }
            }
            Some((env, false)) => builder.with_environment(env.clone()),
            None => builder,
        };
        builder.build()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn range_round_trip_and_reset() {
        let path = std::env::temp_dir().join(format!("lv-{}.json", uuid::Uuid::new_v4()));
        assert_eq!(load(&path), None);
        let state = PortState {
            path,
            settings: Mutex::new(PortSettings {
                saved: None,
                active: None,
                unavailable: false,
            }),
        };
        let range = Some(PortRange {
            min: 7800,
            max: 7899,
        });
        let first = state.save(range).unwrap();
        assert_eq!(first.saved, range);
        assert_eq!(first.active, None);
        assert_eq!(load(&state.path), range);
        for invalid in [
            PortRange {
                min: 1024,
                max: 1025,
            },
            PortRange {
                min: 2001,
                max: 2000,
            },
        ] {
            assert!(state.save(Some(invalid)).is_err());
            assert_eq!(load(&state.path), range);
        }
        for valid in [
            PortRange {
                min: 1025,
                max: 65535,
            },
            PortRange {
                min: 65535,
                max: 65535,
            },
        ] {
            state.save(Some(valid)).unwrap();
            assert_eq!(load(&state.path), Some(valid));
        }
        for value in [
            r#"{"min":0,"max":6000}"#,
            r#"{"min":2000,"max":65536}"#,
            "broken",
        ] {
            fs::write(&state.path, value).unwrap();
            assert_eq!(load(&state.path), None);
        }
        state.save(None).unwrap();
        state.save(None).unwrap();
        assert!(!state.path.exists());
    }
}
