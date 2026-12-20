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
    http::{HeaderMap, HeaderValue, StatusCode},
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

/// Concurrent hidden ping probes per room (see `In::Join.probe`).
const MAX_PROBES_PER_ROOM: usize = 8;
const OUTBOUND_QUEUE: usize = 256;
const MSG_BURST: f64 = 60.0;
const MSG_RATE: f64 = 30.0;
const MAX_RATE_DROPS: u32 = 200;

mod update;

type Tx = mpsc::Sender<String>;

/// Where clients are sent to download the latest release when the
/// operator has not configured `DOWNLOAD_URL` explicitly.
pub const DEFAULT_DOWNLOAD_URL: &str =
    "https://github.com/pythbyte/lanvoice/releases/latest";

#[derive(Clone, Debug)]
pub struct Config {
    pub max_rooms: usize,
    pub max_guests: usize,
    pub room_ttl: Duration,
    pub rate_per_min: u32,
    pub max_conns: usize,
    pub max_conns_per_ip: usize,
    pub max_rooms_per_ip: usize,
    pub register_timeout: Duration,
    pub idle_timeout: Duration,
    pub trust_fly_header: bool,
    /// App release guidance for update notices: an empty
    /// `latest_version` disables the feature entirely. Set from env at
    /// deploy time per release (`LATEST_VERSION` = the GitHub release).
    pub latest_version: String,
    pub min_supported_version: String,
    pub download_url: String,
    /// Optional shared secret for the detailed `/stats` view (room list
    /// incl. private codes, per-IP connection counts). Empty = detailed
    /// stats disabled; the basic counters stay public like `/health`.
    pub admin_token: String,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            max_rooms: 2000,
            max_guests: 16,
            room_ttl: Duration::from_secs(120),
            rate_per_min: 30,
            max_conns: 1000,
            max_conns_per_ip: 20,
            max_rooms_per_ip: 5,
            register_timeout: Duration::from_secs(15),
            idle_timeout: Duration::from_secs(75),
            trust_fly_header: false,
            latest_version: String::new(),
            min_supported_version: String::new(),
            download_url: DEFAULT_DOWNLOAD_URL.to_string(),
            admin_token: String::new(),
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
        if let Some(v) = env_parse::<usize>("MAX_CONNS") {
            c.max_conns = v;
        }
        if let Some(v) = env_parse::<usize>("MAX_CONNS_PER_IP") {
            c.max_conns_per_ip = v;
        }
        if let Some(v) = env_parse::<usize>("MAX_ROOMS_PER_IP") {
            c.max_rooms_per_ip = v;
        }
        c.trust_fly_header = std::env::var("TRUST_FLY_CLIENT_IP")
            .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
            .unwrap_or(false);
        c.latest_version = env_parse::<String>("LATEST_VERSION").unwrap_or_default();
        c.min_supported_version =
            env_parse::<String>("MIN_SUPPORTED_VERSION").unwrap_or_default();
        if let Some(v) = env_parse::<String>("DOWNLOAD_URL") {
            if !v.trim().is_empty() {
                c.download_url = v.trim().to_string();
            }
        }
        c.admin_token = env_parse::<String>("ADMIN_TOKEN")
            .map(|v| v.trim().to_string())
            .unwrap_or_default();
        c
    }
}

fn env_parse<T: std::str::FromStr>(key: &str) -> Option<T> {
    std::env::var(key).ok().and_then(|v| v.parse().ok())
}

struct Room {
    host_ip: String,
    host_id: String,
    host: Tx,
    guests: HashMap<String, Tx>,
    /// Hidden ping-probe sockets (connect-screen list): they negotiate
    /// ICE with the host like guests, but are not guests — they do not
    /// count as participants, do not consume guest slots, and hosts
    /// must not show or bridge them.
    probes: HashMap<String, Tx>,
    last_seen: Instant,
    /// Opt-in public listing (`GET /rooms`): private by default, so the
    /// room code stays a secret capability unless the host publishes it.
    public: bool,
    /// Host-supplied display name for the public listing (sanitized,
    /// may be empty — clients fall back to showing the code).
    name: String,
    password_protected: bool,
    /// Host-reported ISO country code for the flag in the public
    /// listing ('' = unknown; see `clean_country_code`).
    country_code: String,
    room_icon: String,
    /// Host app version for the public listing ('' = unknown: older
    /// hosts that never reported one; see `clean_version`).
    version: String,
    /// Participant count reported by the host (its embedded room server
    /// sees LAN-direct peers the signaling server cannot). Falls back to
    /// host + signaling guests when the host never reported one.
    peers_reported: Option<usize>,
}

