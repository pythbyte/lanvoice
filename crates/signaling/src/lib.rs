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
    routing::{get, post},
    Router,
};

pub mod auth;
pub mod update;

use auth::AuthDb;
use futures_util::{SinkExt, StreamExt};
use rand::Rng;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::mpsc;

pub const MAX_MSG_BYTES: usize = 16 * 1024;
const ALPHABET: &[u8] = b"ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LEN: usize = 8;

/// Socket sender wrapped in Arc so presence entries can tell *which*
/// socket registered them (`Arc::ptr_eq`): a closing stale socket must
/// not unregister a newer socket of the same account.
type Tx = Arc<mpsc::UnboundedSender<String>>;

#[derive(Clone, Debug)]
pub struct Config {
    pub max_rooms: usize,
    pub max_guests: usize,
    pub room_ttl: Duration,
    pub rate_per_min: u32,
    /// Per-IP budget for the expensive `/auth/*` endpoints (register /
    /// login only — password hashing is the costly part there).
    pub auth_rate_per_min: u32,
    /// Accounts groundwork (ACCOUNTS.md): SQLite path for users/sessions.
    /// `None` disables `/auth/*` (503) — signaling keeps working as before.
    pub auth_db_path: Option<String>,
    /// App release guidance: empty `latest_version` disables update
    /// notices entirely. Set from env at deploy time per release.
    pub latest_version: String,
    pub min_supported_version: String,
    pub download_url: String,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            max_rooms: 2000,
            max_guests: 16,
            room_ttl: Duration::from_secs(120),
            rate_per_min: 30,
            auth_rate_per_min: 20,
            auth_db_path: None,
            latest_version: String::new(),
            min_supported_version: String::new(),
            download_url: String::new(),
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
        if let Some(v) = env_parse::<u32>("AUTH_RATE_PER_MIN") {
            c.auth_rate_per_min = v;
        }
        if let Some(v) = env_parse::<String>("AUTH_DB_PATH") {
            if !v.trim().is_empty() {
                c.auth_db_path = Some(v.trim().to_string());
            }
        }
        c.latest_version = env_parse::<String>("LATEST_VERSION").unwrap_or_default();
        c.min_supported_version = env_parse::<String>("MIN_SUPPORTED_VERSION").unwrap_or_default();
        c.download_url = env_parse::<String>("DOWNLOAD_URL").unwrap_or_default();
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
    auth_limiter: Mutex<HashMap<String, (u32, Instant)>>,
    /// Online accounts by global user_id (presence for avatar fetch and
    /// update pushes). Values are the owner's current signaling socket;
    /// nothing about avatars themselves is ever stored here.
    online: Mutex<HashMap<String, Tx>>,
    /// Epidemic avatar cache directory: (subject user_id, avatar_hash)
    /// -> sockets that announced (`avatar_have`) they hold the bytes.
    /// In-memory only, like presence; the hash is the content address,
    /// so a lying holder can only waste a requester's time (its bytes
    /// fail the requester's SHA-256 check), never substitute an image.
    holders: Mutex<HashMap<(String, String), Vec<(String, Tx)>>>,
    auth: Option<Arc<AuthDb>>,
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

    /// Same fixed-window budget as `allow`, but for auth endpoints:
    /// separate map so login attempts don't eat the WS room budget
    /// (and vice versa).
    pub(crate) fn allow_auth(&self, ip: &str) -> bool {
        let mut m = self.auth_limiter.lock().unwrap();
        let now = Instant::now();
        let e = m.entry(ip.to_string()).or_insert((0, now));
        if now.duration_since(e.1) > Duration::from_secs(60) {
            *e = (0, now);
        }
        e.0 += 1;
        e.0 <= self.cfg.auth_rate_per_min
    }

    pub fn auth_db(&self) -> Option<Arc<AuthDb>> {
        self.auth.clone()
    }

