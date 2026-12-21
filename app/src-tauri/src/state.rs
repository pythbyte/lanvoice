use std::{
    collections::HashMap,
    net::IpAddr,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Instant,
};
use tokio::sync::{mpsc, oneshot, OnceCell};

/// A file offered for download. Bearer tokens expire and are revoked when
/// the session ends, so a leaked URL only works for a bounded time.
pub struct SharedFile {
    pub path: PathBuf,
    pub expires_at: Instant,
}

pub type Files = Arc<Mutex<HashMap<String, SharedFile>>>;

/// Pause/cancel flags for one in-flight download, checked between chunks
/// by the download loop. Pause keeps the `.part` file for a later resume;
/// cancel discards it.
#[derive(Default)]
pub struct DownloadCtl {
    pub pause: AtomicBool,
    pub cancel: AtomicBool,
}

impl DownloadCtl {
    pub fn pause_requested(&self) -> bool {
        self.pause.load(Ordering::Relaxed)
    }
    pub fn cancel_requested(&self) -> bool {
        self.cancel.load(Ordering::Relaxed)
    }
}

pub type Downloads = Arc<Mutex<HashMap<String, Arc<DownloadCtl>>>>;

pub struct NetHandle {
    /// Bounded outbound queue: `send()` fails fast instead of buffering
    /// without limit when a peer stops reading.
    pub tx: mpsc::Sender<String>,
    pub _stop: oneshot::Sender<()>,
}

pub struct HostHandle {
    pub id: u64,
    pub _stop: oneshot::Sender<()>,
}

/// Info about the running HTTPS file server (port + certificate fingerprint).
pub struct FileServerInfo {
    pub port: u16,
    pub fingerprint: String,
}

#[derive(Default)]
pub struct AppState {
    pub host: Mutex<Option<HostHandle>>,
    pub host_seq: AtomicU64,
    pub net: Mutex<Option<NetHandle>>,
    /// Generation of the current session. `connect()` stamps its generation
    /// here; `disconnect()` bumps it so a still-in-flight older `connect()`
    /// cannot install its handle afterwards. Lifecycle events carry their
    /// generation so stale events from a previous session are ignored.
    pub generation: Mutex<u64>,
    pub files: Files,
    pub downloads: Downloads,
    pub file_server: OnceCell<FileServerInfo>,
    pub lan_ip: Mutex<Option<IpAddr>>,
    /// Room code from a `lanvoice://join/…` deep link that arrived before
    /// the frontend was listening (cold launch via protocol handler, or a
    /// pipe delivery racing startup). The frontend pulls it once on init
    /// via `take_pending_invite`; later arrivals come as `invite-link`
    /// events and are also stored here until consumed.
    pub pending_invite: Mutex<Option<String>>,
    /// Last tray/notification texts pushed by the frontend (UI language).
    pub tray_labels: Mutex<Option<crate::tray::TrayLabels>>,
    /// User-chosen folder for incoming files (Settings -> Профиль). None =
    /// the default Downloads/LanVoice. Set from the frontend via
    /// `set_download_dir` (synced from the persisted setting on init);
    /// read by every download path in files.rs through `download_dir`.
    pub download_dir: Mutex<Option<PathBuf>>,
}

impl AppState {
    pub fn is_current_generation(&self, generation: u64) -> bool {
        *self.generation.lock().unwrap() == generation
    }

    pub fn set_generation(&self, generation: u64) {
        *self.generation.lock().unwrap() = generation;
    }

    /// Invalidate whichever generation is current (used on disconnect).
    pub fn invalidate_generation(&self) {
        let mut guard = self.generation.lock().unwrap();
        *guard = guard.wrapping_add(1);
    }

    /// Revoke every shared-file token.
    pub fn clear_files(&self) {
        self.files.lock().unwrap().clear();
    }

    pub fn set_pending_invite(&self, code: String) {
        *self.pending_invite.lock().unwrap() = Some(code);
    }

    pub fn take_pending_invite(&self) -> Option<String> {
        self.pending_invite.lock().unwrap().take()
    }
}
