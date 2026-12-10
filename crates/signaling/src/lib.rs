use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        ConnectInfo, Path, State,
    },
    http::{HeaderMap, HeaderValue},
    response::{Html, IntoResponse, Json},
    routing::get,
    Router,
};
use futures_util::{SinkExt, StreamExt};
use rand::Rng;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::mpsc;

pub const MAX_MSG_BYTES: usize = 16 * 1024;
const ALPHABET: &[u8] = b"ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LEN: usize = 8;

type Tx = mpsc::UnboundedSender<String>;

#[derive(Clone, Debug)]
pub struct Config {
    pub max_rooms: usize,
    pub max_guests: usize,
    pub room_ttl: Duration,
    pub rate_per_min: u32,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            max_rooms: 2000,
            max_guests: 16,
            room_ttl: Duration::from_secs(120),
            rate_per_min: 30,
        }
    }
}

impl Config {
    pub fn from_env() -> Self {
        let mut c = Self::default();
        if let Some(v) = env_parse::<usize>("MAX_ROOMS") {
            c.max_rooms = v;
        }
        if let Some(v) = env_parse::<usize>("MAX_GUESTS") {
            c.max_guests = v;
        }
        if let Some(v) = env_parse::<u64>("ROOM_TTL_SECS") {
            c.room_ttl = Duration::from_secs(v);
        }
        if let Some(v) = env_parse::<u32>("RATE_PER_MIN") {
            c.rate_per_min = v;
        }
        c
    }
}

fn env_parse<T: std::str::FromStr>(key: &str) -> Option<T> {
    std::env::var(key).ok().and_then(|v| v.parse().ok())
}

struct Room {
    host_id: String,
    host: Tx,
    guests: HashMap<String, Tx>,
    last_seen: Instant,
    /// Opt-in public listing (`GET /rooms`): private by default, so the
    /// room code stays a secret capability unless the host publishes it.
    public: bool,
    /// Host-supplied display name for the public listing (sanitized,
    /// may be empty — clients fall back to showing the code).
    name: String,
    password_protected: bool,
    /// Participant count reported by the host (its embedded room server
    /// sees LAN-direct peers the signaling server cannot). Falls back to
    /// host + signaling guests when the host never reported one.
    peers_reported: Option<usize>,
}

pub struct AppState {
    rooms: Mutex<HashMap<String, Room>>,
    limiter: Mutex<HashMap<String, (u32, Instant)>>,
    cfg: Config,
}

impl AppState {
    fn allow(&self, ip: &str) -> bool {
        let mut m = self.limiter.lock().unwrap();
        let now = Instant::now();
        let e = m.entry(ip.to_string()).or_insert((0, now));
        if now.duration_since(e.1) > Duration::from_secs(60) {
            *e = (0, now);
        }
        e.0 += 1;
        e.0 <= self.cfg.rate_per_min
    }
}

pub fn new_state(cfg: Config) -> Arc<AppState> {
    Arc::new(AppState {
        rooms: Mutex::new(HashMap::new()),
        limiter: Mutex::new(HashMap::new()),
        cfg,
    })
}

pub fn spawn_cleaner(state: Arc<AppState>) {
    tokio::spawn(async move {
        let mut iv = tokio::time::interval(Duration::from_secs(15));
        loop {
            iv.tick().await;
            let now = Instant::now();
            {
                let mut rooms = state.rooms.lock().unwrap();
                let ttl = state.cfg.room_ttl;
                let dead: Vec<String> = rooms
                    .iter()
                    .filter(|(_, r)| now.duration_since(r.last_seen) > ttl)
                    .map(|(k, _)| k.clone())
                    .collect();
                for code in dead {
                    if let Some(r) = rooms.remove(&code) {
                        let m = json!({"type":"error","message":"room closed"}).to_string();
                        for g in r.guests.values() {
                            let _ = g.send(m.clone());
                        }
                    }
                }
            }
            state
                .limiter
                .lock()
                .unwrap()
                .retain(|_, v| now.duration_since(v.1) <= Duration::from_secs(60));
        }
    });
}

pub fn normalize_code(input: &str) -> Option<String> {
    let s: String = input
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_uppercase())
        .collect();
    if s.len() != CODE_LEN || !s.bytes().all(|b| ALPHABET.contains(&b)) {
        return None;
    }
    Some(format!("{}-{}", &s[..4], &s[4..]))
}