    /// Validate an account token and mark its owner online on this socket.
    /// Returns the verified user_id. Client-claimed identity is never
    /// trusted: the user_id must be the one the token resolves to.
    fn register_presence(
        &self,
        tx: &Tx,
        user_id: Option<&str>,
        token: Option<&str>,
    ) -> Option<String> {
        let (user_id, token) = (user_id?, token?);
        let user = self.auth.as_ref()?.user_by_token(token)?;
        if user.user_id != user_id {
            return None;
        }
        self.online
            .lock()
            .unwrap()
            .insert(user_id.to_string(), tx.clone());
        Some(user_id.to_string())
    }

    /// Drop presence only when the closing socket is the one currently
    /// registered: with several sockets per user the newest wins the
    /// map slot, and an older socket closing must not take the user
    /// offline.
    fn unregister_presence(&self, user_id: &str, tx: &Tx) {
        let mut online = self.online.lock().unwrap();
        if online.get(user_id).is_some_and(|cur| Arc::ptr_eq(cur, tx)) {
            online.remove(user_id);
        }
    }

    /// Replace whatever presence this socket held before (e.g. an
    /// `Account` role becoming Host/Guest, possibly as a different
    /// account or as guest) with the freshly verified one. Pass the
    /// account the new role carries (`None` for guest/invalid token).
    fn swap_presence(&self, tx: &Tx, previous: Option<String>, current: Option<&str>) {
        if previous.as_deref() == current {
            return;
        }
        if let Some(prev) = previous {
            self.unregister_presence(&prev, tx);
        }
        // Holder announcements were made under the previous identity:
        // they no longer describe this socket.
        self.unregister_holders_of(tx);
    }

    fn online_tx(&self, user_id: &str) -> Option<Tx> {
        self.online.lock().unwrap().get(user_id).cloned()
    }

    /// Announce that this socket holds the avatar bytes for
    /// `target_user_id`/`avatar_hash` (its own current avatar, or a
    /// previously fetched one from the local cache). Deduped per
    /// socket and capped per avatar so the directory stays small.
    fn register_holder(&self, holder_user_id: &str, tx: &Tx, target_user_id: &str, hash: &str) {
        let mut holders = self.holders.lock().unwrap();
        let entry = holders
            .entry((target_user_id.to_string(), hash.to_string()))
            .or_default();
        if entry.iter().any(|(_, t)| Arc::ptr_eq(t, tx)) {
            return;
        }
        if entry.len() >= 32 {
            return;
        }
        entry.push((holder_user_id.to_string(), tx.clone()));
    }

    fn unregister_holder(&self, tx: &Tx, target_user_id: &str, hash: &str) {
        let mut holders = self.holders.lock().unwrap();
        let key = (target_user_id.to_string(), hash.to_string());
        if let Some(entry) = holders.get_mut(&key) {
            entry.retain(|(_, t)| !Arc::ptr_eq(t, tx));
            if entry.is_empty() {
                holders.remove(&key);
            }
        }
    }

    /// Drop every announcement made by this socket (disconnect or
    /// identity swap).
    fn unregister_holders_of(&self, tx: &Tx) {
        let mut holders = self.holders.lock().unwrap();
        holders.retain(|_, entry| {
            entry.retain(|(_, t)| !Arc::ptr_eq(t, tx));
            !entry.is_empty()
        });
    }

    /// Best socket to ask for `target_user_id`'s avatar bytes: the
    /// owner itself if it announced holding them, else any other
    /// holder, else the owner's presence socket (pre-epidemic clients
    /// never announce but still answer requests), else nobody.
    fn avatar_target_tx(&self, target_user_id: &str, hash: &str) -> Option<Tx> {
        {
            let holders = self.holders.lock().unwrap();
            if let Some(entry) = holders.get(&(target_user_id.to_string(), hash.to_string())) {
                if let Some((_, tx)) = entry.iter().find(|(holder, _)| holder == target_user_id) {
                    return Some(tx.clone());
                }
                if let Some((_, tx)) = entry.first() {
                    return Some(tx.clone());
                }
            }
        }
        self.online_tx(target_user_id)
    }
}