#[derive(Default)]
struct Conns {
    total: usize,
    per_ip: HashMap<String, usize>,
}

pub struct AppState {
    rooms: Mutex<HashMap<String, Room>>,
    limiter: Mutex<HashMap<String, (u32, Instant)>>,
    /// Separate registration bucket for ping probes, so probing the
    /// listing cannot eat the quota a real host/join needs.
    probe_limiter: Mutex<HashMap<String, (u32, Instant)>>,
    conns: Mutex<Conns>,
    cfg: Config,
    started_at: Instant,
}

struct ConnGuard {
    st: Arc<AppState>,
    ip: String,
}

impl Drop for ConnGuard {
    fn drop(&mut self) {
        let mut conns = self.st.conns.lock().unwrap();
        conns.total = conns.total.saturating_sub(1);
        if let Some(n) = conns.per_ip.get_mut(&self.ip) {
            *n = n.saturating_sub(1);
            if *n == 0 {
                conns.per_ip.remove(&self.ip);
            }
        }
    }
}

struct Bucket {
    tokens: f64,
    last: Instant,
}

impl Bucket {
    fn new() -> Self {
        Bucket {
            tokens: MSG_BURST,
            last: Instant::now(),
        }
    }

    fn take(&mut self) -> bool {
        let now = Instant::now();
        let gained = now.duration_since(self.last).as_secs_f64() * MSG_RATE;
        self.tokens = (self.tokens + gained).min(MSG_BURST);
        self.last = now;
        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            true
        } else {
            false
        }
    }
}

impl AppState {
    fn admit(self: &Arc<Self>, ip: &str) -> Option<ConnGuard> {
        let mut conns = self.conns.lock().unwrap();
        if conns.total >= self.cfg.max_conns {
            return None;
        }
        let per_ip = conns.per_ip.get(ip).copied().unwrap_or(0);
        if per_ip >= self.cfg.max_conns_per_ip {
            return None;
        }
        conns.total += 1;
        *conns.per_ip.entry(ip.to_string()).or_insert(0) += 1;
        Some(ConnGuard {
            st: self.clone(),
            ip: ip.to_string(),
        })
    }

    fn allow(&self, ip: &str) -> bool {
        let mut m = self.limiter.lock().unwrap();
        Self::allow_in(&mut m, ip, self.cfg.rate_per_min)
    }

    fn allow_probe(&self, ip: &str) -> bool {
        let mut m = self.probe_limiter.lock().unwrap();
        Self::allow_in(&mut m, ip, self.cfg.rate_per_min)
    }

    fn allow_in(m: &mut HashMap<String, (u32, Instant)>, ip: &str, limit: u32) -> bool {
        let now = Instant::now();
        let e = m.entry(ip.to_string()).or_insert((0, now));
        if now.duration_since(e.1) > Duration::from_secs(60) {
            *e = (0, now);
        }
        e.0 += 1;
        e.0 <= limit
    }
}

