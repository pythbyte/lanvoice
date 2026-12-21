use axum::{
    extract::{
        ws::{Message as Ws, WebSocket, WebSocketUpgrade},
        ConnectInfo, State,
    },
    response::IntoResponse,
    routing::get,
    Router,
};
use futures_util::{stream::SplitStream, SinkExt, StreamExt};
use protocol::{
    ChannelInfo, Envelope, MediaState, Message, MusicItem, MusicState, PeerInfo, ReplyInfo,
    StickerInfo, StickerPack, LOBBY, VERSION,
};
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    future::Future,
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::{
    net::{TcpListener, UdpSocket},
    sync::{mpsc, watch, Notify},
};

/// Maximum number of peers in one room.
pub const MAX_PEERS: usize = 64;
/// Per-peer outbound queue bound. A peer whose queue overflows on a state
/// message is disconnected (it reconnects and resyncs) instead of silently
/// missing events or buffering without limit.
pub const OUTBOUND_QUEUE: usize = 256;
/// Token bucket per peer: sustained messages per second and burst size.
pub const MSG_RATE: f64 = 100.0;
pub const MSG_BURST: f64 = 200.0;
/// A peer that keeps exceeding the rate limit this many times is dropped.
pub const MAX_RATE_DROPS: u32 = 400;
/// Frames larger than this also draw from the per-peer byte bucket
/// below; ordinary signaling/chat frames never reach it.
const BIG_FRAME_MIN: usize = 64 * 1024;
/// Byte bucket for oversized frames: burst size and refill per second.
/// Sized so one whole-room sticker publish (bounded server-side by
/// `MAX_ROOM_STICKER_CHARS`, 48 Mi chars) fits in a single burst, while
/// sustained max-size sticker spam is capped at a few frames per second
/// instead of the message bucket's 100/s.
const BIG_FRAME_BURST_BYTES: f64 = 64.0 * 1024.0 * 1024.0;
const BIG_FRAME_RATE_BYTES: f64 = 16.0 * 1024.0 * 1024.0;
/// Failed password proofs allowed per source IP within `AUTH_WINDOW`.
/// Online guests are bridged through the host's loopback, so loopback gets
/// a higher allowance.
pub const AUTH_MAX_FAILURES: u32 = 5;
pub const AUTH_MAX_FAILURES_LOOPBACK: u32 = 30;
pub const AUTH_WINDOW: Duration = Duration::from_secs(60);
pub const HELLO_TIMEOUT: Duration = Duration::from_secs(10);
/// Largest accepted WebSocket message/frame (signaling JSON, chat, file
/// offers, sticker images). Sized for inline sticker GIFs (a few MiB);
/// the per-peer token buckets (per-message, plus per-byte for oversized
/// frames) still bound how often a peer can spend it — the flood guard.
pub const MAX_WS_MESSAGE: usize = 8 * 1024 * 1024;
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
/// Waiting items per channel music queue (the current item is extra).
const MAX_MUSIC_QUEUE: usize = 100;
/// Items one peer may have in flight (current + queued) per channel.
const MAX_MUSIC_PER_PEER: usize = 10;
/// Longest accepted music track; live streams (duration 0) are rejected —
/// the queue's end-of-track timer needs a finite length.
const MAX_MUSIC_DURATION_SEC: u64 = 6 * 60 * 60;
/// UDP port scanners query to learn where signaling actually lives. The
/// signaling TCP port itself is arbitrary (announced in the reply), so
/// this fixed rendezvous port is the only constant discovery needs.
pub const DISCOVERY_PORT: u16 = 7778;
/// Exact datagram a scanner sends to `DISCOVERY_PORT`.
pub const DISCOVERY_QUERY: &[u8] = b"LANVOICE_DISCOVERY_1";

type Tx = mpsc::Sender<String>;

const MAX_AVATAR: usize = 60_000;
/// Sticker image data-URL cap (chars, ≈4.5 MiB binary). One sticker
/// rides one WebSocket frame, so the cap must leave room for the JSON
/// envelope inside the `MAX_WS_MESSAGE` budget both endpoints enforce.
/// Deliberately generous: animated GIFs pass through untouched up to
/// this size instead of being flattened by the editor's re-encode.
pub const MAX_STICKER_IMAGE: usize = 6_000_000;
/// Stickers per published pack, packs per owner, and room-wide totals.
/// `MAX_ROOM_STICKER_CHARS` bounds the hub's in-memory pack store (and,
/// with the count caps, the late-joiner snapshot replay of one frame per
/// pack meta + one per sticker) regardless of individual image sizes.
const MAX_STICKERS_PER_PACK: usize = 24;
const MAX_PACKS_PER_OWNER: usize = 3;
const MAX_ROOM_STICKER_PACKS: usize = 64;
const MAX_ROOM_STICKERS: usize = 128;
const MAX_ROOM_STICKER_CHARS: usize = 48 * 1024 * 1024;
/// The only reactions clients may place (the chat picker's fixed set);
/// anything else is dropped, so the toggle state below stays tiny and
/// every client renders the same chips. Mirrored in Chat.svelte.
pub const REACTION_EMOJIS: [&str; 6] = [
    "\u{2764}\u{fe0f}", // ❤️
    "\u{1f525}",       // 🔥
    "\u{1f44d}",       // 👍
    "\u{1f602}",       // 😂
    "\u{1f62e}",       // 😮
    "\u{1f44e}",       // 👎
];
/// Cap on remembered reacted-to message ids (FIFO eviction) — reaction
/// state is only needed while a message is on screen anywhere.
const MAX_REACTION_IDS: usize = 4096;
const AVATAR_PREFIXES: [&str; 4] = [
    "data:image/webp;base64,",
    "data:image/jpeg;base64,",
    "data:image/png;base64,",
    // Animated GIF avatars are taken as-is by the client (canvas
    // re-encoding would flatten them); the body is still base64.
    "data:image/gif;base64,",
];

struct Peer {
    info: PeerInfo,
    tx: Tx,
    kick: Arc<Notify>,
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

/// Byte-denominated companion to `Bucket` for oversized frames: the
/// message bucket counts frames, so at the 8 MiB cap a peer could spend
/// 100 frames/s regardless of size. Frames above `BIG_FRAME_MIN` pay
/// their raw length here (checked pre-decode, so garbage frames pay
/// too); everything at or below the threshold is unaffected.
struct ByteBucket {
    bytes: f64,
    last: Instant,
}

impl ByteBucket {
    fn new() -> Self {
        ByteBucket {
            bytes: BIG_FRAME_BURST_BYTES,
            last: Instant::now(),
        }
    }

    fn take(&mut self, len: usize) -> bool {
        let now = Instant::now();
        let gained = now.duration_since(self.last).as_secs_f64() * BIG_FRAME_RATE_BYTES;
        self.bytes = (self.bytes + gained).min(BIG_FRAME_BURST_BYTES);
        self.last = now;
        let cost = len as f64;
        if self.bytes >= cost {
            self.bytes -= cost;
            true
        } else {
            false
        }
    }
}

struct HelloData {
    version: u8,
    name: String,
    proof: Option<String>,
    avatar: Option<String>,
    about: String,
    color: String,
    client_id: String,
}

fn parse_hello(envelope: Option<Envelope>) -> Option<HelloData> {
    match envelope {
        Some(Envelope {
            v,
            msg:
                Message::Hello {
                    name,
                    proof,
                    avatar,
                    about,
                    color,
                    client_id,
                },
        }) => Some(HelloData {
            version: v,
            name: clean(&name, 32),
            proof,
            avatar: clean_avatar(avatar),
            about: clean(&about, 120),
            color: clean_color(&color),
            client_id: clean_client_id(client_id),
        }),
        _ => None,
    }
}

/// Per-channel music playback, server-authoritative. Clients play the
/// current item locally, synchronized to `expected_position`; this room
/// only tracks the queue and the timing anchors. `seq` increments on
/// every mutation (clients use it as the state version), while the
/// internal `play_seq` only moves when the *timing anchors* change
/// (start/advance/resume) — a queue-only edit (enqueue/remove/clear)
/// must not invalidate the running end-of-track timer.
#[derive(Clone, Default)]
struct MusicRoom {
    queue: Vec<MusicItem>,
    current: Option<MusicItem>,
    /// "playing" | "paused" | "stopped" ("" before the first enqueue).
    status: String,
    /// Position (seconds) at `started_at_ms`; the frozen spot while paused.
    position_sec: f64,
    started_at_ms: u64,
    seq: u64,
    play_seq: u64,
}

impl MusicRoom {
    fn expected_position(&self, now_ms: u64) -> f64 {
        if self.status == "playing" {
            self.position_sec + (now_ms.saturating_sub(self.started_at_ms) as f64) / 1000.0
        } else {
            self.position_sec
        }
    }