pub fn new_state(cfg: Config) -> Arc<AppState> {
    let auth = cfg.auth_db_path.as_deref().and_then(|path| {
        match AuthDb::open(path) {
            Ok(db) => Some(Arc::new(db)),
            Err(e) => {
                eprintln!("auth db disabled ({path}): {e}");
                None
            }
        }
    });
    Arc::new(AppState {
        rooms: Mutex::new(HashMap::new()),
        limiter: Mutex::new(HashMap::new()),
        auth_limiter: Mutex::new(HashMap::new()),
        online: Mutex::new(HashMap::new()),
        holders: Mutex::new(HashMap::new()),
        auth,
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
            state
                .auth_limiter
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
        .route("/version", get(version_info))
        .route("/rooms", get(public_rooms))
        .route("/signal", get(ws_handler))
        .route("/join/:code", get(join_page))
        .route("/auth/register", post(auth::register))
        .route("/auth/login", post(auth::login))
        .route("/auth/logout", post(auth::logout))
        .route("/auth/me", get(auth::me).patch(auth::update_me))
        .route("/auth/users/:user_id", get(auth::get_user))
        // The desktop WebView fetches /auth/* and /rooms cross-origin
        // (tauri:// -> https://) with Authorization/Content-Type headers,
        // which triggers CORS preflight. Permissive matches the existing
        // public `Access-Control-Allow-Origin: *` on /rooms; auth is
        // bearer-token based (no cookies), so a wildcard origin is safe.
        .layer(tower_http::cors::CorsLayer::permissive())
        .with_state(state)
}

async fn health(State(st): State<Arc<AppState>>) -> impl IntoResponse {
    let rooms = st.rooms.lock().unwrap().len();
    Json(json!({"status":"ok","rooms":rooms}))
}

/// Release guidance for clients (auto-update groundwork). Public and
/// cheap: clients may poll this on startup; the push variant arrives on
/// the signaling socket after host/join/presence (see update.rs).
async fn version_info(State(st): State<Arc<AppState>>) -> impl IntoResponse {
    Json(json!({
        "latest_version": st.cfg.latest_version,
        "min_supported_version": st.cfg.min_supported_version,
        "download_url": st.cfg.download_url,
    }))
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
pub(crate) fn client_ip(headers: &HeaderMap, addr: SocketAddr) -> String {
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
    /// Authenticated account presence without a room (avatar fetch source
    /// and update-push target while the user is not hosting/joining).
    Account { user_id: String },
    Host {
        room: String,
        peer_id: String,
        account_user_id: Option<String>,
    },
    Guest {
        room: String,
        peer_id: String,
        account_user_id: Option<String>,
    },
}

/// Verified global user_id attached to this socket, if any.
fn account_of(role: &Role) -> Option<String> {
    match role {
        Role::Account { user_id } => Some(user_id.clone()),
        Role::Host { account_user_id, .. } | Role::Guest { account_user_id, .. } => {
            account_user_id.clone()
        }
        Role::None => None,
    }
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
        /// App version for update notices (groundwork, ACCOUNTS.md).
        /// Absent on older clients: no notice is sent to them.
        #[serde(default)]
        client_version: Option<String>,
        /// Optional account identity: verified against the token, never
        /// trusted as claimed. Presence registration only.
        #[serde(default)]
        account_user_id: Option<String>,
        #[serde(default)]
        account_token: Option<String>,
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
    Join {
        room: String,
        peer_id: String,
        #[serde(default)]
        client_version: Option<String>,
        #[serde(default)]
        account_user_id: Option<String>,
        #[serde(default)]
        account_token: Option<String>,
    },
    Offer { to: String, data: Value },
    Answer { to: String, data: Value },
    Candidate { to: String, data: Value },
    /// Standalone account presence (no room): registers `user_id` as
    /// online on this socket so others can fetch the avatar from this
    /// client and the server can push update notices. Token-verified.
    Presence {
        user_id: String,
        token: String,
        #[serde(default)]
        client_version: Option<String>,
    },
    /// Ask the signaling server to relay an avatar request to its owner.
    /// The server stores no avatar bytes: it only forwards chunk text
    /// between the two online clients (see ACCOUNTS.md).
    #[serde(rename = "avatar_fetch")]
    AvatarFetch {
        target_user_id: String,
        avatar_hash: String,
    },
    #[serde(rename = "avatar_chunk")]
    AvatarChunk {
        to_user_id: String,
        avatar_hash: String,
        seq: u32,
        chunks: u32,
        data: String,
    },
    #[serde(rename = "avatar_missing")]
    AvatarMissing {
        to_user_id: String,
        avatar_hash: String,
    },
    /// "This socket holds the bytes for (user_id, avatar_hash)" —
    /// epidemic cache directory entry (see AppState::holders).
    #[serde(rename = "avatar_have")]
    AvatarHave {
        user_id: String,
        avatar_hash: String,
    },
    /// Withdraw one such announcement (avatar changed/removed).
    #[serde(rename = "avatar_have_not")]
    AvatarHaveNot {
        user_id: String,
        avatar_hash: String,
    },
    /// Ask to establish a direct WebRTC transfer instead of the
    /// chunk relay: the server introduces this socket to the best
    /// holder/owner socket for the avatar and stamps `from_user_id`.
    #[serde(rename = "avatar_direct")]
    AvatarDirect {
        to_user_id: String,
        session_id: String,
        avatar_hash: String,
    },
    /// One WebRTC signaling payload (SDP offer/answer or ICE
    /// candidate, tagged by `kind`) within a direct-avatar session.
    /// Forwarded to the peer's presence socket; the server stamps
    /// `from_user_id` and stores nothing.
    #[serde(rename = "avatar_signal")]
    AvatarSignal {
        to_user_id: String,
        session_id: String,
        data: Value,
    },
    Leave,
}

fn err(tx: &Tx, message: &str) {
    let _ = tx.send(json!({"type":"error","message":message}).to_string());
}

/// Push `update_available` to this socket when the reported client
/// version is older than the configured latest. No-op when the feature
/// is unconfigured or the client reported no version.
fn maybe_update_notice(st: &AppState, tx: &Tx, client_version: Option<&str>) {
    let Some(client) = client_version else { return };
    if update::is_outdated(client, &st.cfg.latest_version) {
        let _ = tx.send(
            json!({
                "type": "update_available",
                "client_version": client,
                "latest_version": st.cfg.latest_version,
                "min_supported_version": st.cfg.min_supported_version,
                "download_url": st.cfg.download_url,
                "force": update::is_below_minimum(client, &st.cfg.min_supported_version),
            })
            .to_string(),
        );
    }
}

async fn handle_socket(sock: WebSocket, st: Arc<AppState>, ip: String) {
    let (mut sink, mut stream) = sock.split();
    let (tx_raw, mut rx) = mpsc::unbounded_channel::<String>();
    let tx = Arc::new(tx_raw);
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
    cleanup(&st, &role, &tx);
    writer.abort();
}

fn touch(st: &AppState, role: &Role) {
    if let Role::Host { room, .. } = role {
        if let Some(r) = st.rooms.lock().unwrap().get_mut(room) {
            r.last_seen = Instant::now();
        }
    }
}

fn cleanup(st: &AppState, role: &Role, tx: &Tx) {
    // Presence is dropped after the rooms lock is released (lock order:
    // rooms -> online elsewhere, never the reverse).
    let account = account_of(role);
    {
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
            Role::Guest { room, peer_id, .. } => {
                if let Some(r) = rooms.get_mut(room) {
                    if r.guests.remove(peer_id).is_some() {
                        let _ = r
                            .host
                            .send(json!({"type":"peer_left","peer_id":peer_id}).to_string());
                    }
                }
            }
            Role::Account { .. } | Role::None => {}
        }
    }
    if let Some(user_id) = account {
        st.unregister_presence(&user_id, tx);
    }
    st.unregister_holders_of(tx);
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
            client_version,
            account_user_id,
            account_token,
        } => {
            if !matches!(role, Role::None | Role::Account { .. }) {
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
            // Presence is registered only now that room creation cannot
            // fail: registering earlier leaked an `online` entry pointing
            // at this socket for every rejected host/join, and cleanup
            // (which keys off the role) never removed it.
            let previous_account = account_of(role);
            let account = st.register_presence(
                tx,
                account_user_id.as_deref(),
                account_token.as_deref(),
            );
            st.swap_presence(tx, previous_account, account.as_deref());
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
                account_user_id: account,
            };
            let _ = tx.send(json!({"type":"hosted","room":code}).to_string());
            maybe_update_notice(st, tx, client_version.as_deref());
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
        In::Join {
            room,
            peer_id,
            client_version,
            account_user_id,
            account_token,
        } => {
            if !matches!(role, Role::None | Role::Account { .. }) {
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
            // As in Host: presence only after every rejection path, so a
            // failed join leaves no stale `online` entry behind.
            let previous_account = account_of(role);
            let account = st.register_presence(
                tx,
                account_user_id.as_deref(),
                account_token.as_deref(),
            );
            st.swap_presence(tx, previous_account, account.as_deref());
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
                account_user_id: account,
            };
            maybe_update_notice(st, tx, client_version.as_deref());
        }
        In::Offer { to, data } => forward(st, tx, role, "offer", to, data),
        In::Answer { to, data } => forward(st, tx, role, "answer", to, data),
        In::Candidate { to, data } => forward(st, tx, role, "candidate", to, data),
        In::Presence {
            user_id,
            token,
            client_version,
        } => {
            if matches!(role, Role::Host { .. } | Role::Guest { .. }) {
                err(tx, "already registered");
                return;
            }
            let Some(account) =
                st.register_presence(tx, Some(&user_id), Some(&token))
            else {
                err(tx, "invalid token");
                return;
            };
            // Re-presence on the same socket as another account: drop
            // the previous identity's entry (same socket, ptr_eq match).
            let previous_account = account_of(role);
            st.swap_presence(tx, previous_account, Some(&account));
            *role = Role::Account {
                user_id: account.clone(),
            };
            let _ = tx
                .send(json!({"type":"presence_ok","user_id":account}).to_string());
            maybe_update_notice(st, tx, client_version.as_deref());
        }
        In::AvatarFetch {
            target_user_id,
            avatar_hash,
        } => {
            let Some(from) = account_of(role) else {
                err(tx, "presence required");
                return;
            };
            if !auth::is_hex64(&avatar_hash) {
                err(tx, "invalid avatar_hash");
                return;
            }
            if !st.allow(ip) {
                err(tx, "rate limited");
                return;
            }
            // Best socket holding the bytes: announced owner, else any
            // epidemic holder, else the owner's presence socket.
            match st.avatar_target_tx(&target_user_id, &avatar_hash) {
                Some(target_tx) => {
                    let _ = target_tx.send(
                        json!({"type":"avatar_request","from_user_id":from,"target_user_id":target_user_id,"avatar_hash":avatar_hash})
                            .to_string(),
                    );
                }
                // Nobody online holds these bytes: tell the requester
                // to keep its placeholder (initials) and retry later.
                None => {
                    let _ = tx.send(
                        json!({"type":"avatar_missing","from_user_id":target_user_id,"avatar_hash":avatar_hash})
                            .to_string(),
                    );
                }
            }
        }
        In::AvatarChunk {
            to_user_id,
            avatar_hash,
            seq,
            chunks,
            data,
        } => {
            let Some(from) = account_of(role) else {
                err(tx, "presence required");
                return;
            };
            // Chunks ride the 16 KiB signaling frame budget: data is one
            // base64 slice of the <=60K data-URL, never a whole avatar.
            if !auth::is_hex64(&avatar_hash)
                || chunks == 0
                || chunks > 16
                || seq >= chunks
                || data.len() > 14_000
            {
                err(tx, "invalid avatar chunk");
                return;
            }
            match st.online_tx(&to_user_id) {
                Some(target_tx) => {
                    let _ = target_tx.send(
                        json!({"type":"avatar_chunk","from_user_id":from,"avatar_hash":avatar_hash,"seq":seq,"chunks":chunks,"data":data})
                            .to_string(),
                    );
                }
                None => err(tx, "peer not reachable"),
            }
        }
        In::AvatarMissing {
            to_user_id,
            avatar_hash,
        } => {
            let Some(from) = account_of(role) else {
                err(tx, "presence required");
                return;
            };
            if !auth::is_hex64(&avatar_hash) {
                err(tx, "invalid avatar_hash");
                return;
            }
            if let Some(target_tx) = st.online_tx(&to_user_id) {
                let _ = target_tx.send(
                    json!({"type":"avatar_missing","from_user_id":from,"avatar_hash":avatar_hash})
                        .to_string(),
                );
            }
        }
        In::AvatarHave {
            user_id,
            avatar_hash,
        } => {
            let Some(holder) = account_of(role) else {
                err(tx, "presence required");
                return;
            };
            if !auth::is_hex64(&avatar_hash) {
                err(tx, "invalid avatar_hash");
                return;
            }
            st.register_holder(&holder, tx, &user_id, &avatar_hash);
        }
        In::AvatarHaveNot {
            user_id,
            avatar_hash,
        } => {
            if account_of(role).is_none() {
                err(tx, "presence required");
                return;
            }
            if !auth::is_hex64(&avatar_hash) {
                err(tx, "invalid avatar_hash");
                return;
            }
            st.unregister_holder(tx, &user_id, &avatar_hash);
        }
        In::AvatarDirect {
            to_user_id,
            session_id,
            avatar_hash,
        } => {
            let Some(from) = account_of(role) else {
                err(tx, "presence required");
                return;
            };
            if !auth::is_hex64(&avatar_hash) || !valid_peer_id(&session_id) {
                err(tx, "invalid avatar direct");
                return;
            }
            if !st.allow(ip) {
                err(tx, "rate limited");
                return;
            }
            match st.avatar_target_tx(&to_user_id, &avatar_hash) {
                Some(target_tx) => {
                    let _ = target_tx.send(
                        json!({"type":"avatar_direct_request","from_user_id":from,"target_user_id":to_user_id,"session_id":session_id,"avatar_hash":avatar_hash})
                            .to_string(),
                    );
                }
                None => {
                    let _ = tx.send(
                        json!({"type":"avatar_direct_failed","from_user_id":to_user_id,"session_id":session_id})
                            .to_string(),
                    );
                }
            }
        }
        In::AvatarSignal {
            to_user_id,
            session_id,
            data,
        } => {
            let Some(from) = account_of(role) else {
                err(tx, "presence required");
                return;
            };
            if !valid_peer_id(&session_id) {
                err(tx, "invalid avatar session");
                return;
            }
            match st.online_tx(&to_user_id) {
                Some(target_tx) => {
                    let _ = target_tx.send(
                        json!({"type":"avatar_signal","from_user_id":from,"session_id":session_id,"data":data})
                            .to_string(),
                    );
                }
                None => {
                    let _ = tx.send(
                        json!({"type":"avatar_direct_failed","from_user_id":to_user_id,"session_id":session_id})
                            .to_string(),
                    );
                }
            }
        }
        In::Leave => {
            cleanup(st, role, tx);
            *role = Role::None;
        }
    }
}

fn forward(st: &AppState, tx: &Tx, role: &Role, kind: &str, to: String, data: Value) {
    let rooms = st.rooms.lock().unwrap();
    let (target, from) = match role {
        Role::Host { room, peer_id, .. } => {
            let r = match rooms.get(room) {
                Some(r) => r,
                None => {
                    err(tx, "room closed");
                    return;
                }
            };
            (r.guests.get(&to), peer_id.clone())
        }
        Role::Guest { room, peer_id, .. } => {
            let r = match rooms.get(room) {
                Some(r) => r,
                None => {
                    err(tx, "room closed");
                    return;
                }
            };
            (if r.host_id == to { Some(&r.host) } else { None }, peer_id.clone())
        }
        Role::Account { .. } | Role::None => {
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