pub fn new_state(cfg: Config) -> Arc<AppState> {
    Arc::new(AppState {
        rooms: Mutex::new(HashMap::new()),
        limiter: Mutex::new(HashMap::new()),
        probe_limiter: Mutex::new(HashMap::new()),
        conns: Mutex::new(Conns::default()),
        cfg,
        started_at: Instant::now(),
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
                            push(g, m.clone());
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
                .probe_limiter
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
        .route("/stats", get(stats))
        .route("/version", get(version_info))
        .route("/rooms", get(public_rooms))
        .route("/signal", get(ws_handler))
        .route("/join/:code", get(join_page))
        .with_state(state)
}

async fn health(State(st): State<Arc<AppState>>) -> impl IntoResponse {
    let rooms = st.rooms.lock().unwrap().len();
    Json(json!({"status":"ok","rooms":rooms}))
}

/// Release guidance for clients (update notices). Public and cheap:
/// clients may poll this on startup; the push variant arrives on the
/// signaling socket after host/join (see update.rs).
async fn version_info(State(st): State<Arc<AppState>>) -> impl IntoResponse {
    Json(json!({
        "latest_version": st.cfg.latest_version,
        "min_supported_version": st.cfg.min_supported_version,
        "download_url": st.cfg.download_url,
    }))
}

#[derive(Deserialize)]
struct StatsQuery {
    #[serde(default)]
    detail: Option<String>,
}

fn token_matches(expected: &str, provided: &str) -> bool {
    // Constant-time-ish equality: avoids leaking the token via timing
    // on a public endpoint (length still leaks, which is fine).
    let (a, b) = (expected.as_bytes(), provided.as_bytes());
    let mut diff = (a.len() ^ b.len()) as u32;
    for i in 0..a.len().max(b.len()) {
        let x = a.get(i).copied().unwrap_or(0);
        let y = b.get(i).copied().unwrap_or(0);
        diff |= (x ^ y) as u32;
    }
    diff == 0
}

/// Operator snapshot for the debug TUI (`tools/signaling-tui`): basic
/// counters (rooms, guests, live WebSocket connections) are always
/// available, like `/health` — no identities. `?detail=1` additionally
/// lists every room (incl. private codes) and per-IP connection counts,
/// and requires `ADMIN_TOKEN` (env) presented as
/// `Authorization: Bearer <token>` or `X-Admin-Token: <token>`.
async fn stats(
    State(st): State<Arc<AppState>>,
    axum::extract::Query(q): axum::extract::Query<StatsQuery>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let want_detail = q
        .detail
        .as_deref()
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    let authorized = !st.cfg.admin_token.is_empty()
        && (headers.get("authorization").and_then(|v| v.to_str().ok()).is_some_and(|v| {
            v.strip_prefix("Bearer ")
                .is_some_and(|t| token_matches(&st.cfg.admin_token, t.trim()))
        }) || headers.get("x-admin-token").and_then(|v| v.to_str().ok()).is_some_and(|t| {
            token_matches(&st.cfg.admin_token, t.trim())
        }));
    if want_detail && !authorized {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "admin token required",
                "hint": "set ADMIN_TOKEN on the server and send Authorization: Bearer <token>",
            })),
        )
            .into_response();
    }
    let now = Instant::now();
    let (rooms_total, public_rooms, guests, probes, rooms_detail) = {
        let rooms = st.rooms.lock().unwrap();
        let mut guests = 0usize;
        let mut probes = 0usize;
        let mut public_rooms = 0usize;
        let mut detail = Vec::new();
        if want_detail {
            detail.reserve(rooms.len());
        }
        for (code, r) in rooms.iter() {
            guests += r.guests.len();
            probes += r.probes.len();
            if r.public {
                public_rooms += 1;
            }
            if want_detail {
                detail.push(json!({
                    "code": code,
                    "public": r.public,
                    "name": r.name,
                    "password_protected": r.password_protected,
                    "country_code": r.country_code,
                    "version": r.version,
                    "peers_reported": r.peers_reported,
                    "guests": r.guests.len(),
                    "probes": r.probes.len(),
                    "host_ip": r.host_ip,
                    "idle_secs": now.duration_since(r.last_seen).as_secs(),
                }));
            }
        }
        detail.sort_by(|a, b| {
            b["guests"]
                .as_u64()
                .cmp(&a["guests"].as_u64())
                .then_with(|| a["code"].as_str().cmp(&b["code"].as_str()))
        });
        (rooms.len(), public_rooms, guests, probes, detail)
    };
    let (connections, per_ip) = {
        let conns = st.conns.lock().unwrap();
        let mut per_ip: Vec<(String, usize)> = conns
            .per_ip
            .iter()
            .map(|(ip, n)| (ip.clone(), *n))
            .collect();
        per_ip.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        (conns.total, per_ip)
    };
    let mut body = json!({
        "status": "ok",
        "uptime_secs": st.started_at.elapsed().as_secs(),
        "rooms": rooms_total,
        "public_rooms": public_rooms,
        "guests": guests,
        "probes": probes,
        "connections": connections,
        "latest_version": st.cfg.latest_version,
        "min_supported_version": st.cfg.min_supported_version,
        "detail": authorized && want_detail,
    });
    if want_detail {
        body["connections_per_ip"] = json!(per_ip
            .iter()
            .map(|(ip, n)| json!({"ip": ip, "connections": n}))
            .collect::<Vec<_>>());
        body["rooms_detail"] = json!(rooms_detail);
    }
    Json(body).into_response()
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
                    "country_code": r.country_code,
                    "version": r.version,
                    "room_icon": r.room_icon,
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
    rooms.truncate(200);
    let mut response = Json(json!({"rooms": rooms})).into_response();
    // The Tauri WebView fetches this cross-origin (tauri:// -> https://).
    response
        .headers_mut()
        .insert("access-control-allow-origin", HeaderValue::from_static("*"));
    response
}