    fn freeze_position(&mut self, now_ms: u64) {
        self.position_sec = self.expected_position(now_ms);
        self.started_at_ms = now_ms;
    }

    /// Promote the head of the queue to `current` (or stop when empty).
    /// Returns the end-of-track timer for the new item:
    /// `(play_seq, item_id, remaining_ms)`.
    fn start_next(&mut self) -> Option<(u64, String, u64)> {
        self.seq += 1;
        self.play_seq += 1;
        self.position_sec = 0.0;
        self.started_at_ms = now_ms();
        if self.queue.is_empty() {
            self.current = None;
            self.status = "stopped".into();
            return None;
        }
        let item = self.queue.remove(0);
        let remaining_ms = item.duration_sec.saturating_mul(1000);
        let item_id = item.id.clone();
        self.current = Some(item);
        self.status = "playing".into();
        Some((self.play_seq, item_id, remaining_ms))
    }

    /// Drop the current item and start the next one.
    fn advance(&mut self) -> Option<(u64, String, u64)> {
        self.current = None;
        self.start_next()
    }
}

/// A YouTube video id is exactly 11 chars of `[A-Za-z0-9_-]`.
fn valid_video_id(s: &str) -> bool {
    s.len() == 11
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Whether `peer` asked for `item` — by live session id, or by the stable
/// client id so authorship survives a reconnect (new session id).
fn music_is_author(item: &MusicItem, peer: &PeerInfo) -> bool {
    item.requested_by == peer.id
        || (!peer.client_id.is_empty() && item.requested_by_client_id == peer.client_id)
}

struct Hub {
    peers: HashMap<String, Peer>,
    channels: Vec<ChannelInfo>,
    password: Option<String>,
    name: String,
    room_icon: String,
    /// Stable client_id designated as admin at server launch (the
    /// desktop host passes its own when it starts the embedded
    /// server). None = this server has no admin: a bare/standalone
    /// (or bridge-fronted) server never promotes whoever happens to
    /// connect first. When the designated admin disconnects the role
    /// stays vacant until the same client_id rejoins — it is never
    /// handed to the longest-present peer.
    admin_client_id: Option<String>,
    /// Music rooms by channel id; created lazily on the first enqueue.
    music: HashMap<String, MusicRoom>,
    /// Published sticker packs by pack id. Server-authoritative mirror of
    /// what clients broadcast via `StickerPackUpsert` deltas; replayed to
    /// late joiners one sticker per frame. Survives the author's
    /// disconnect (keyed by stable client id, not session).
    sticker_packs: HashMap<String, StickerPack>,
    /// Live reaction toggles: message id -> emoji -> reactor client ids.
    /// In-memory only (like chat itself, which the server never stores);
    /// `reaction_order` FIFO-evicts the oldest ids past the cap.
    reactions: HashMap<String, HashMap<String, HashSet<String>>>,
    reaction_order: VecDeque<String>,
}

#[derive(Clone)]
struct Shared {
    hub: Arc<Mutex<Hub>>,
    stop: watch::Receiver<bool>,
    /// Random per-process instance id, advertised in discovery/health so
    /// scanners can collapse one server answering on several interface
    /// addresses into a single entry.
    id: String,
    failures: Arc<Mutex<HashMap<IpAddr, (u32, Instant)>>>,
}

impl Hub {
    fn new(
        password: Option<String>,
        name: Option<String>,
        admin_client_id: Option<String>,
    ) -> Self {
        let channel = |id: &str, name: &str| ChannelInfo {
            id: id.into(),
            name: name.into(),
            owner: String::new(),
        };
        Hub {
            peers: HashMap::new(),
            channels: vec![channel(LOBBY, "Лобби")],
            password: password.filter(|p| !p.is_empty()),
            room_icon: String::new(),
            name: {
                let cleaned = name.map(|n| clean(&n, 48)).unwrap_or_default();
                if cleaned.is_empty() {
                    "LanVoice".to_string()
                } else {
                    cleaned
                }
            },
            admin_client_id: admin_client_id
                .map(clean_client_id)
                .filter(|id| !id.is_empty()),
            music: HashMap::new(),
            sticker_packs: HashMap::new(),
            reactions: HashMap::new(),
            reaction_order: VecDeque::new(),
        }
    }

    /// Admin is a launch-time designation matched against the stable
    /// client_id from Hello — never first-come or longest-present.
    fn is_admin_client(&self, client_id: &str) -> bool {
        !client_id.is_empty() && self.admin_client_id.as_deref() == Some(client_id)
    }

    fn send_to(&self, id: &str, msg: &Message) {
        if let Some(peer) = self.peers.get(id) {
            push(peer, Envelope::encode(msg), true);
        }
    }

    fn send_to_lossy(&self, id: &str, msg: &Message) {
        if let Some(peer) = self.peers.get(id) {
            push(peer, Envelope::encode(msg), false);
        }
    }

    fn broadcast<F: Fn(&Peer) -> bool>(&self, msg: &Message, filter: F) {
        let text = Envelope::encode(msg);
        for peer in self.peers.values() {
            if filter(peer) {
                push(peer, text.clone(), true);
            }
        }
    }

    fn broadcast_lossy<F: Fn(&Peer) -> bool>(&self, msg: &Message, filter: F) {
        let text = Envelope::encode(msg);
        for peer in self.peers.values() {
            if filter(peer) {
                push(peer, text.clone(), false);
            }
        }
    }

    /// Snapshot of a channel's music room for the wire, stamped with the
    /// server's current time so clients can estimate their clock offset.
    fn music_snapshot(&self, channel: &str) -> MusicState {
        match self.music.get(channel) {
            Some(room) => MusicState {
                queue: room.queue.clone(),
                current: room.current.clone(),
                status: if room.status.is_empty() {
                    "stopped".into()
                } else {
                    room.status.clone()
                },
                position_sec: room.position_sec,
                started_at_ms: room.started_at_ms,
                seq: room.seq,
                server_now_ms: now_ms(),
            },
            None => MusicState {
                status: "stopped".into(),
                server_now_ms: now_ms(),
                ..MusicState::default()
            },
        }
    }

    /// Toggle one reactor's emoji on one message — with at most ONE
    /// reaction per person per message: placing a new emoji first
    /// withdraws that reactor's previous one. Returns the withdrawn
    /// emojis plus whether the requested reaction is now present
    /// (`true` = just placed, same emoji again = withdrawn). Only the
    /// fixed allow-list is accepted; state is capped with FIFO eviction.
    fn react_toggle(
        &mut self,
        msg_id: &str,
        emoji: &str,
        client_id: &str,
    ) -> Option<(Vec<String>, bool)> {
        if !REACTION_EMOJIS.contains(&emoji) || msg_id.is_empty() || msg_id.len() > 64 {
            return None;
        }
        if !self.reactions.contains_key(msg_id) {
            if self.reaction_order.len() >= MAX_REACTION_IDS {
                if let Some(oldest) = self.reaction_order.pop_front() {
                    self.reactions.remove(&oldest);
                }
            }
            self.reaction_order.push_back(msg_id.to_string());
        }
        let by_emoji = self.reactions.entry(msg_id.to_string()).or_default();
        let reactors = by_emoji.entry(emoji.to_string()).or_default();
        if reactors.remove(client_id) {
            return Some((Vec::new(), false));
        }
        // One reaction per person per message: withdraw any previous
        // emoji of theirs on this message before placing the new one.
        let mut removed = Vec::new();
        for (other, set) in by_emoji.iter_mut() {
            if other != emoji && set.remove(client_id) {
                removed.push(other.clone());
            }
        }
        by_emoji
            .entry(emoji.to_string())
            .or_default()
            .insert(client_id.to_string());
        Some((removed, true))
    }

    fn broadcast_music(&self, channel: &str) {
        let state = self.music_snapshot(channel);
        self.broadcast(&Message::MusicState { state }, |p| {
            p.info.channel == channel
        });
    }

    /// Apply one `StickerPackUpsert` delta from `me`. The owner is always
    /// stamped here (stable client id, falling back to the session id for
    /// clients without one) — a peer can only touch packs it owns.
    /// Returns the `StickerPackUpdated` event to broadcast, or `None`
    /// when the delta was rejected (bad ids, foreign pack, caps).
    #[allow(clippy::too_many_arguments)]
    fn sticker_upsert(
        &mut self,
        me: &PeerInfo,
        pack_id: String,
        pack_name: String,
        sticker: Option<StickerInfo>,
        remove_sticker_id: String,
        replace: bool,
        deleted: bool,
    ) -> Option<Message> {
        let owner_key = if me.client_id.is_empty() {
            me.id.clone()
        } else {
            me.client_id.clone()
        };
        let pack_id = clean_client_id(pack_id);
        if pack_id.is_empty() {
            return None;
        }
        if deleted {
            let owned = self
                .sticker_packs
                .get(&pack_id)
                .map(|p| p.owner_client_id == owner_key)
                .unwrap_or(false);
            if !owned {
                return None;
            }
            let pack = self.sticker_packs.remove(&pack_id)?;
            return Some(Message::StickerPackUpdated {
                pack_id,
                pack_name: pack.name,
                owner_client_id: pack.owner_client_id,
                owner_name: pack.owner_name,
                sticker: None,
                remove_sticker_id: String::new(),
                deleted: true,
            });
        }
        let name = clean(&pack_name, 48);
        let sticker = clean_sticker(sticker);
        let remove_id = clean_client_id(remove_sticker_id);
        match self.sticker_packs.get(&pack_id) {
            Some(pack) => {
                if pack.owner_client_id != owner_key {
                    return None;
                }
            }
            None => {
                if self.sticker_packs.len() >= MAX_ROOM_STICKER_PACKS {
                    return None;
                }
                let owned = self
                    .sticker_packs
                    .values()
                    .filter(|p| p.owner_client_id == owner_key)
                    .count();
                if owned >= MAX_PACKS_PER_OWNER {
                    return None;
                }
                self.sticker_packs.insert(
                    pack_id.clone(),
                    StickerPack {
                        id: pack_id.clone(),
                        name: if name.is_empty() {
                            "Стикерпак".to_string()
                        } else {
                            name.clone()
                        },
                        owner_client_id: owner_key.clone(),
                        owner_name: me.name.clone(),
                        stickers: Vec::new(),
                    },
                );
            }
        }
        // Room-total accounting for a possible push, discounted by what a
        // `replace` is about to free in this pack (count and image chars).
        let room_total: usize = self.sticker_packs.values().map(|p| p.stickers.len()).sum();
        let room_chars: usize = self
            .sticker_packs
            .values()
            .flat_map(|p| p.stickers.iter().map(|s| s.image.len()))
            .sum();
        let replace_frees = if replace {
            self.sticker_packs
                .get(&pack_id)
                .map(|p| p.stickers.len())
                .unwrap_or(0)
        } else {
            0
        };
        let replace_frees_chars = if replace {
            self.sticker_packs
                .get(&pack_id)
                .map(|p| p.stickers.iter().map(|s| s.image.len()).sum::<usize>())
                .unwrap_or(0)
        } else {
            0
        };
        let room_total = room_total.saturating_sub(replace_frees);
        let room_chars = room_chars.saturating_sub(replace_frees_chars);
        let pack = self.sticker_packs.get_mut(&pack_id)?;
        if !name.is_empty() {
            pack.name = name;
        }
        pack.owner_name = me.name.clone();
        if replace {
            pack.stickers.clear();
        }
        if !remove_id.is_empty() {
            pack.stickers.retain(|s| s.id != remove_id);
        }
        let mut applied: Option<StickerInfo> = None;
        if let Some(st) = sticker {
            if let Some(existing) = pack.stickers.iter_mut().find(|s| s.id == st.id) {
                *existing = st.clone();
                applied = Some(st);
            } else if pack.stickers.len() < MAX_STICKERS_PER_PACK
                && room_total < MAX_ROOM_STICKERS
                && room_chars + st.image.len() <= MAX_ROOM_STICKER_CHARS
            {
                pack.stickers.push(st.clone());
                applied = Some(st);
            }
        }
        Some(Message::StickerPackUpdated {
            pack_id,
            pack_name: pack.name.clone(),
            owner_client_id: pack.owner_client_id.clone(),
            owner_name: pack.owner_name.clone(),
            sticker: applied,
            remove_sticker_id: remove_id,
            deleted: false,
        })
    }

    /// Append an item for `me` to the channel queue, starting playback
    /// when idle. Returns `(changed, end_timer)`; rejection is silent
    /// (bad id/duration, queue full, per-peer cap) like other hub guards.
    fn music_enqueue(
        &mut self,
        channel: &str,
        me: &PeerInfo,
        video_id: String,
        title: String,
        duration_sec: u64,
    ) -> (bool, Option<(u64, String, u64)>) {
        if !valid_video_id(&video_id)
            || duration_sec == 0
            || duration_sec > MAX_MUSIC_DURATION_SEC
        {
            return (false, None);
        }
        let room = self.music.entry(channel.to_string()).or_default();
        if room.queue.len() >= MAX_MUSIC_QUEUE {
            return (false, None);
        }
        let mine = room
            .queue
            .iter()
            .chain(room.current.iter())
            .filter(|i| music_is_author(i, me))
            .count();
        if mine >= MAX_MUSIC_PER_PEER {
            return (false, None);
        }
        let title = clean(&title, 160);
        let title = if title.is_empty() {
            "Без названия".to_string()
        } else {
            title
        };
        room.queue.push(MusicItem {
            id: uuid::Uuid::new_v4().simple().to_string(),
            video_id,
            title,
            duration_sec,
            requested_by: me.id.clone(),
            requested_by_client_id: me.client_id.clone(),
            requested_by_name: me.name.clone(),
            added_at: now_ms(),
        });
        if room.current.is_none() {
            let timer = room.start_next();
            (true, timer)
        } else {
            room.seq += 1;
            (true, None)
        }
    }

    /// Apply a `MusicControl` action. Authorization: pause/resume/stop/
    /// clear are admin-only; skip/remove need admin or the item's author;
    /// "advance" (a client's local end-of-track report) is honoured from
    /// anyone but only near the expected end, so it cannot be used as a
    /// skip-anything backdoor. Returns `(changed, end_timer)`.
    fn music_control(
        &mut self,
        channel: &str,
        me: &PeerInfo,
        action: &str,
        item_id: &str,
    ) -> (bool, Option<(u64, String, u64)>) {
        let Some(room) = self.music.get_mut(channel) else {
            return (false, None);
        };
        let admin = me.admin;
        match action {
            "pause" if admin => {
                if room.status != "playing" || room.current.is_none() {
                    return (false, None);
                }
                room.freeze_position(now_ms());
                room.status = "paused".into();
                room.seq += 1;
                (true, None)
            }
            "resume" if admin => {
                if room.status != "paused" || room.current.is_none() {
                    return (false, None);
                }
                let item = room.current.as_ref().unwrap();
                let pos_ms = (room.position_sec * 1000.0) as u64;
                let remaining = item
                    .duration_sec
                    .saturating_mul(1000)
                    .saturating_sub(pos_ms);
                let item_id = item.id.clone();
                room.started_at_ms = now_ms();
                room.status = "playing".into();
                room.seq += 1;
                room.play_seq += 1;
                (true, Some((room.play_seq, item_id, remaining)))
            }
            "skip" => {
                let Some(cur) = room.current.clone() else {
                    return (false, None);
                };
                if !(admin || music_is_author(&cur, me)) {
                    return (false, None);
                }
                let timer = room.advance();
                (true, timer)
            }
            "advance" => {
                let Some(cur) = room.current.clone() else {
                    return (false, None);
                };
                if room.status != "playing"
                    || (!item_id.is_empty() && item_id != cur.id)
                {
                    return (false, None);
                }
                let expected = room.expected_position(now_ms());
                if expected < cur.duration_sec as f64 - 2.0 {
                    return (false, None);
                }
                let timer = room.advance();
                (true, timer)
            }
            "stop" if admin => {
                if room.current.is_none()
                    && room.queue.is_empty()
                    && room.status == "stopped"
                {
                    return (false, None);
                }
                room.current = None;
                room.queue.clear();
                room.status = "stopped".into();
                room.position_sec = 0.0;
                room.started_at_ms = now_ms();
                room.seq += 1;
                (true, None)
            }
            "clear" if admin => {
                if room.queue.is_empty() {
                    return (false, None);
                }
                room.queue.clear();
                room.seq += 1;
                (true, None)
            }
            "remove" => {
                if let Some(pos) = room.queue.iter().position(|i| i.id == item_id) {
                    let item = room.queue[pos].clone();
                    if !(admin || music_is_author(&item, me)) {
                        return (false, None);
                    }
                    room.queue.remove(pos);
                    room.seq += 1;
                    return (true, None);
                }
                if room
                    .current
                    .as_ref()
                    .map(|c| c.id == item_id)
                    .unwrap_or(false)
                {
                    let cur = room.current.clone().unwrap();
                    if !(admin || music_is_author(&cur, me)) {
                        return (false, None);
                    }
                    let timer = room.advance();
                    return (true, timer);
                }
                (false, None)
            }
            _ => (false, None),
        }
    }
}

/// Sleep until the current track's expected end, then advance the queue
/// if nothing superseded this timer meanwhile (same `play_seq`, same
/// item, still playing). The new track's timer is chained the same way.
/// Runs entirely off the hub lock except for its brief checks.
fn spawn_music_timer(
    shared: &Shared,
    channel: String,
    play_seq: u64,
    item_id: String,
    remaining_ms: u64,
) {
    let shared = shared.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(remaining_ms)).await;
        let next = {
            let mut hub = shared.hub.lock().unwrap();
            let ready = hub
                .music
                .get(&channel)
                .map(|r| {
                    r.play_seq == play_seq
                        && r.status == "playing"
                        && r.current.as_ref().map(|c| c.id == item_id).unwrap_or(false)
                })
                .unwrap_or(false);
            if !ready {
                return;
            }
            let timer = hub.music.get_mut(&channel).unwrap().advance();
            hub.broadcast_music(&channel);
            timer
        };
        if let Some((play_seq2, item_id2, remaining2)) = next {
            spawn_music_timer(&shared, channel, play_seq2, item_id2, remaining2);
        }
    });
}

