use std::{
    collections::HashMap,
    net::IpAddr,
    path::PathBuf,
    sync::{Arc, Mutex},
};
use tokio::sync::{mpsc, oneshot, OnceCell};

pub type Files = Arc<Mutex<HashMap<String, PathBuf>>>;

pub struct NetHandle {
    pub tx: mpsc::UnboundedSender<String>,
    pub _stop: oneshot::Sender<()>,
}

#[derive(Default)]
pub struct AppState {
    pub host: Mutex<Option<oneshot::Sender<()>>>,
    pub net: Mutex<Option<NetHandle>>,
    pub files: Files,
    pub file_port: OnceCell<u16>,
    pub lan_ip: Mutex<Option<IpAddr>>,
}