pub fn generate_code() -> String {
    let mut rng = rand::thread_rng();
    let s: String = (0..CODE_LEN)
        .map(|_| ALPHABET[rng.gen_range(0..ALPHABET.len())] as char)
        .collect();
    format!("{}-{}", &s[..4], &s[4..])
}

fn valid_peer_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

pub fn app(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/rooms", get(public_rooms))
        .route("/signal", get(ws_handler))
        .route("/join/:code", get(join_page))
        .with_state(state)
}

async fn health(State(st): State<Arc<AppState>>) -> impl IntoResponse {
    let rooms = st.rooms.lock().unwrap().len();
    Json(json!({"status":"ok","rooms":rooms}))
}

/// Public lobby listing for the desktop client's server list: only rooms
/// the host explicitly published (`public: true` on host/update). Private
/// rooms are never included, so their codes remain unguessable secrets.
/// Never exposes peer identities or the room password itself — only the
/// `password_protected` flag, mirroring LAN discovery metadata.
async fn public_rooms(State(st): State<Arc<AppState>>) -> impl IntoResponse {
    let mut rooms: Vec<Value> = {
        let map = st.rooms.lock().unwrap();
        map.iter()
            .filter(|(_, r)| r.public)
            .map(|(code, r)| {
                json!({
                    "code": code,
                    "name": r.name,
                    "password_protected": r.password_protected,
                    "peers": r.peers_reported.unwrap_or(r.guests.len() + 1),
                })
            })
            .collect()
    };
    rooms.sort_by(|a, b| {
        let ka = (
            a["name"].as_str().unwrap_or("").to_lowercase(),
            a["code"].as_str().unwrap_or(""),
        );
        let kb = (
            b["name"].as_str().unwrap_or("").to_lowercase(),
            b["code"].as_str().unwrap_or(""),
        );
        ka.cmp(&kb)
    });
    let mut response = Json(json!({"rooms": rooms})).into_response();
    // The Tauri WebView fetches this cross-origin (tauri:// -> https://).
    response
        .headers_mut()
        .insert("access-control-allow-origin", HeaderValue::from_static("*"));
    response
}

/// Sanitize a host-supplied room name for public display: strip control
/// characters and cap the length (chars, so multibyte names are safe).
fn clean_name(name: &str) -> String {
    let cleaned: String = name.chars().filter(|c| !c.is_control()).take(48).collect();
    cleaned.trim().to_string()
}

async fn join_page(Path(code): Path<String>) -> impl IntoResponse {
    // The deep link below hands the code to the desktop app (registered
    // `lanvoice://` protocol handler), which joins immediately. The page
    // auto-attempts it once on load — browsers without the handler just
    // don't react — and always keeps the code visible for manual entry.
    let body = match normalize_code(&code) {
        Some(c) => format!(
            "<p>Вас приглашают в комнату:</p><div class=\"code\">{c}</div><p><a class=\"btn\" href=\"lanvoice://join/{c}\">Открыть в LanVoice</a></p><p class=\"hint\">Если приложение не открылось, откройте LanVoice, перейдите на вкладку «Онлайн», введите этот код и нажмите «Подключиться».</p><script>setTimeout(function(){{window.location.href='lanvoice://join/{c}';}},400);</script>"
        ),
        None => "<p>Неверный код приглашения.</p>".to_string(),
    };
    Html(format!(
        "<!doctype html><html lang=\"ru\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>LanVoice</title><style>body{{font-family:system-ui,sans-serif;background:#14161a;color:#e6e8eb;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;text-align:center}}main{{max-width:480px;padding:24px}}.code{{font-size:48px;font-weight:700;letter-spacing:6px;margin:16px 0;color:#7cc4ff}}.btn{{display:inline-block;background:#7cc4ff;color:#0b1220;padding:12px 22px;border-radius:10px;text-decoration:none;font-weight:600}}.hint{{opacity:.75;font-size:14px;line-height:1.5}}</style></head><body><main><h1>LanVoice</h1>{body}</main></body></html>"
    ))
}

