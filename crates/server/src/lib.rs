use axum::{
    extract::{
        ws::{Message as Ws, WebSocket, WebSocketUpgrade},
        State,
    },
    response::IntoResponse,
    routing::get,
    Router,
};
use futures_util::{stream::SplitStream, SinkExt, StreamExt};
use protocol::{ChannelInfo, Envelope, MediaState, Message, PeerInfo, ReplyInfo, LOBBY, VERSION};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    future::Future,
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::{
    net::{TcpListener, UdpSocket},
    sync::{mpsc, watch},
};

/// Maximum number of peers in one room.
pub const MAX_PEERS: usize = 64;
/// Per-peer outbound queue bound. Messages beyond this are dropped instead of
/// buffering without limit for a slow or stuck peer.
pub const OUTBOUND_QUEUE: usize = 64;
/// Largest accepted WebSocket message/frame (signaling JSON, chat, file offers).
pub const MAX_WS_MESSAGE: usize = 64 * 1024;
/// How often the server pings each peer.
pub const PING_INTERVAL: Duration = Duration::from_secs(15);
/// A peer that produced no frame at all within this window is disconnected.
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(45);
/// Timeout for a single outbound write to a peer.
pub const SEND_TIMEOUT: Duration = Duration::from_secs(10);
/// Largest relayed WebRTC signaling payload (SDP offers are a few KiB).
pub const MAX_SIGNAL_DATA_BYTES: usize = 16 * 1024;
/// Channels a non-admin peer may own at once (admins are exempt).
pub const MAX_OWNED_CHANNELS: usize = 8;
/// Chat/direct messages kept (oldest evicted) so authors can edit them.
pub const MAX_STORED_MESSAGES: usize = 1000;
/// UDP port scanners query to learn where signaling actually lives. The
/// signaling TCP port itself is arbitrary (announced in the reply), so
/// this fixed rendezvous port is the only constant discovery needs.
pub const DISCOVERY_PORT: u16 = 7778;
/// Exact datagram a scanner sends to `DISCOVERY_PORT`.
pub const DISCOVERY_QUERY: &[u8] = b"LANVOICE_DISCOVERY_1";

type Tx = mpsc::Sender<String>;

const MAX_AVATAR: usize = 60_000;
const AVATAR_PREFIXES: [&str; 3] = [
    "data:image/webp;base64,",
    "data:image/jpeg;base64,",
    "data:image/png;base64,",
];

struct Peer {
    info: PeerInfo,
    tx: Tx,
    seq: u64,
}

struct StoredMessage {
    from: String,
    /// Channel the message was sent in (`None` for direct messages).
    channel: Option<String>,
    /// Recipient peer id for direct messages.
    to: Option<String>,
    text: String,
}

struct Hub {
    peers: HashMap<String, Peer>,
    channels: Vec<ChannelInfo>,
    password: Option<String>,
    name: String,
    next_seq: u64,
    messages: HashMap<String, StoredMessage>,
    message_order: VecDeque<String>,
}

#[derive(Clone)]
struct Shared {
    hub: Arc<Mutex<Hub>>,
    stop: watch::Receiver<bool>,
}

impl Hub {
    fn new(password: Option<String>, name: Option<String>) -> Self {
        let channel = |id: &str, name: &str| ChannelInfo {
            id: id.into(),
            name: name.into(),
            owner: String::new(),
        };
        Hub {
            peers: HashMap::new(),
            channels: vec![
                channel(LOBBY, "Лобби"),
                channel("games", "Игры"),
                channel("music", "Музыка"),
            ],
            password: password.filter(|p| !p.is_empty()),
            name: {
                let cleaned = name.map(|n| clean(&n, 48)).unwrap_or_default();
                if cleaned.is_empty() {
                    "LanVoice".to_string()
                } else {
                    cleaned
                }
            },
            next_seq: 0,
            messages: HashMap::new(),
            message_order: VecDeque::new(),
        }
    }