fn valid_room_icon(icon: &str) -> bool {
    icon.is_empty()
        || (icon.len() <= 4096
            && icon.starts_with("data:image/webp;base64,UklGR")
            && icon["data:image/webp;base64,".len()..]
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'+' | b'/' | b'=')))
}

/// Sanitize a host-supplied room name for public display: strip control
/// characters and cap the length (chars, so multibyte names are safe).
/// Validate a host-reported country code for the public listing:
/// exactly two ASCII letters, uppercased. 'XX' ("unknown" in lookup
/// services) and anything else become '' (no flag shown).
fn clean_country_code(code: &str) -> String {
    let code = code.trim().to_ascii_uppercase();
    if code.len() == 2 && code.bytes().all(|b| b.is_ascii_alphabetic()) && code != "XX" {
        code
    } else {
        String::new()
    }
}

/// Sanitize a host-reported app version for the public listing:
/// dotted-version characters only, capped in length. Anything else
/// becomes '' (unknown — clients fall back to showing the code).
fn clean_version(version: &str) -> String {
    let version = version.trim();
    if version.is_empty()
        || version.len() > 32
        || !version
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'+'))
    {
        String::new()
    } else {
        version.to_string()
    }
}

fn clean_name(name: &str) -> String {
    let cleaned: String = name.chars().filter(|c| !c.is_control()).take(48).collect();
    cleaned.trim().to_string()
}

async fn join_page(Path(code): Path<String>) -> impl IntoResponse {
    let body = match normalize_code(&code) {
        Some(c) => format!(
            "<p>Вас приглашают в комнату:</p><div class=\"code\">{c}</div><p><a class=\"btn\" id=\"open\" href=\"lanvoice://join/{c}\">Открыть в LanVoice</a></p><p class=\"hint\" id=\"hint\">Если приложение не открылось, нажмите кнопку выше. Приложение не установлено или ссылка не сработала: откройте LanVoice, перейдите на вкладку «Онлайн», введите этот код и нажмите «Подключиться».</p><script>(function(){{var u='lanvoice://join/{c}';try{{window.location.href=u;}}catch(e){{}}var b=document.getElementById('open');if(b){{b.addEventListener('click',function(){{window.location.href=u;}});}}}})();</script>"
        ),
        None => "<p>Неверный код приглашения.</p>".to_string(),
    };
    let page = format!(
        "<!doctype html><html lang=\"ru\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"referrer\" content=\"no-referrer\"><title>LanVoice</title><style>body{{font-family:system-ui,sans-serif;background:#14161a;color:#e6e8eb;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;text-align:center}}main{{max-width:480px;padding:24px}}.code{{font-size:48px;font-weight:700;letter-spacing:6px;margin:16px 0;color:#7cc4ff}}.btn{{display:inline-block;background:#7cc4ff;color:#0b1220;padding:14px 26px;border-radius:10px;text-decoration:none;font-weight:600;font-size:18px}}.hint{{opacity:.75;font-size:14px;line-height:1.5}}</style></head><body><main><h1>LanVoice</h1>{body}</main></body></html>"
    );
    (
        [
            ("cache-control", "no-store"),
            ("referrer-policy", "no-referrer"),
            ("x-content-type-options", "nosniff"),
            (
                "content-security-policy",
                "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
            ),
        ],
        Html(page),
    )
}