/// Real client IP for the per-IP rate limiter. Fly sets `fly-client-ip`;
/// behind Caddy the last `X-Forwarded-For` entry is the address the proxy
/// saw (taking the last guards against a client-supplied spoofed prefix).
/// The app port is only reachable through the proxy in production compose,
/// so the header is trusted there; direct local runs just use the socket.
fn client_ip(headers: &HeaderMap, addr: SocketAddr) -> String {
    let first_non_empty = |name: &str| {
        headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
    };
    if let Some(ip) = first_non_empty("fly-client-ip") {
        return ip;
    }
    if let Some(ip) = headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.rsplit(',').next())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return ip.to_string();
    }
    addr.ip().to_string()
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    State(st): State<Arc<AppState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let ip = client_ip(&headers, addr);
    ws.max_message_size(MAX_MSG_BYTES)
        .max_frame_size(MAX_MSG_BYTES)
        .on_upgrade(move |sock| handle_socket(sock, st, ip))
}

#[derive(Clone)]
enum Role {
    None,
    Host { room: String, peer_id: String },
    Guest { room: String, peer_id: String },
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum In {
    Host {
        peer_id: String,
        /// Publish this room in the public listing (default: private,
        /// matching older clients that never send the field).
        #[serde(default)]
        public: bool,
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        password_protected: bool,
        #[serde(default)]
        peers: Option<usize>,
    },
    /// Host-only patch of the public listing metadata (toggle public,
    /// participant count changes as the host's room fills/empties).
    Update {
        #[serde(default)]
        public: Option<bool>,
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        password_protected: Option<bool>,
        #[serde(default)]
        peers: Option<usize>,
    },
    Join { room: String, peer_id: String },
    Offer { to: String, data: Value },
    Answer { to: String, data: Value },
    Candidate { to: String, data: Value },
    Leave,
}

fn err(tx: &Tx, message: &str) {
    let _ = tx.send(json!({"type":"error","message":message}).to_string());
}

async fn handle_socket(sock: WebSocket, st: Arc<AppState>, ip: String) {
    let (mut sink, mut stream) = sock.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    let writer = tokio::spawn(async move {
        let mut iv = tokio::time::interval(Duration::from_secs(25));
        loop {
            tokio::select! {
                m = rx.recv() => match m {
                    Some(m) => {
                        if sink.send(Message::Text(m)).await.is_err() {
                            break;
                        }
                    }
                    None => break,
                },
                _ = iv.tick() => {
                    if sink.send(Message::Ping(Vec::new())).await.is_err() {
                        break;
                    }
                }
            }
        }
    });
    let mut role = Role::None;
    while let Some(Ok(msg)) = stream.next().await {
        touch(&st, &role);
        match msg {
            Message::Text(t) => {
                if t.len() > MAX_MSG_BYTES {
                    err(&tx, "message too large");
                    continue;
                }
                handle_msg(&st, &tx, &mut role, &ip, &t);
            }
            Message::Close(_) => break,
            _ => {}
        }
    }
    cleanup(&st, &role);
    writer.abort();
}

fn touch(st: &AppState, role: &Role) {
    if let Role::Host { room, .. } = role {
        if let Some(r) = st.rooms.lock().unwrap().get_mut(room) {
            r.last_seen = Instant::now();
        }
    }
}

fn cleanup(st: &AppState, role: &Role) {
    let mut rooms = st.rooms.lock().unwrap();
    match role {
        Role::Host { room, .. } => {
            if let Some(r) = rooms.remove(room) {
                let m = json!({"type":"peer_left","peer_id":r.host_id}).to_string();
                for g in r.guests.values() {
                    let _ = g.send(m.clone());
                }
            }
        }
        Role::Guest { room, peer_id } => {
            if let Some(r) = rooms.get_mut(room) {
                if r.guests.remove(peer_id).is_some() {
                    let _ = r
                        .host
                        .send(json!({"type":"peer_left","peer_id":peer_id}).to_string());
                }
            }
        }
        Role::None => {}
    }
}

fn handle_msg(st: &AppState, tx: &Tx, role: &mut Role, ip: &str, text: &str) {
    let msg: In = match serde_json::from_str(text) {
        Ok(m) => m,
        Err(_) => {
            err(tx, "invalid message");
            return;
        }
    };
    match msg {
        In::Host {
            peer_id,
            public,
            name,
            password_protected,
            peers,
        } => {
            if !matches!(role, Role::None) {
                err(tx, "already registered");
                return;
            }
            if !valid_peer_id(&peer_id) {
                err(tx, "invalid peer_id");
                return;
            }
            if !st.allow(ip) {
                err(tx, "rate limited");
                return;
            }
            let mut rooms = st.rooms.lock().unwrap();
            if rooms.len() >= st.cfg.max_rooms {
                err(tx, "server full");
                return;
            }
            let mut code = generate_code();
            while rooms.contains_key(&code) {
                code = generate_code();
            }
            rooms.insert(
                code.clone(),
                Room {
                    host_id: peer_id.clone(),
                    host: tx.clone(),
                    guests: HashMap::new(),
                    last_seen: Instant::now(),
                    public,
                    name: clean_name(name.as_deref().unwrap_or("")),
                    password_protected,
                    peers_reported: peers.map(|p| p.clamp(1, 100_000)),
                },
            );
            drop(rooms);
            *role = Role::Host {
                room: code.clone(),
                peer_id,
            };
            let _ = tx.send(json!({"type":"hosted","room":code}).to_string());
        }
        In::Update {
            public,
            name,
            password_protected,
            peers,
        } => {
            let room_code = match role {
                Role::Host { room, .. } => room.clone(),
                _ => {
                    err(tx, "not in a room");
                    return;
                }
            };
            let mut rooms = st.rooms.lock().unwrap();
            if let Some(r) = rooms.get_mut(&room_code) {
                if let Some(public) = public {
                    r.public = public;
                }
                if let Some(name) = name {
                    r.name = clean_name(&name);
                }
                if let Some(password_protected) = password_protected {
                    r.password_protected = password_protected;
                }
                if let Some(peers) = peers {
                    r.peers_reported = Some(peers.clamp(1, 100_000));
                }
                r.last_seen = Instant::now();
            }
        }
        In::Join { room, peer_id } => {
            if !matches!(role, Role::None) {
                err(tx, "already registered");
                return;
            }
            if !valid_peer_id(&peer_id) {
                err(tx, "invalid peer_id");
                return;
            }
            if !st.allow(ip) {
                err(tx, "rate limited");
                return;
            }
            let code = match normalize_code(&room) {
                Some(c) => c,
                None => {
                    err(tx, "room not found");
                    return;
                }
            };
            let mut rooms = st.rooms.lock().unwrap();
            let r = match rooms.get_mut(&code) {
                Some(r) => r,
                None => {
                    err(tx, "room not found");
                    return;
                }
            };
            if r.guests.len() >= st.cfg.max_guests {
                err(tx, "room full");
                return;
            }
            if r.host_id == peer_id || r.guests.contains_key(&peer_id) {
                err(tx, "peer_id taken");
                return;
            }
            r.guests.insert(peer_id.clone(), tx.clone());
            let _ = tx.send(
                json!({"type":"joined","room":code,"peers":[r.host_id]}).to_string(),
            );
            let _ = r
                .host
                .send(json!({"type":"peer_joined","peer_id":peer_id}).to_string());
            drop(rooms);
            *role = Role::Guest {
                room: code,
                peer_id,
            };
        }
        In::Offer { to, data } => forward(st, tx, role, "offer", to, data),
        In::Answer { to, data } => forward(st, tx, role, "answer", to, data),
        In::Candidate { to, data } => forward(st, tx, role, "candidate", to, data),
        In::Leave => {
            cleanup(st, role);
            *role = Role::None;
        }
    }
}

fn forward(st: &AppState, tx: &Tx, role: &Role, kind: &str, to: String, data: Value) {
    let rooms = st.rooms.lock().unwrap();
    let (target, from) = match role {
        Role::Host { room, peer_id } => {
            let r = match rooms.get(room) {
                Some(r) => r,
                None => {
                    err(tx, "room closed");
                    return;
                }
            };
            (r.guests.get(&to), peer_id.clone())
        }
        Role::Guest { room, peer_id } => {
            let r = match rooms.get(room) {
                Some(r) => r,
                None => {
                    err(tx, "room closed");
                    return;
                }
            };
            (if r.host_id == to { Some(&r.host) } else { None }, peer_id.clone())
        }
        Role::None => {
            err(tx, "not in a room");
            return;
        }
    };
    match target {
        Some(t) => {
            let _ = t.send(json!({"type":kind,"from":from,"data":data}).to_string());
        }
        None => err(tx, "peer not reachable"),
    }
}