fn push(peer: &Peer, text: String, critical: bool) {
    if let Err(mpsc::error::TrySendError::Full(_)) = peer.tx.try_send(text) {
        if critical {
            peer.kick.notify_one();
        }
    }
}

fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

/// Hex HMAC-SHA256 of `nonce` keyed with `password`: what a client sends
/// instead of the password itself.
pub fn password_proof(password: &str, nonce: &str) -> String {
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(password.as_bytes())
        .expect("HMAC accepts keys of any length");
    mac.update(nonce.as_bytes());
    hex(&mac.finalize().into_bytes())
}

/// Constant-time proof check via SHA-256 digests (also hides length).
fn proof_matches(password: &str, nonce: &str, provided: Option<&str>) -> bool {
    let Some(provided) = provided else {
        return false;
    };
    let a = Sha256::digest(password_proof(password, nonce).as_bytes());
    let b = Sha256::digest(provided.as_bytes());
    let mut diff = 0u8;
    for i in 0..a.len() {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

fn auth_limit(ip: IpAddr) -> u32 {
    if ip.is_loopback() {
        AUTH_MAX_FAILURES_LOOPBACK
    } else {
        AUTH_MAX_FAILURES
    }
}

fn auth_blocked(shared: &Shared, ip: IpAddr) -> bool {
    let mut failures = shared.failures.lock().unwrap();
    match failures.get(&ip) {
        Some((count, since)) if since.elapsed() < AUTH_WINDOW => *count >= auth_limit(ip),
        Some(_) => {
            failures.remove(&ip);
            false
        }
        None => false,
    }
}

fn auth_failed(shared: &Shared, ip: IpAddr) {
    let mut failures = shared.failures.lock().unwrap();
    if failures.len() > 4096 {
        failures.retain(|_, (_, since)| since.elapsed() < AUTH_WINDOW);
    }
    let entry = failures.entry(ip).or_insert((0, Instant::now()));
    if entry.1.elapsed() >= AUTH_WINDOW {
        *entry = (0, Instant::now());
    }
    entry.0 += 1;
}

fn auth_ok(shared: &Shared, ip: IpAddr) {
    shared.failures.lock().unwrap().remove(&ip);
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

/// Sanitize a client-supplied stable identity: ASCII alphanumerics and
/// dashes only, at least 8 chars to count as an identity at all.
fn clean_client_id(id: String) -> String {
    let cleaned: String = id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .take(64)
        .collect();
    if cleaned.len() >= 8 {
        cleaned
    } else {
        String::new()
    }
}

fn clean_data_image(value: Option<String>, max: usize) -> Option<String> {
    let value = value?;
    if value.len() > max {
        return None;
    }
    let prefix = AVATAR_PREFIXES.iter().find(|p| value.starts_with(**p))?;
    let body = &value[prefix.len()..];
    let valid = !body.is_empty()
        && body
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'=');
    if valid {
        Some(value)
    } else {
        None
    }
}

fn clean_avatar(avatar: Option<String>) -> Option<String> {
    clean_data_image(avatar, MAX_AVATAR)
}

fn clean_sticker_image(image: Option<String>) -> Option<String> {
    clean_data_image(image, MAX_STICKER_IMAGE)
}

/// Sanitize a client-supplied sticker; an unusable id or image drops the
/// whole sticker (a sticker without a picture is nothing).
fn clean_sticker(sticker: Option<StickerInfo>) -> Option<StickerInfo> {
    let sticker = sticker?;
    let id = clean_client_id(sticker.id);
    if id.is_empty() {
        return None;
    }
    let image = clean_sticker_image(Some(sticker.image))?;
    let name = clean(&sticker.name, 48);
    Some(StickerInfo {
        id,
        name: if name.is_empty() {
            "Стикер".to_string()
        } else {
            name
        },
        image,
    })
}

/// Hex-encoded SHA-256 of `bytes` (used for certificate fingerprints).
pub fn sha256_hex(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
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

/// With several rustls crypto backends linked into one binary (ring and
/// aws-lc-rs) rustls cannot pick a process-default provider by itself;
/// axum-server then panics. Install the ring provider explicitly, once.
pub fn ensure_crypto_provider() {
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
    admin_client_id: Option<String>,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> std::io::Result<()> {
    serve_with_channels(listener, password, server_name, admin_client_id, vec![], None, shutdown).await
}

// Keep channel identity across handover. Owners are session IDs from the
// previous server and must never grant permissions in the new session.
fn restore_channels(hub: &mut Hub, channels: Vec<ChannelInfo>) {
    for mut channel in channels {
        if hub.channels.len() >= 64 {
            break;
        }
        channel.name = clean(&channel.name, 32);
        if channel.name.is_empty()
            || channel.id.len() != 32
            || !channel.id.bytes().all(|b| b.is_ascii_hexdigit())
            || hub.channels.iter().any(|c| c.id == channel.id)
        {
            continue;
        }
        channel.owner.clear();
        hub.channels.push(channel);
    }
}

pub async fn serve_with_channels(
    listener: TcpListener,
    password: Option<String>,
    server_name: Option<String>,
    admin_client_id: Option<String>,
    channels: Vec<ChannelInfo>,
    icon: Option<String>,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> std::io::Result<()> {
    let mut hub = Hub::new(password, server_name, admin_client_id);
    hub.room_icon = icon.filter(|i| valid_room_icon(i)).unwrap_or_default();
    restore_channels(&mut hub, channels);
    let tcp_port = listener.local_addr().map(|a| a.port()).unwrap_or(7777);
    let (stop_tx, stop_rx) = watch::channel(false);
    let shared = Shared {
        hub: Arc::new(Mutex::new(hub)),
        stop: stop_rx,
        id: uuid::Uuid::new_v4().simple().to_string(),
        failures: Arc::new(Mutex::new(HashMap::new())),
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
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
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
                let Ok((n, sender)) = incoming else {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    continue;
                };
                if &buf[..n] != DISCOVERY_QUERY {
                    continue;
                }
                let (name, password_protected, peers) = {
                    let hub = shared.hub.lock().unwrap();
                    (hub.name.clone(), hub.password.is_some(), hub.peers.len())
                };
                let body = serde_json::json!({
                    "app": "lanvoice",
                    "version": VERSION,
                    "id": shared.id,
                    "tcp_port": tcp_port,
                    "name": name,
                    "password_protected": password_protected,
                    "peers": peers,
                })
                .to_string();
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
    let (password_protected, peers, channels, name, icon) = {
        let hub = shared.hub.lock().unwrap();
        (
            hub.password.is_some(),
            hub.peers.len(),
            hub.channels.len(),
            hub.name.clone(),
            hub.room_icon.clone(),
        )
    };
    let body = serde_json::json!({
        "status": "ok",
        "app": "lanvoice",
        "version": VERSION,
        "id": shared.id,
        "name": name,
        "password_protected": password_protected,
        "peers": peers,
        "channels": channels,
        "room_icon": icon,
    })
    .to_string();
    (
        [(axum::http::header::CONTENT_TYPE, "application/json")],
        body,
    )
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    State(shared): State<Shared>,
) -> impl IntoResponse {
    let ip = remote.ip().to_canonical();
    ws.max_message_size(MAX_WS_MESSAGE)
        .max_frame_size(MAX_WS_MESSAGE)
        .on_upgrade(move |socket| session(socket, shared, ip))
}

async fn read_envelope(stream: &mut SplitStream<WebSocket>) -> Option<Envelope> {
    while let Some(Ok(message)) = stream.next().await {
        if let Ws::Text(text) = message {
            return Envelope::decode(&text).ok();
        }
    }
    None
}

async fn session(socket: WebSocket, shared: Shared, ip: IpAddr) {
    let (mut sink, mut stream) = socket.split();
    let mut stop = shared.stop.clone();

    let first = tokio::time::timeout(HELLO_TIMEOUT, read_envelope(&mut stream)).await;
    let Some(mut hello) = first.ok().and_then(parse_hello) else {
        return;
    };

    if hello.version != VERSION {
        let denied = Message::Denied {
            reason: "Неверная версия протокола".into(),
        };
        let _ = sink.send(Ws::Text(Envelope::encode(&denied))).await;
        return;
    }

    let password = shared.hub.lock().unwrap().password.clone();
    if let Some(password) = password {
        if auth_blocked(&shared, ip) {
            let denied = Message::Denied {
                reason: "Слишком много попыток, подождите минуту".into(),
            };
            let _ = sink.send(Ws::Text(Envelope::encode(&denied))).await;
            return;
        }
        let nonce = uuid::Uuid::new_v4().simple().to_string();
        let challenge = Message::Challenge {
            nonce: nonce.clone(),
        };
        if sink
            .send(Ws::Text(Envelope::encode(&challenge)))
            .await
            .is_err()
        {
            return;
        }
        let second = tokio::time::timeout(HELLO_TIMEOUT, read_envelope(&mut stream)).await;
        let Some(answer) = second.ok().and_then(parse_hello) else {
            return;
        };
        if answer.version != VERSION
            || !proof_matches(&password, &nonce, answer.proof.as_deref())
        {
            auth_failed(&shared, ip);
            let denied = Message::Denied {
                reason: "Неверный пароль".into(),
            };
            let _ = sink.send(Ws::Text(Envelope::encode(&denied))).await;
            return;
        }
        auth_ok(&shared, ip);
        hello = answer;
    }

    let HelloData {
        name,
        avatar,
        about,
        color,
        client_id,
        ..
    } = hello;

    let name = if name.is_empty() {
        "User".to_string()
    } else {
        name
    };
    let id = uuid::Uuid::new_v4().simple().to_string();
    let (tx, mut rx) = mpsc::channel::<String>(OUTBOUND_QUEUE);
    let kick = Arc::new(Notify::new());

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
                // Only the client designated at launch (by stable
                // client_id) is admin — connecting first to an empty
                // server confers nothing.
                admin: hub.is_admin_client(&client_id),
                server_muted: false,
                client_id,
            };
            let peers: Vec<PeerInfo> = hub.peers.values().map(|p| p.info.clone()).collect();
            hub.broadcast(&Message::PeerJoined { peer: info.clone() }, |_| true);
            hub.peers.insert(
                id.clone(),
                Peer {
                    info,
                    tx: tx.clone(),
                    kick: kick.clone(),
                },
            );
            // Replay every published sticker pack to the newcomer, one
            // sticker per frame (a whole-pack snapshot would blow the
            // frame cap). Pushed inside the hub lock, so the
            // replay is ordered atomically against live deltas; the
            // queue drains only after the Welcome frame sent below.
            for pack in hub.sticker_packs.values().cloned().collect::<Vec<_>>() {
                hub.send_to(
                    &id,
                    &Message::StickerPackUpdated {
                        pack_id: pack.id.clone(),
                        pack_name: pack.name.clone(),
                        owner_client_id: pack.owner_client_id.clone(),
                        owner_name: pack.owner_name.clone(),
                        sticker: None,
                        remove_sticker_id: String::new(),
                        deleted: false,
                    },
                );
                for sticker in &pack.stickers {
                    hub.send_to(
                        &id,
                        &Message::StickerPackUpdated {
                            pack_id: pack.id.clone(),
                            pack_name: pack.name.clone(),
                            owner_client_id: pack.owner_client_id.clone(),
                            owner_name: pack.owner_name.clone(),
                            sticker: Some(sticker.clone()),
                            remove_sticker_id: String::new(),
                            deleted: false,
                        },
                    );
                }
            }
            Some(Message::Welcome {
                id: id.clone(),
                channel: LOBBY.into(),
                channels: hub.channels.clone(),
                peers,
                admin: hub.peers.get(&id).map(|p| p.info.admin).unwrap_or(false),
                server_name: hub.name.clone(),
                room_icon: hub.room_icon.clone(),
                password_protected: hub.password.is_some(),
                music: Some(hub.music_snapshot(LOBBY)),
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
    let mut bucket = Bucket::new();
    let mut byte_bucket = ByteBucket::new();
    let mut rate_drops = 0u32;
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
                    // Oversized frames pay their raw length from the byte
                    // bucket too (short-circuit: a message-bucket reject
                    // costs no bytes). Both rejections share the drop cap.
                    let over_rate = !bucket.take()
                        || (text.len() > BIG_FRAME_MIN && !byte_bucket.take(text.len()));
                    if over_rate {
                        rate_drops += 1;
                        if rate_drops > MAX_RATE_DROPS {
                            break;
                        }
                        continue;
                    }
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
            _ = kick.notified() => break,
            _ = stop.changed() => break,
        }
    }

    remove(&shared, &id);
    drop(tx);
    let _ = writer.await;
}

fn remove(shared: &Shared, id: &str) {
    let mut hub = shared.hub.lock().unwrap();
    if hub.peers.remove(id).is_none() {
        return;
    }
    hub.broadcast(&Message::PeerLeft { id: id.into() }, |_| true);
    // No succession: if the designated admin left, the role stays
    // vacant until that same client_id rejoins. Promoting the
    // longest-present peer would hand host powers to whoever merely
    // stayed connected (or connected first to a bare server).
}

fn valid_room_icon(icon: &str) -> bool {
    icon.is_empty()
        || (icon.len() <= 4096
            && icon.starts_with("data:image/webp;base64,UklGR")
            && icon["data:image/webp;base64,".len()..]
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'+' | b'/' | b'=')))
}

fn handle(shared: &Shared, id: &str, msg: Message) {
    let mut hub = shared.hub.lock().unwrap();
    let Some(me) = hub.peers.get(id).map(|p| p.info.clone()) else {
        return;
    };
    // End-of-track timer to arm after the lock is released (spawning it
    // while holding the hub lock would stall the task's first check, and
    // locking inside the spawn would deadlock outright).
    let mut music_timer: Option<(String, u64, String, u64)> = None;
    match msg {
        Message::JoinChannel { channel } => {
            if hub.channels.iter().any(|c| c.id == channel) {
                let target = channel.clone();
                let info = hub.peers.get_mut(id).map(|p| {
                    p.info.channel = channel;
                    p.info.clone()
                });
                if let Some(peer) = info {
                    hub.broadcast(&Message::PeerUpdated { peer }, |_| true);
                }
                // The joiner adopts the new channel's music playback.
                let state = hub.music_snapshot(&target);
                hub.send_to(id, &Message::MusicState { state });
            }
        }
        Message::RoomIcon { icon } => {
            if me.admin && valid_room_icon(&icon) && hub.room_icon != icon {
                hub.room_icon = icon.clone();
                hub.broadcast(&Message::RoomIcon { icon }, |_| true);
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
            hub.music.remove(&channel);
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
            client_id,
        } => {
            let name = clean(&name, 32);
            let avatar = clean_avatar(avatar);
            let about = clean(&about, 120);
            let color = clean_color(&color);
            let client_id = clean_client_id(client_id);
            let updated = hub.peers.get_mut(id).map(|p| {
                if !name.is_empty() {
                    p.info.name = name;
                }
                p.info.avatar = avatar;
                p.info.about = about;
                p.info.color = color;
                if !client_id.is_empty() {
                    p.info.client_id = client_id;
                }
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
        Message::SendDirect {
            to,
            text,
            sticker,
            reply,
        } => {
            let text = clean(&text, 2000);
            let sticker = clean_sticker(sticker);
            if (text.is_empty() && sticker.is_none()) || to == id || !hub.peers.contains_key(&to) {
                return;
            }
            let msg_id = uuid::Uuid::new_v4().simple().to_string();
            let direct = Message::Direct {
                id: msg_id,
                from: id.into(),
                to: to.clone(),
                name: me.name.clone(),
                text,
                ts: now_ms(),
                sticker,
                reply: clean_reply(reply),
            };
            hub.send_to(&to, &direct);
            hub.send_to(id, &direct);
        }
        Message::SetState { state } => {
            if let Some(p) = hub.peers.get_mut(id) {
                p.info.state = state.clone();
                hub.broadcast(
                    &Message::PeerState {
                        id: id.into(),
                        state,
                    },
                    |p| p.info.id != id,
                );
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
        Message::SendChat {
            text,
            sticker,
            reply,
        } => {
            let text = clean(&text, 2000);
            let sticker = clean_sticker(sticker);
            if !text.is_empty() || sticker.is_some() {
                let msg_id = uuid::Uuid::new_v4().simple().to_string();
                let chat = Message::Chat {
                    id: msg_id,
                    from: id.into(),
                    name: me.name.clone(),
                    text,
                    ts: now_ms(),
                    sticker,
                    reply: clean_reply(reply),
                };
                hub.broadcast(&chat, |p| p.info.channel == me.channel);
            }
        }
        Message::StickerPackUpsert {
            pack_id,
            pack_name,
            sticker,
            remove_sticker_id,
            replace,
            deleted,
        } => {
            if let Some(event) = hub.sticker_upsert(
                &me,
                pack_id,
                pack_name,
                sticker,
                remove_sticker_id,
                replace,
                deleted,
            ) {
                // Packs are room-global (not per-channel), like the peer
                // list itself.
                hub.broadcast(&event, |_| true);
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
                        p.info.channel == me.channel && p.info.id != id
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
        Message::React { id: msg_id, emoji } => {
            // The reactor identity is stamped here (stable client id,
            // session id fallback), and the result is broadcast
            // room-globally: a DM counterpart may sit in another channel.
            let client_id = if me.client_id.is_empty() {
                id.to_string()
            } else {
                me.client_id.clone()
            };
            if let Some((removed, added)) = hub.react_toggle(&msg_id, &emoji, &client_id) {
                // Withdrawals first, then the placement — clients apply
                // them in order and never show two chips for one person.
                for old in removed {
                    hub.broadcast(
                        &Message::Reaction {
                            id: msg_id.clone(),
                            emoji: old,
                            client_id: client_id.clone(),
                            added: false,
                        },
                        |_| true,
                    );
                }
                hub.broadcast(
                    &Message::Reaction {
                        id: msg_id,
                        emoji,
                        client_id,
                        added,
                    },
                    |_| true,
                );
            }
        }
        Message::Typing { to, .. } => {
            if to.is_empty() {
                let typing = Message::Typing {
                    to: String::new(),
                    from: id.into(),
                };
                hub.broadcast_lossy(&typing, |p| {
                    p.info.channel == me.channel && p.info.id != id
                });
            } else if to != id && hub.peers.contains_key(&to) {
                hub.send_to_lossy(
                    &to,
                    &Message::Typing {
                        to: to.clone(),
                        from: id.into(),
                    },
                );
            }
        }
        Message::MusicEnqueue {
            video_id,
            title,
            duration_sec,
        } => {
            let (changed, timer) =
                hub.music_enqueue(&me.channel, &me, video_id, title, duration_sec);
            if changed {
                hub.broadcast_music(&me.channel);
                if let Some((seq, item_id, remaining)) = timer {
                    music_timer = Some((me.channel.clone(), seq, item_id, remaining));
                }
            }
        }
        Message::MusicControl { action, item_id } => {
            let (changed, timer) = hub.music_control(&me.channel, &me, &action, &item_id);
            if changed {
                hub.broadcast_music(&me.channel);
                if let Some((seq, item_id, remaining)) = timer {
                    music_timer = Some((me.channel.clone(), seq, item_id, remaining));
                }
            }
        }
        _ => {}
    }
    drop(hub);
    if let Some((channel, play_seq, item_id, remaining)) = music_timer {
        spawn_music_timer(shared, channel, play_seq, item_id, remaining);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handover_keeps_distinct_ids_and_drops_old_owners() {
        let mut hub = Hub::new(None, None, None);
        let channel = |id: &str| ChannelInfo {
            id: id.into(),
            name: "same".into(),
            owner: "old".into(),
        };
        let a = "a".repeat(32);
        let b = "b".repeat(32);
        restore_channels(&mut hub, vec![channel(LOBBY), channel(&a), channel(&b), channel(&a)]);
        assert_eq!(hub.channels.len(), 3);
        assert_eq!(hub.channels[1].id, a);
        assert_eq!(hub.channels[2].id, b);
        assert!(hub.channels.iter().all(|c| c.owner.is_empty()));
    }

    fn test_shared(stop: watch::Receiver<bool>) -> Shared {
        Shared {
            hub: Arc::new(Mutex::new(Hub::new(
                Some("secret".into()),
                Some("Игровая".into()),
                None,
            ))),
            stop,
            id: "test-instance".to_string(),
            failures: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    #[tokio::test]
    async fn discovery_answers_with_tcp_port() {
        let (stop_tx, stop_rx) = watch::channel(false);
        let shared = test_shared(stop_rx);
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
    fn proof_matching() {
        let proof = password_proof("secret", "nonce-1");
        assert_eq!(proof.len(), 64);
        assert!(proof_matches("secret", "nonce-1", Some(&proof)));
        assert!(!proof_matches("secret", "nonce-2", Some(&proof)));
        assert!(!proof_matches("Secret", "nonce-1", Some(&proof)));
        assert!(!proof_matches("secret", "nonce-1", None));
        assert!(!proof_matches("secret", "nonce-1", Some("")));
    }

    #[test]
    fn proof_known_vector() {
        assert_eq!(
            password_proof("key", "The quick brown fox jumps over the lazy dog"),
            "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8"
        );
    }

    #[test]
    fn auth_throttle_blocks_after_limit_and_resets_on_success() {
        let (_tx, rx) = watch::channel(false);
        let shared = test_shared(rx);
        let ip: IpAddr = "192.168.1.50".parse().unwrap();
        for _ in 0..AUTH_MAX_FAILURES {
            assert!(!auth_blocked(&shared, ip));
            auth_failed(&shared, ip);
        }
        assert!(auth_blocked(&shared, ip));
        auth_ok(&shared, ip);
        assert!(!auth_blocked(&shared, ip));
    }

    #[test]
    fn loopback_gets_a_higher_allowance() {
        let (_tx, rx) = watch::channel(false);
        let shared = test_shared(rx);
        let ip: IpAddr = "127.0.0.1".parse().unwrap();
        for _ in 0..AUTH_MAX_FAILURES {
            auth_failed(&shared, ip);
        }
        assert!(!auth_blocked(&shared, ip));
    }

    #[test]
    fn bucket_allows_burst_then_throttles() {
        let mut bucket = Bucket::new();
        let allowed = (0..(MSG_BURST as usize + 50))
            .filter(|_| bucket.take())
            .count();
        assert!(allowed >= MSG_BURST as usize);
        assert!(allowed < MSG_BURST as usize + 50);
    }

    #[test]
    fn byte_bucket_bounds_oversized_frames() {
        // A fresh bucket admits a full burst of worst-case (8 MiB) frames
        // and then throttles: 64 MiB burst / 8 MiB frames = 8, and the
        // refill during the loop cannot buy another whole frame.
        let mut bucket = ByteBucket::new();
        let mut allowed = 0;
        while bucket.take(MAX_WS_MESSAGE) {
            allowed += 1;
        }
        assert_eq!(allowed, 8);
        // A single frame larger than the burst itself is never admitted.
        assert!(!bucket.take(BIG_FRAME_BURST_BYTES as usize + 1));
    }

    #[test]
    fn self_signed_has_fingerprint_and_key() {
        let generated = generate_self_signed(&["localhost".into(), "127.0.0.1".into()]).unwrap();
        assert_eq!(generated.fingerprint.len(), 64);
        assert!(generated.tls.key_pem.contains("PRIVATE KEY"));
        assert!(generated.tls.cert_pem.contains("BEGIN CERTIFICATE"));
    }

    #[test]
    fn avatar_prefixes_include_gif() {
        // Animated GIF avatars pass through as data-URLs.
        assert_eq!(
            clean_avatar(Some("data:image/gif;base64,R0lGODlhAQABAAAAADs=".into())).as_deref(),
            Some("data:image/gif;base64,R0lGODlhAQABAAAAADs=")
        );
        // Unknown mime and non-base64 bodies are still rejected.
        assert_eq!(clean_avatar(Some("data:image/svg+xml;base64,PHN2Zz4=".into())), None);
        assert_eq!(clean_avatar(Some("data:image/gif;base64,not*base64".into())), None);
        // Oversized avatars are dropped regardless of format.
        let big = format!("data:image/gif;base64,{}", "A".repeat(MAX_AVATAR));
        assert_eq!(clean_avatar(Some(big)), None);
    }

    #[test]
    fn reaction_toggle_adds_removes_and_rejects_unknown_emoji() {
        let mut hub = Hub::new(None, None, None);
        let heart = REACTION_EMOJIS[0];
        let fire = REACTION_EMOJIS[1];
        let placed = |removed: &[&str]| Some((removed.iter().map(|s| s.to_string()).collect(), true));
        assert_eq!(hub.react_toggle("msg-1", heart, "client-a"), placed(&[]));
        assert_eq!(hub.react_toggle("msg-1", heart, "client-b"), placed(&[]));
        // One reaction per person per message: client-a switching to
        // fire withdraws their heart (client-b keeps theirs).
        assert_eq!(hub.react_toggle("msg-1", fire, "client-a"), placed(&[heart]));
        let by_emoji = &hub.reactions["msg-1"];
        assert!(by_emoji[heart].contains("client-b"));
        assert!(!by_emoji[heart].contains("client-a"));
        assert!(by_emoji[fire].contains("client-a"));
        // Same reactor + same emoji again withdraws only their own.
        assert_eq!(
            hub.react_toggle("msg-1", fire, "client-a"),
            Some((Vec::new(), false))
        );
        assert_eq!(
            hub.react_toggle("msg-1", heart, "client-b"),
            Some((Vec::new(), false))
        );
        // Emojis outside the allow-list never toggle anything.
        assert_eq!(hub.react_toggle("msg-1", "💀", "client-a"), None);
        assert_eq!(hub.react_toggle("", heart, "client-a"), None);
    }

    #[test]
    fn video_id_validation() {
        assert!(valid_video_id("dQw4w9WgXcQ"));
        assert!(valid_video_id("abc-DEF_123"));
        assert!(!valid_video_id("short"));
        assert!(!valid_video_id("dQw4w9WgXcQ!"));
        assert!(!valid_video_id(""));
    }

    #[test]
    fn room_icon_is_host_only_bounded_and_resettable() {
        let (shared, mut inboxes) = music_test_shared(&[("a", true, "a"), ("b", false, "b")]);
        let icon = "data:image/webp;base64,UklGRiIAAABXRUJQ";
        let set = |id: &str, value: &str| handle(&shared, id, Message::RoomIcon { icon: value.into() });
        set("b", icon);
        set("a", "https://example.org/icon");
        set("a", &format!("{icon}{}", "A".repeat(4096)));
        assert!(shared.hub.lock().unwrap().room_icon.is_empty());
        set("a", icon);
        for inbox in &mut inboxes {
            assert!(inbox.try_recv().unwrap().contains(icon));
        }
        set("a", "");
        assert!(shared.hub.lock().unwrap().room_icon.is_empty());
    }

    fn music_test_shared(
        peers: &[(&str, bool, &str)],
    ) -> (Shared, Vec<mpsc::Receiver<String>>) {
        let (_stop_tx, stop_rx) = watch::channel(false);
        // Leak the sender: the receiver must outlive the test without
        // `changed()` reporting closure (spawned timers never look).
        std::mem::forget(_stop_tx);
        let mut hub = Hub::new(None, None, None);
        let mut rxs = Vec::new();
        for (i, (id, admin, client_id)) in peers.iter().enumerate() {
            let (tx, rx) = mpsc::channel(OUTBOUND_QUEUE);
            rxs.push(rx);
            hub.peers.insert(
                id.to_string(),
                Peer {
                    info: PeerInfo {
                        id: id.to_string(),
                        name: format!("P{i}"),
                        channel: LOBBY.into(),
                        state: MediaState::default(),
                        avatar: None,
                        about: String::new(),
                        color: String::new(),
                        admin: *admin,
                        server_muted: false,
                        client_id: client_id.to_string(),
                    },
                    tx,
                    kick: Arc::new(Notify::new()),
                },
            );
        }
        (
            Shared {
                hub: Arc::new(Mutex::new(hub)),
                stop: stop_rx,
                id: "music-test".into(),
                failures: Arc::new(Mutex::new(HashMap::new())),
            },
            rxs,
        )
    }

    fn music_snapshot_of(shared: &Shared, channel: &str) -> MusicState {
        shared.hub.lock().unwrap().music_snapshot(channel)
    }

    #[tokio::test]
    async fn music_queue_auth_and_flow() {
        // admin = "a", plain author = "b", bystander = "c" (client c-3).
        let (shared, _rxs) = music_test_shared(&[
            ("a", true, "client-a"),
            ("b", false, "client-b"),
            ("c", false, "client-c"),
        ]);
        let enqueue = |video_id: &str, duration_sec: u64| Message::MusicEnqueue {
            video_id: video_id.into(),
            title: "Song".into(),
            duration_sec,
        };
        // Bad ids and zero duration are rejected.
        handle(&shared, "b", enqueue("bad", 200));
        handle(&shared, "b", enqueue("dQw4w9WgXcQ", 0));
        assert!(music_snapshot_of(&shared, LOBBY).current.is_none());

        // First enqueue starts playback; second waits in the queue.
        handle(&shared, "b", enqueue("dQw4w9WgXcQ", 3600));
        handle(&shared, "c", enqueue("abc-DEF_123", 3600));
        let snap = music_snapshot_of(&shared, LOBBY);
        assert_eq!(snap.status, "playing");
        assert_eq!(snap.current.unwrap().requested_by, "b");
        assert_eq!(snap.queue.len(), 1);
        assert_eq!(snap.queue[0].requested_by, "c");

        // A bystander can neither pause nor skip someone else's track.
        handle(
            &shared,
            "c",
            Message::MusicControl {
                action: "pause".into(),
                item_id: String::new(),
            },
        );
        handle(
            &shared,
            "c",
            Message::MusicControl {
                action: "skip".into(),
                item_id: String::new(),
            },
        );
        let snap = music_snapshot_of(&shared, LOBBY);
        assert_eq!(snap.status, "playing");
        assert_eq!(snap.current.unwrap().requested_by, "b");

        // A premature "advance" (local ended report) is ignored.
        handle(
            &shared,
            "a",
            Message::MusicControl {
                action: "advance".into(),
                item_id: String::new(),
            },
        );
        assert_eq!(
            music_snapshot_of(&shared, LOBBY).current.unwrap().video_id,
            "dQw4w9WgXcQ"
        );

        // The author can skip their own track; the next one starts.
        handle(
            &shared,
            "b",
            Message::MusicControl {
                action: "skip".into(),
                item_id: String::new(),
            },
        );
        let snap = music_snapshot_of(&shared, LOBBY);
        assert_eq!(snap.current.unwrap().requested_by, "c");
        assert!(snap.queue.is_empty());

        // Admin pause/resume; stop clears everything.
        handle(
            &shared,
            "a",
            Message::MusicControl {
                action: "pause".into(),
                item_id: String::new(),
            },
        );
        assert_eq!(music_snapshot_of(&shared, LOBBY).status, "paused");
        handle(
            &shared,
            "a",
            Message::MusicControl {
                action: "resume".into(),
                item_id: String::new(),
            },
        );
        assert_eq!(music_snapshot_of(&shared, LOBBY).status, "playing");
        handle(
            &shared,
            "a",
            Message::MusicControl {
                action: "stop".into(),
                item_id: String::new(),
            },
        );
        let snap = music_snapshot_of(&shared, LOBBY);
        assert_eq!(snap.status, "stopped");
        assert!(snap.current.is_none() && snap.queue.is_empty());
    }

    #[tokio::test]
    async fn music_timer_survives_queue_edits() {
        let (shared, _rxs) = music_test_shared(&[("a", true, "client-a"), ("b", false, "client-b")]);
        let play_seq_of = |shared: &Shared| {
            shared
                .hub
                .lock()
                .unwrap()
                .music
                .get(LOBBY)
                .map(|r| r.play_seq)
                .unwrap_or(0)
        };
        let enqueue = |video_id: &str| Message::MusicEnqueue {
            video_id: video_id.into(),
            title: "Song".into(),
            duration_sec: 3600,
        };
        handle(&shared, "b", enqueue("dQw4w9WgXcQ"));
        let ps = play_seq_of(&shared);
        assert!(ps > 0);
        // Enqueue-while-playing and remove-from-queue bump the state seq
        // but must NOT invalidate the running end-of-track timer.
        handle(&shared, "b", enqueue("abc-DEF_123"));
        assert_eq!(play_seq_of(&shared), ps);
        let queued_id = music_snapshot_of(&shared, LOBBY).queue[0].id.clone();
        handle(
            &shared,
            "a",
            Message::MusicControl {
                action: "remove".into(),
                item_id: queued_id,
            },
        );
        assert_eq!(play_seq_of(&shared), ps);
        // Skipping the current track does retime: play_seq moves.
        handle(
            &shared,
            "b",
            Message::MusicControl {
                action: "skip".into(),
                item_id: String::new(),
            },
        );
        assert_ne!(play_seq_of(&shared), ps);
    }

    #[test]
    fn music_author_survives_reconnect() {
        let item = MusicItem {
            id: "i1".into(),
            video_id: "dQw4w9WgXcQ".into(),
            title: "Song".into(),
            duration_sec: 10,
            requested_by: "old-session".into(),
            requested_by_client_id: "client-x".into(),
            requested_by_name: "X".into(),
            added_at: 0,
        };
        let peer = |id: &str, client_id: &str| PeerInfo {
            id: id.into(),
            name: "X".into(),
            channel: LOBBY.into(),
            state: MediaState::default(),
            avatar: None,
            about: String::new(),
            color: String::new(),
            admin: false,
            server_muted: false,
            client_id: client_id.into(),
        };
        assert!(music_is_author(&item, &peer("old-session", "client-x")));
        assert!(music_is_author(&item, &peer("new-session", "client-x")));
        assert!(!music_is_author(&item, &peer("new-session", "client-y")));
        assert!(!music_is_author(&item, &peer("new-session", "")));
    }

    #[test]
    fn sticker_image_validation() {
        assert_eq!(
            clean_sticker_image(Some("data:image/webp;base64,AAAA".into())).as_deref(),
            Some("data:image/webp;base64,AAAA")
        );
        assert_eq!(
            clean_sticker_image(Some("data:image/svg+xml;base64,AAAA".into())),
            None
        );
        let big = format!("data:image/png;base64,{}", "A".repeat(MAX_STICKER_IMAGE));
        assert_eq!(clean_sticker_image(Some(big)), None);
        let at_cap = format!(
            "data:image/png;base64,{}",
            "A".repeat(MAX_STICKER_IMAGE - "data:image/png;base64,".len())
        );
        assert_eq!(at_cap.len(), MAX_STICKER_IMAGE);
        assert!(clean_sticker_image(Some(at_cap)).is_some());
    }

    #[tokio::test]
    async fn sticker_packs_ownership_caps_and_chat() {
        // a = client-a ("P0"), b = client-b ("P1").
        let (shared, _rxs) = music_test_shared(&[
            ("a", false, "client-a"),
            ("b", false, "client-b"),
        ]);
        let sticker = |id: &str| StickerInfo {
            id: id.into(),
            name: id.into(),
            image: "data:image/webp;base64,AAAA".into(),
        };
        let upsert = |pack_id: &str,
                      pack_name: &str,
                      sticker: Option<StickerInfo>,
                      remove: &str,
                      replace: bool,
                      deleted: bool| {
            Message::StickerPackUpsert {
                pack_id: pack_id.into(),
                pack_name: pack_name.into(),
                sticker,
                remove_sticker_id: remove.into(),
                replace,
                deleted,
            }
        };
        let pack_of = |shared: &Shared, id: &str| {
            shared
                .hub
                .lock()
                .unwrap()
                .sticker_packs
                .get(id)
                .cloned()
        };

        // b publishes a pack with one sticker; the server stamps the owner.
        handle(
            &shared,
            "b",
            upsert(
                "pack-0001",
                "Коты",
                Some(sticker("sticker-01")),
                "",
                true,
                false,
            ),
        );
        let pack = pack_of(&shared, "pack-0001").expect("pack created");
        assert_eq!(pack.owner_client_id, "client-b");
        assert_eq!(pack.owner_name, "P1");
        assert_eq!(pack.stickers.len(), 1);

        // a cannot hijack b's pack, remove its stickers, or delete it.
        handle(
            &shared,
            "a",
            upsert(
                "pack-0001",
                "Чужой",
                Some(sticker("sticker-02")),
                "sticker-01",
                false,
                false,
            ),
        );
        handle(
            &shared,
            "a",
            upsert("pack-0001", "", None, "", false, true),
        );
        let pack = pack_of(&shared, "pack-0001").expect("pack survives hijack");
        assert_eq!(pack.name, "Коты");
        assert_eq!(pack.stickers.len(), 1);
        assert_eq!(pack.stickers[0].id, "sticker-01");

        // An invalid sticker image is dropped but the meta upsert stands.
        handle(
            &shared,
            "b",
            upsert(
                "pack-0001",
                "Коты",
                Some(StickerInfo {
                    id: "sticker-03".into(),
                    name: "x".into(),
                    image: "https://evil.example/a.png".into(),
                }),
                "",
                false,
                false,
            ),
        );
        assert_eq!(pack_of(&shared, "pack-0001").unwrap().stickers.len(), 1);

        // The owner can remove a sticker and delete the whole pack.
        handle(
            &shared,
            "b",
            upsert("pack-0001", "Коты", None, "sticker-01", false, false),
        );
        assert!(pack_of(&shared, "pack-0001").unwrap().stickers.is_empty());
        handle(&shared, "b", upsert("pack-0001", "", None, "", false, true));
        assert!(pack_of(&shared, "pack-0001").is_none());

        // Per-owner cap: b may own at most MAX_PACKS_PER_OWNER packs.
        for i in 0..(MAX_PACKS_PER_OWNER + 2) {
            handle(
                &shared,
                "b",
                upsert(&format!("pack-cap{i}"), "П", None, "", false, false),
            );
        }
        let owned = shared
            .hub
            .lock()
            .unwrap()
            .sticker_packs
            .values()
            .filter(|p| p.owner_client_id == "client-b")
            .count();
        assert_eq!(owned, MAX_PACKS_PER_OWNER);

        // A sticker-only chat message is relayed; an empty one is not.
        handle(
            &shared,
            "b",
            Message::SendChat {
                text: String::new(),
                sticker: Some(sticker("sticker-09")),
                reply: None,
            },
        );
        handle(
            &shared,
            "b",
            Message::SendChat {
                text: String::new(),
                sticker: None,
                reply: None,
            },
        );
    }
}