/// Real client IP for the per-IP rate limiter. Proxy headers are honored
/// only when the deployment opts in via `TRUST_FLY_CLIENT_IP=1` (the env
/// name covers both supported proxies): Fly sets `fly-client-ip`, behind
/// Caddy the last `X-Forwarded-For` entry is the address the proxy saw
/// (taking the last guards against a client-supplied spoofed prefix).
/// Without the opt-in a direct client could spoof these headers to dodge
/// the per-IP limits, so only the socket address is trusted.
fn client_ip(headers: &HeaderMap, addr: SocketAddr, trust_proxy: bool) -> String {
    if !trust_proxy {
        return addr.ip().to_string();
    }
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
) -> axum::response::Response {
    let ip = client_ip(&headers, addr, st.cfg.trust_fly_header);
    let Some(guard) = st.admit(&ip) else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    ws.max_message_size(MAX_MSG_BYTES)
        .max_frame_size(MAX_MSG_BYTES)
        .on_upgrade(move |sock| handle_socket(sock, st, ip, guard))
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
        /// Host-reported ISO country code for the listing flag.
        /// Self-reported (the listing metadata already is); validated
        /// by `clean_country_code`.
        #[serde(default)]
        country_code: Option<String>,
        #[serde(default)]
        room_icon: Option<String>,
        #[serde(default)]
        peers: Option<usize>,
        /// App version for update notices. Absent on older clients:
        /// no notice is sent to them.
        #[serde(default)]
        client_version: Option<String>,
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
        country_code: Option<String>,
        #[serde(default)]
        room_icon: Option<String>,
        #[serde(default)]
        peers: Option<usize>,
        /// App version for the listing (see Host). Lets a host whose
        /// version only resolved after registering still publish it.
        #[serde(default)]
        client_version: Option<String>,
    },
    Join {
        room: String,
        peer_id: String,
        /// Hidden ping probe from the connect-screen server list: the
        /// host still negotiates ICE (so the prober measures the real
        /// direct/TURN round-trip), but the host is told via
        /// `peer_joined.probe` not to list or bridge this peer, and
        /// the probe neither counts as a participant nor consumes a
        /// guest slot.
        #[serde(default)]
        probe: bool,
        /// App version for update notices (see Host).
        #[serde(default)]
        client_version: Option<String>,
    },
    Offer { to: String, data: Value },
    Answer { to: String, data: Value },
    Candidate { to: String, data: Value },
    Leave,
}

fn push(tx: &Tx, text: String) {
    let _ = tx.try_send(text);
}

fn err(tx: &Tx, message: &str) {
    push(tx, json!({"type":"error","message":message}).to_string());
}