    fn store_message(&mut self, id: String, msg: StoredMessage) {
        self.message_order.push_back(id.clone());
        self.messages.insert(id, msg);
        while self.messages.len() > MAX_STORED_MESSAGES {
            match self.message_order.pop_front() {
                Some(old) => {
                    self.messages.remove(&old);
                }
                None => break,
            }
        }
    }

    fn send_to(&self, id: &str, msg: &Message) {
        if let Some(peer) = self.peers.get(id) {
            // Bounded queue: a slow peer drops messages instead of
            // accumulating them in memory without bound.
            let _ = peer.tx.try_send(Envelope::encode(msg));
        }
    }

    fn broadcast<F: Fn(&Peer) -> bool>(&self, msg: &Message, filter: F) {
        let text = Envelope::encode(msg);
        for peer in self.peers.values() {
            if filter(peer) {
                let _ = peer.tx.try_send(text.clone());
            }
        }
    }
}

/// Constant-time password comparison via SHA-256 digests (also hides length).
fn password_matches(expected: &str, provided: Option<&str>) -> bool {
    let Some(provided) = provided else {
        return false;
    };
    let a = Sha256::digest(expected.as_bytes());
    let b = Sha256::digest(provided.as_bytes());
    let mut diff = 0u8;
    for i in 0..a.len() {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn clean(text: &str, max: usize) -> String {
    text.trim().chars().take(max).collect()
}

fn clean_color(text: &str) -> String {
    let t = text.trim();
    let ok = t.len() == 7 && t.starts_with('#') && t[1..].chars().all(|c| c.is_ascii_hexdigit());
    if ok {
        t.to_ascii_lowercase()
    } else {
        String::new()
    }
}

/// Sanitize a client-supplied quote; a quote without a usable id or text
/// is dropped rather than relayed as an empty husk.
fn clean_reply(reply: Option<ReplyInfo>) -> Option<ReplyInfo> {
    let reply = reply?;
    let id = clean(&reply.id, 64);
    let text = clean(&reply.text, 200);
    if id.is_empty() || text.is_empty() {
        return None;
    }
    Some(ReplyInfo {
        id,
        from: clean(&reply.from, 64),
        name: clean(&reply.name, 32),
        text,
    })
}

fn clean_avatar(avatar: Option<String>) -> Option<String> {
    let avatar = avatar?;
    if avatar.len() > MAX_AVATAR {
        return None;
    }
    let prefix = AVATAR_PREFIXES.iter().find(|p| avatar.starts_with(**p))?;
    let body = &avatar[prefix.len()..];
    let valid = !body.is_empty()
        && body
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'=');
    if valid {
        Some(avatar)
    } else {
        None
    }
}

/// Hex-encoded SHA-256 of `bytes` (used for certificate fingerprints).
pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn base64_decode(input: &str) -> Option<Vec<u8>> {
    fn value(b: u8) -> Option<u32> {
        match b {
            b'A'..=b'Z' => Some((b - b'A') as u32),
            b'a'..=b'z' => Some((b - b'a' + 26) as u32),
            b'0'..=b'9' => Some((b - b'0' + 52) as u32),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let bytes: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    let mut out = Vec::with_capacity(bytes.len() * 3 / 4);
    let mut i = 0;
    while i < bytes.len() {
        let take = bytes.len() - i;
        if take < 4 {
            return None;
        }
        let chunk = &bytes[i..i + 4];
        let pad = chunk.iter().filter(|&&b| b == b'=').count();
        if pad > 2 || (pad > 0 && i + 4 != bytes.len()) {
            return None;
        }
        let mut vals = [0u32; 4];
        for (j, &b) in chunk.iter().enumerate() {
            vals[j] = if b == b'=' { 0 } else { value(b)? };
        }
        let n = (vals[0] << 18) | (vals[1] << 12) | (vals[2] << 6) | vals[3];
        out.push((n >> 16) as u8);
        if pad < 2 {
            out.push((n >> 8) as u8);
        }
        if pad < 1 {
            out.push(n as u8);
        }
        i += 4;
    }
    Some(out)
}

/// SHA-256 fingerprint (lowercase hex) of the first certificate in a PEM block.
pub fn fingerprint_of_pem(pem: &str) -> Option<String> {
    let start = pem.find("-----BEGIN CERTIFICATE-----")?;
    let rest = &pem[start + "-----BEGIN CERTIFICATE-----".len()..];
    let end = rest.find("-----END CERTIFICATE-----")?;
    let der = base64_decode(&rest[..end])?;
    Some(sha256_hex(&der))
}

/// PEM certificate/key pair used to terminate HTTPS for the client file server.
#[derive(Clone)]
pub struct TlsMaterial {
    pub cert_pem: String,
    pub key_pem: String,
}

pub struct GeneratedCertificate {
    pub tls: TlsMaterial,
    pub fingerprint: String,
}

/// Names/IPs a generated certificate is valid for: loopback plus this host's
/// primary LAN address, so peers can reach it by the address they dial.
pub fn default_sans() -> Vec<String> {
    let mut sans = vec![
        "localhost".to_string(),
        "127.0.0.1".to_string(),
        "::1".to_string(),
    ];
    if let Ok(ip) = local_ip_address::local_ip() {
        let s = ip.to_string();
        if !sans.contains(&s) {
            sans.push(s);
        }
    }
    sans
}

/// Generate a fresh self-signed certificate for `sans` (DNS names or IPs).
pub fn generate_self_signed(sans: &[String]) -> Result<GeneratedCertificate, String> {
    let names: Vec<String> = if sans.is_empty() {
        vec!["localhost".to_string()]
    } else {
        sans.to_vec()
    };
    let certified = rcgen::generate_simple_self_signed(names).map_err(|e| e.to_string())?;
    let fingerprint = sha256_hex(certified.cert.der().as_ref());
    Ok(GeneratedCertificate {
        tls: TlsMaterial {
            cert_pem: certified.cert.pem(),
            key_pem: certified.key_pair.serialize_pem(),
        },
        fingerprint,
    })
}

pub async fn bind(addr: SocketAddr) -> std::io::Result<TcpListener> {
    TcpListener::bind(addr).await
}

/// With several rustls crypto backends linked into one binary (ring,
/// aws-lc-rs, ���) rustls cannot pick a process-default provider by itself;
/// axum-server then panics. Install the ring provider explicitly, once.
fn ensure_crypto_provider() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}

async fn rustls_config(
    tls: &TlsMaterial,
) -> std::io::Result<axum_server::tls_rustls::RustlsConfig> {
    ensure_crypto_provider();
    axum_server::tls_rustls::RustlsConfig::from_pem(
        tls.cert_pem.clone().into_bytes(),
        tls.key_pem.clone().into_bytes(),
    )
    .await
}

/// Serve an arbitrary router over TLS forever (used for the file server).
pub async fn serve_router_tls(
    listener: TcpListener,
    app: Router,
    tls: &TlsMaterial,
) -> std::io::Result<()> {
    let config = rustls_config(tls).await?;
    let std_listener = listener.into_std()?;
    axum_server::tls_rustls::from_tcp_rustls(std_listener, config)
        .serve(app.into_make_service())
        .await
}

pub async fn serve(
    listener: TcpListener,
    password: Option<String>,
    server_name: Option<String>,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> std::io::Result<()> {
    let tcp_port = listener.local_addr().map(|a| a.port()).unwrap_or(7777);
    let (stop_tx, stop_rx) = watch::channel(false);
    let shared = Shared {
        hub: Arc::new(Mutex::new(Hub::new(password, server_name))),
        stop: stop_rx,
    };
    // Discovery is best-effort: if the UDP port is taken or blocked, the
    // signaling server must still come up (scanners fall back to /health).
    match UdpSocket::bind(("0.0.0.0", DISCOVERY_PORT)).await {
        Ok(socket) => {
            let discovery_shared = shared.clone();
            let mut discovery_stop = shared.stop.clone();
            tokio::spawn(async move {
                discovery_loop(socket, discovery_shared, tcp_port, &mut discovery_stop).await;
            });
        }
        Err(e) => eprintln!("discovery socket unavailable on {DISCOVERY_PORT}: {e}"),
    }
    let app = Router::new()
        .route("/ws", get(ws_handler))
        .route("/health", get(health_handler))
        .with_state(shared);
    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            shutdown.await;
            let _ = stop_tx.send(true);
        })
        .await
}

/// Answer discovery queries with everything a scanner needs to connect:
/// the actual signaling TCP port plus the same public metadata as
/// `/health`. Runs until the server's stop signal fires.
async fn discovery_loop(
    socket: UdpSocket,
    shared: Shared,
    tcp_port: u16,
    stop: &mut watch::Receiver<bool>,
) {
    let mut buf = [0u8; 512];
    loop {
        tokio::select! {
            incoming = socket.recv_from(&mut buf) => {
                let Ok((n, sender)) = incoming else { continue };
                if &buf[..n] != DISCOVERY_QUERY {
                    continue;
                }
                let (name, password_protected, peers) = {
                    let hub = shared.hub.lock().unwrap();
                    (hub.name.clone(), hub.password.is_some(), hub.peers.len())
                };
                let name_json =
                    serde_json::to_string(&name).unwrap_or_else(|_| "\"LanVoice\"".to_string());
                let body = format!(
                    "{{\"app\":\"lanvoice\",\"version\":{VERSION},\"tcp_port\":{tcp_port},\"name\":{name_json},\"password_protected\":{password_protected},\"peers\":{peers}}}"
                );
                let _ = socket.send_to(body.as_bytes(), sender).await;
            }
            _ = stop.changed() => break,
        }
    }
}

/// Liveness + discovery metadata for LAN scanners: enough to list the
/// room (and flag that a password is required) without authenticating.
/// The password itself and peer identities are never included.
async fn health_handler(State(shared): State<Shared>) -> impl IntoResponse {
    let (password_protected, peers, channels, name) = {
        let hub = shared.hub.lock().unwrap();
        (
            hub.password.is_some(),
            hub.peers.len(),
            hub.channels.len(),
            hub.name.clone(),
        )
    };
    let name_json = serde_json::to_string(&name).unwrap_or_else(|_| "\"LanVoice\"".to_string());
    let body = format!(
        "{{\"status\":\"ok\",\"app\":\"lanvoice\",\"version\":{VERSION},\"name\":{name_json},\"password_protected\":{password_protected},\"peers\":{peers},\"channels\":{channels}}}"
    );
    (
        [(axum::http::header::CONTENT_TYPE, "application/json")],
        body,
    )
}

async fn ws_handler(ws: WebSocketUpgrade, State(shared): State<Shared>) -> impl IntoResponse {
    ws.max_message_size(MAX_WS_MESSAGE)
        .max_frame_size(MAX_WS_MESSAGE)
        .on_upgrade(move |socket| session(socket, shared))
}

async fn read_envelope(stream: &mut SplitStream<WebSocket>) -> Option<Envelope> {
    while let Some(Ok(message)) = stream.next().await {
        if let Ws::Text(text) = message {
            return Envelope::decode(&text).ok();
        }
    }
    None
}

async fn session(socket: WebSocket, shared: Shared) {
    let (mut sink, mut stream) = socket.split();
    let mut stop = shared.stop.clone();

    let hello = tokio::time::timeout(Duration::from_secs(10), read_envelope(&mut stream)).await;
    let (version, name, password, avatar, about, color) = match hello {
        Ok(Some(Envelope {
            v,
            msg:
                Message::Hello {
                    name,
                    password,
                    avatar,
                    about,
                    color,
                },
        })) => (
            v,
            clean(&name, 32),
            password,
            clean_avatar(avatar),
            clean(&about, 120),
            clean_color(&color),
        ),
        _ => return,
    };

    if version != VERSION {
        let denied = Message::Denied {
            reason: "Неверная версия протокола".into(),
        };
        let _ = sink.send(Ws::Text(Envelope::encode(&denied))).await;
        return;
    }

    let allowed = {
        let hub = shared.hub.lock().unwrap();
        match &hub.password {
            Some(expected) => password_matches(expected, password.as_deref()),
            None => true,
        }
    };
    if !allowed {
        let denied = Message::Denied {
            reason: "Неверный пароль".into(),
        };
        let _ = sink.send(Ws::Text(Envelope::encode(&denied))).await;
        return;
    }

    let name = if name.is_empty() {
        "User".to_string()
    } else {
        name
    };
    let id = uuid::Uuid::new_v4().simple().to_string();
    let (tx, mut rx) = mpsc::channel::<String>(OUTBOUND_QUEUE);

    let welcome = {
        let mut hub = shared.hub.lock().unwrap();
        if hub.peers.len() >= MAX_PEERS {
            None
        } else {
            let info = PeerInfo {
                id: id.clone(),
                name,
                channel: LOBBY.into(),
                state: MediaState::default(),
                avatar,
                about,
                color,
                admin: hub.peers.is_empty(),
                server_muted: false,
            };
            let peers: Vec<PeerInfo> = hub.peers.values().map(|p| p.info.clone()).collect();
            hub.broadcast(&Message::PeerJoined { peer: info.clone() }, |_| true);
            let seq = hub.next_seq;
            hub.next_seq += 1;
            hub.peers.insert(
                id.clone(),
                Peer {
                    info,
                    tx: tx.clone(),
                    seq,
                },
            );
            Some(Message::Welcome {
                id: id.clone(),
                channel: LOBBY.into(),
                channels: hub.channels.clone(),
                peers,
                admin: hub.peers.get(&id).map(|p| p.info.admin).unwrap_or(false),
                server_name: hub.name.clone(),
            })
        }
    };

    let Some(welcome) = welcome else {
        let denied = Message::Denied {
            reason: "Комната переполнена".into(),
        };
        let _ = sink.send(Ws::Text(Envelope::encode(&denied))).await;
        return;
    };

    if sink
        .send(Ws::Text(Envelope::encode(&welcome)))
        .await
        .is_err()
    {
        remove(&shared, &id);
        return;
    }

    let writer = tokio::spawn(async move {
        let mut ping =
            tokio::time::interval_at(tokio::time::Instant::now() + PING_INTERVAL, PING_INTERVAL);
        loop {
            tokio::select! {
                incoming = rx.recv() => match incoming {
                    Some(text) => {
                        match tokio::time::timeout(SEND_TIMEOUT, sink.send(Ws::Text(text))).await {
                            Ok(Ok(())) => {}
                            _ => break,
                        }
                    }
                    None => break,
                },
                _ = ping.tick() => {
                    match tokio::time::timeout(SEND_TIMEOUT, sink.send(Ws::Ping(Vec::new()))).await {
                        Ok(Ok(())) => {}
                        _ => break,
                    }
                }
            }
        }
        let _ = tokio::time::timeout(SEND_TIMEOUT, sink.close()).await;
    });

    let mut last_seen = Instant::now();
    loop {
        let elapsed = last_seen.elapsed();
        if elapsed >= IDLE_TIMEOUT {
            break;
        }
        let remaining = IDLE_TIMEOUT - elapsed;
        tokio::select! {
            incoming = tokio::time::timeout(remaining, stream.next()) => match incoming {
                Ok(Some(Ok(Ws::Text(text)))) => {
                    last_seen = Instant::now();
                    if let Ok(envelope) = Envelope::decode(&text) {
                        if envelope.v != VERSION {
                            break;
                        }
                        handle(&shared, &id, envelope.msg);
                    }
                }
                Ok(Some(Ok(Ws::Close(_)))) | Ok(Some(Err(_))) | Ok(None) | Err(_) => break,
                Ok(Some(Ok(_))) => {
                    // Ping/Pong/Binary: peer is alive, nothing else to do.
                    last_seen = Instant::now();
                }
            },
            _ = stop.changed() => break,
        }
    }

    remove(&shared, &id);
    drop(tx);
    let _ = writer.await;
}

fn remove(shared: &Shared, id: &str) {
    let mut hub = shared.hub.lock().unwrap();
    let Some(gone) = hub.peers.remove(id) else {
        return;
    };
    hub.broadcast(&Message::PeerLeft { id: id.into() }, |_| true);
    if !gone.info.admin {
        return;
    }
    let next = hub
        .peers
        .values()
        .min_by_key(|p| p.seq)
        .map(|p| p.info.id.clone());
    if let Some(next) = next {
        let promoted = hub.peers.get_mut(&next).map(|p| {
            p.info.admin = true;
            p.info.clone()
        });
        if let Some(peer) = promoted {
            hub.broadcast(&Message::PeerUpdated { peer }, |_| true);
        }
    }
}

fn handle(shared: &Shared, id: &str, msg: Message) {
    let mut hub = shared.hub.lock().unwrap();
    let Some(me) = hub.peers.get(id).map(|p| p.info.clone()) else {
        return;
    };
    match msg {
        Message::JoinChannel { channel } => {
            if hub.channels.iter().any(|c| c.id == channel) {
                let info = hub.peers.get_mut(id).map(|p| {
                    p.info.channel = channel;
                    p.info.clone()
                });
                if let Some(peer) = info {
                    hub.broadcast(&Message::PeerUpdated { peer }, |_| true);
                }
            }
        }
        Message::CreateChannel { name } => {
            let name = clean(&name, 32);
            let own = hub.channels.iter().filter(|c| c.owner == id).count();
            if !name.is_empty() && hub.channels.len() < 64 && (me.admin || own < MAX_OWNED_CHANNELS)
            {
                hub.channels.push(ChannelInfo {
                    id: uuid::Uuid::new_v4().simple().to_string(),
                    name,
                    owner: id.into(),
                });
                let channels = hub.channels.clone();
                hub.broadcast(&Message::ChannelList { channels }, |_| true);
            }
        }
        Message::DeleteChannel { channel } => {
            if channel == LOBBY {
                return;
            }
            let Some(target) = hub.channels.iter().find(|c| c.id == channel).cloned() else {
                return;
            };
            if !(me.admin || target.owner == id) {
                return;
            }
            hub.channels.retain(|c| c.id != channel);
            let channels = hub.channels.clone();
            hub.broadcast(&Message::ChannelList { channels }, |_| true);
            let moved: Vec<PeerInfo> = hub
                .peers
                .values_mut()
                .filter(|p| p.info.channel == channel)
                .map(|p| {
                    p.info.channel = LOBBY.into();
                    p.info.clone()
                })
                .collect();
            for peer in moved {
                hub.broadcast(&Message::PeerUpdated { peer }, |_| true);
            }
        }
        Message::UpdateProfile {
            name,
            avatar,
            about,
            color,
        } => {
            let name = clean(&name, 32);
            let avatar = clean_avatar(avatar);
            let about = clean(&about, 120);
            let color = clean_color(&color);
            let updated = hub.peers.get_mut(id).map(|p| {
                if !name.is_empty() {
                    p.info.name = name;
                }
                p.info.avatar = avatar;
                p.info.about = about;
                p.info.color = color;
                p.info.clone()
            });
            if let Some(peer) = updated {
                hub.broadcast(&Message::PeerUpdated { peer }, |_| true);
            }
        }
        Message::ServerMute { target, muted } => {
            if !me.admin || target == id {
                return;
            }
            let updated = hub.peers.get_mut(&target).map(|p| {
                p.info.server_muted = muted;
                p.info.clone()
            });
            if let Some(peer) = updated {
                hub.broadcast(&Message::PeerUpdated { peer }, |_| true);
            }
        }
        Message::SendDirect { to, text, reply } => {
            let text = clean(&text, 2000);
            if text.is_empty() || to == id || !hub.peers.contains_key(&to) {
                return;
            }
            let msg_id = uuid::Uuid::new_v4().simple().to_string();
            let direct = Message::Direct {
                id: msg_id.clone(),
                from: id.into(),
                to: to.clone(),
                name: me.name.clone(),
                text: text.clone(),
                ts: now_ms(),
                reply: clean_reply(reply),
            };
            hub.store_message(
                msg_id,
                StoredMessage {
                    from: id.into(),
                    channel: None,
                    to: Some(to.clone()),
                    text,
                },
            );
            hub.send_to(&to, &direct);
            hub.send_to(id, &direct);
        }
        Message::SendEditChat { id: msg_id, text } => {
            let text = clean(&text, 2000);
            if text.is_empty() {
                return;
            }
            // Only the author may edit, and the edit goes to the audience
            // the message was originally sent to, not the author's
            // current channel.
            let (edited, channel) = {
                let Some(stored) = hub.messages.get_mut(&msg_id) else {
                    return;
                };
                if stored.from != id || stored.channel.is_none() {
                    return;
                }
                let channel = stored.channel.clone().unwrap();
                stored.text = text;
                (
                    Message::ChatEdited {
                        id: msg_id,
                        from: id.into(),
                        text: stored.text.clone(),
                        ts: now_ms(),
                    },
                    channel,
                )
            };
            hub.broadcast(&edited, |p| p.info.channel == channel);
        }
        Message::SendEditDirect { id: msg_id, to, text } => {
            let text = clean(&text, 2000);
            if text.is_empty() {
                return;
            }
            let edited = {
                let Some(stored) = hub.messages.get_mut(&msg_id) else {
                    return;
                };
                if stored.from != id || stored.to.as_deref() != Some(to.as_str()) {
                    return;
                }
                stored.text = text;
                Message::DirectEdited {
                    id: msg_id,
                    from: id.into(),
                    to: to.clone(),
                    text: stored.text.clone(),
                    ts: now_ms(),
                }
            };
            hub.send_to(&to, &edited);
            hub.send_to(id, &edited);
        }
        Message::SetState { state } => {
            let info = hub.peers.get_mut(id).map(|p| {
                p.info.state = state;
                p.info.clone()
            });
            if let Some(peer) = info {
                hub.broadcast(&Message::PeerUpdated { peer }, |_| true);
            }
        }
        Message::Signal { to, data, .. } => {
            let data_len = data.to_string().len();
            if data_len > MAX_SIGNAL_DATA_BYTES {
                return;
            }
            let same = hub.peers.get(&to).map(|p| p.info.channel == me.channel);
            if same == Some(true) {
                hub.send_to(
                    &to,
                    &Message::Signal {
                        to: to.clone(),
                        from: id.into(),
                        data,
                    },
                );
            }
        }
        Message::Watch { to, watch, media, .. } => {
            let same = hub.peers.get(&to).map(|p| p.info.channel == me.channel);
            if same == Some(true) {
                hub.send_to(
                    &to,
                    &Message::Watch {
                        to: to.clone(),
                        from: id.into(),
                        watch,
                        media: if media == "cam" { "cam".into() } else { "screen".into() },
                    },
                );
            }
        }
        Message::SendChat { text, reply } => {
            let text = clean(&text, 2000);
            if !text.is_empty() {
                let msg_id = uuid::Uuid::new_v4().simple().to_string();
                let chat = Message::Chat {
                    id: msg_id.clone(),
                    from: id.into(),
                    name: me.name.clone(),
                    text: text.clone(),
                    ts: now_ms(),
                    reply: clean_reply(reply),
                };
                hub.store_message(
                    msg_id,
                    StoredMessage {
                        from: id.into(),
                        channel: Some(me.channel.clone()),
                        to: None,
                        text,
                    },
                );
                hub.broadcast(&chat, |p| p.info.channel == me.channel);
            }
        }
        Message::FileOffer { mut offer, to } => {
            offer.from = id.into();
            match to {
                Some(target) => {
                    if target != id && hub.peers.contains_key(&target) {
                        let message = Message::FileOffer {
                            offer,
                            to: Some(target.clone()),
                        };
                        hub.send_to(&target, &message);
                    }
                }
                None => {
                    hub.broadcast(&Message::FileOffer { offer, to: None }, |p| {
                        p.info.channel == me.channel && p.info.id != me.id
                    });
                }
            }
        }
        Message::FileOfferDeclined { id: offer_id, to, .. } => {
            // Offers can be direct (cross-channel), so unlike Signal/Watch
            // this is not restricted to the sender's channel — but it must
            // look like a token we issue, and never loop back to ourselves.
            let valid_id = offer_id.len() == 32
                && offer_id
                    .chars()
                    .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase());
            if valid_id && to != id && hub.peers.contains_key(&to) {
                hub.send_to(
                    &to,
                    &Message::FileOfferDeclined {
                        id: offer_id,
                        to: to.clone(),
                        from: id.into(),
                    },
                );
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn discovery_answers_with_tcp_port() {
        let (stop_tx, stop_rx) = watch::channel(false);
        let shared = Shared {
            hub: Arc::new(Mutex::new(Hub::new(
                Some("secret".into()),
                Some("Игровая".into()),
            ))),
            stop: stop_rx,
        };
        let server = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let addr = server.local_addr().unwrap();
        let mut stop = shared.stop.clone();
        tokio::spawn(async move {
            discovery_loop(server, shared, 9000, &mut stop).await;
        });
        let client = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        client.send_to(DISCOVERY_QUERY, addr).await.unwrap();
        let mut buf = [0u8; 2048];
        let (n, _) = tokio::time::timeout(Duration::from_secs(2), client.recv_from(&mut buf))
            .await
            .unwrap()
            .unwrap();
        let text = String::from_utf8_lossy(&buf[..n]);
        assert!(text.contains("\"tcp_port\":9000"), "got: {text}");
        assert!(text.contains("\"name\":\"Игровая\""), "got: {text}");
        assert!(text.contains("\"password_protected\":true"), "got: {text}");
        assert!(!text.contains("secret"), "password must not leak: {text}");
        drop(stop_tx);
    }

    #[test]
    fn password_matching() {
        assert!(password_matches("secret", Some("secret")));
        assert!(!password_matches("secret", Some("Secret")));
        assert!(!password_matches("secret", Some("secret2")));
        assert!(!password_matches("secret", None));
        assert!(!password_matches("", Some("x")));
    }

    #[test]
    fn fingerprint_of_known_pem() {
        // base64("abc") = "YWJj"; sha256("abc") is a well-known constant.
        let pem = "-----BEGIN CERTIFICATE-----\nYWJj\n-----END CERTIFICATE-----\n";
        assert_eq!(
            fingerprint_of_pem(pem).as_deref(),
            Some("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        );
        assert_eq!(fingerprint_of_pem("no cert here"), None);
    }

    #[test]
    fn self_signed_roundtrip() {
        let generated = generate_self_signed(&["localhost".into(), "127.0.0.1".into()]).unwrap();
        assert_eq!(generated.fingerprint.len(), 64);
        assert_eq!(
            fingerprint_of_pem(&generated.tls.cert_pem).as_deref(),
            Some(generated.fingerprint.as_str())
        );
        assert!(generated.tls.key_pem.contains("PRIVATE KEY"));
    }

    #[test]
    fn base64_roundtrip() {
        assert_eq!(base64_decode("YWJj").unwrap(), b"abc");
        assert_eq!(base64_decode("YQ==").unwrap(), b"a");
        assert_eq!(base64_decode("YWI=").unwrap(), b"ab");
        assert_eq!(base64_decode("YQ"), None);
    }
}