/// Push `update_available` to this socket when the reported client
/// version is older than the configured latest. No-op when the feature
/// is unconfigured or the client reported no version.
fn maybe_update_notice(st: &AppState, tx: &Tx, client_version: Option<&str>) {
    let Some(client) = client_version else { return };
    if update::is_outdated(client, &st.cfg.latest_version) {
        push(
            tx,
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

async fn handle_socket(sock: WebSocket, st: Arc<AppState>, ip: String, _guard: ConnGuard) {
    let (mut sink, mut stream) = sock.split();
    let (tx, mut rx) = mpsc::channel::<String>(OUTBOUND_QUEUE);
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
    let mut unregistered_since = Instant::now();
    let mut bucket = Bucket::new();
    let mut rate_drops = 0u32;
    loop {
        let limit = match role {
            Role::None => st
                .cfg
                .register_timeout
                .saturating_sub(unregistered_since.elapsed()),
            _ => st.cfg.idle_timeout,
        };
        if limit.is_zero() {
            break;
        }
        let next = match tokio::time::timeout(limit, stream.next()).await {
            Ok(next) => next,
            Err(_) => break,
        };
        let Some(Ok(msg)) = next else { break };
        touch(&st, &role);
        match msg {
            Message::Text(t) => {
                if t.len() > MAX_MSG_BYTES {
                    err(&tx, "message too large");
                    continue;
                }
                if !bucket.take() {
                    rate_drops += 1;
                    if rate_drops > MAX_RATE_DROPS {
                        break;
                    }
                    continue;
                }
                let was_registered = !matches!(role, Role::None);
                handle_msg(&st, &tx, &mut role, &ip, &t);
                if was_registered && matches!(role, Role::None) {
                    unregistered_since = Instant::now();
                }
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
                    push(g, m.clone());
                }
            }
        }
        Role::Guest { room, peer_id } => {
            if let Some(r) = rooms.get_mut(room) {
                // `probe` tells the host whether the departing peer was
                // a hidden ping probe (its pairing closes either way,
                // it was just never listed/bridged).
                let was_probe = if r.guests.remove(peer_id).is_some() {
                    Some(false)
                } else if r.probes.remove(peer_id).is_some() {
                    Some(true)
                } else {
                    None
                };
                if let Some(probe) = was_probe {
                    push(
                        &r.host,
                        json!({"type":"peer_left","peer_id":peer_id,"probe":probe}).to_string(),
                    );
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
            country_code,
            room_icon,
            peers,
            client_version,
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
            if rooms.values().filter(|r| r.host_ip == ip).count() >= st.cfg.max_rooms_per_ip {
                err(tx, "too many rooms");
                return;
            }
            let mut code = generate_code();
            while rooms.contains_key(&code) {
                code = generate_code();
            }
            rooms.insert(
                code.clone(),
                Room {
                    host_ip: ip.to_string(),
                    host_id: peer_id.clone(),
                    host: tx.clone(),
                    guests: HashMap::new(),
                    probes: HashMap::new(),
                    last_seen: Instant::now(),
                    public,
                    name: clean_name(name.as_deref().unwrap_or("")),
                    password_protected,
                    room_icon: room_icon.filter(|i| valid_room_icon(i)).unwrap_or_default(),
                    country_code: clean_country_code(country_code.as_deref().unwrap_or("")),
                    version: clean_version(client_version.as_deref().unwrap_or("")),
                    peers_reported: peers.map(|p| p.clamp(1, 100_000)),
                },
            );
            drop(rooms);
            *role = Role::Host {
                room: code.clone(),
                peer_id,
            };
            push(tx, json!({"type":"hosted","room":code}).to_string());
            maybe_update_notice(st, tx, client_version.as_deref());
        }
        In::Update {
            public,
            name,
            password_protected,
            country_code,
            room_icon,
            peers,
            client_version,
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
                if let Some(icon) = room_icon.filter(|i| valid_room_icon(i)) {
                    r.room_icon = icon;
                }
                if let Some(country_code) = country_code {
                    r.country_code = clean_country_code(&country_code);
                }
                if let Some(peers) = peers {
                    r.peers_reported = Some(peers.clamp(1, 100_000));
                }
                if let Some(client_version) = client_version {
                    // Never let an empty/garbled report erase a known version.
                    let cleaned = clean_version(&client_version);
                    if !cleaned.is_empty() {
                        r.version = cleaned;
                    }
                }
                r.last_seen = Instant::now();
            }
        }
        In::Join {
            room,
            peer_id,
            probe,
            client_version,
        } => {
            if !matches!(role, Role::None) {
                err(tx, "already registered");
                return;
            }
            if !valid_peer_id(&peer_id) {
                err(tx, "invalid peer_id");
                return;
            }
            // Probes draw from their own bucket: measuring the listing
            // must not lock a real join out of the shared quota.
            let allowed = if probe {
                st.allow_probe(ip)
            } else {
                st.allow(ip)
            };
            if !allowed {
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
            if r.host_id == peer_id
                || r.guests.contains_key(&peer_id)
                || r.probes.contains_key(&peer_id)
            {
                err(tx, "peer_id taken");
                return;
            }
            if probe {
                if r.probes.len() >= MAX_PROBES_PER_ROOM {
                    err(tx, "probe limit");
                    return;
                }
                r.probes.insert(peer_id.clone(), tx.clone());
            } else {
                if r.guests.len() >= st.cfg.max_guests {
                    err(tx, "room full");
                    return;
                }
                r.guests.insert(peer_id.clone(), tx.clone());
            }
            push(
                tx,
                json!({"type":"joined","room":code,"peers":[r.host_id],"probe":probe}).to_string(),
            );
            // Older hosts ignore the extra `probe` field and treat a
            // prober as a brief ordinary guest (it closes right after
            // measuring) — acceptable degradation, new hosts hide it.
            push(
                &r.host,
                json!({"type":"peer_joined","peer_id":peer_id,"probe":probe}).to_string(),
            );
            drop(rooms);
            maybe_update_notice(st, tx, client_version.as_deref());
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
            (
                r.guests.get(&to).or_else(|| r.probes.get(&to)),
                peer_id.clone(),
            )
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
            push(t, json!({"type":kind,"from":from,"data":data}).to_string());
        }
        None => err(tx, "peer not reachable"),
    }
}
