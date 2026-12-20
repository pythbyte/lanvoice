use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

pub const VERSION: u8 = 2;
pub const LOBBY: &str = "lobby";

#[derive(Serialize, Deserialize, Clone, Debug, Default, TS)]
#[ts(export)]
pub struct MediaState {
    pub muted: bool,
    pub deafened: bool,
    pub camera: bool,
    pub screen: bool,
    /// Effective screen-share height in px (0 = not sharing / unknown).
    /// Lets viewers badge the tile with the preset actually in effect,
    /// including adaptive step-downs. Older peers omit it.
    #[serde(default)]
    pub screen_height: u32,
    #[serde(default)]
    pub screen_fps: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug, TS)]
#[ts(export)]
pub struct PeerInfo {
    pub id: String,
    pub name: String,
    pub channel: String,
    pub state: MediaState,
    #[serde(default)]
    pub avatar: Option<String>,
    #[serde(default)]
    pub about: String,
    #[serde(default)]
    pub color: String,
    #[serde(default)]
    pub admin: bool,
    #[serde(default)]
    pub server_muted: bool,
    /// Stable client-generated identity (survives reconnects, unlike the
    /// per-connection `id`): lets other clients recognise the same author
    /// in persisted chat history and restore their avatar. Empty for
    /// older clients.
    #[serde(default)]
    pub client_id: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, TS)]
#[ts(export)]
pub struct ChannelInfo {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub owner: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, TS)]
#[ts(export)]
pub struct FileOffer {
    pub id: String,
    pub from: String,
    pub name: String,
    #[ts(type = "number")]
    pub size: u64,
    /// Every equivalent download URL for this offer (same port, token and
    /// certificate on each of the sharer's interface addresses), best
    /// guess first. A multi-homed sharer (physical LAN + VPN/overlay +
    /// hotspot adapters) cannot know which of its addresses a given peer
    /// can route to, so downloaders try each in order. May also carry the
    /// `p2p:<id>` marker for transfer over the DataChannel.
    #[serde(default)]
    pub urls: Vec<String>,
    /// SHA-256 fingerprint (hex) of the peer's file-server TLS certificate.
    /// The URL is `https://…`; the downloader must pin this certificate.
    #[serde(default)]
    pub fingerprint: String,
    /// SHA-256 (hex) of the file contents, computed by the sharer. The
    /// downloader verifies the completed `.part` against it before it is
    /// renamed into place.
    #[serde(default)]
    pub hash: String,
}

/// A quoted message another message replies to, carried by value.
#[derive(Serialize, Deserialize, Clone, Debug, TS)]
#[ts(export)]
pub struct ReplyInfo {
    pub id: String,
    pub from: String,
    pub name: String,
    pub text: String,
}

/// One sticker: a raster image carried inline as a data URL (validated
/// like an avatar, but with its own size cap — see the server). Stickers
/// travel inside chat messages and pack-sync deltas, one per WebSocket
/// frame (frames are size-capped; see `MAX_WS_MESSAGE` in the server).
#[derive(Serialize, Deserialize, Clone, Debug, TS)]
#[ts(export)]
pub struct StickerInfo {
    pub id: String,
    pub name: String,
    pub image: String,
}

/// A sticker pack as kept by the server and mirrored by clients: one
/// owner's published pack. Built up from `StickerPackUpsert` deltas (one
/// sticker per frame) and replayed to late joiners the same way, so no
/// single frame ever carries a whole pack.
#[derive(Serialize, Deserialize, Clone, Debug, TS)]
#[ts(export)]
pub struct StickerPack {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub owner_client_id: String,
    #[serde(default)]
    pub owner_name: String,
    #[serde(default)]
    pub stickers: Vec<StickerInfo>,
}

/// One queued YouTube item in a channel's shared music queue. The server
/// builds this from the enqueue snapshot plus its own record of who asked
/// (session id, stable client id and display name at enqueue time), so a
/// client can never pose as another requester. Playback itself is local
/// and synchronized (see `MusicState`): only the queue travels.
#[derive(Serialize, Deserialize, Clone, Debug, TS)]
#[ts(export)]
pub struct MusicItem {
    /// Server-issued id (uuid), stable for the item's life in the queue.
    pub id: String,
    /// YouTube video id (11 chars); the thumbnail is derived from it.
    pub video_id: String,
    pub title: String,
    /// Length in seconds as reported by the requester (search/resolve).
    #[ts(type = "number")]
    pub duration_sec: u64,
    /// Session id of the requester at enqueue time.
    pub requested_by: String,
    /// Stable client id of the requester (survives reconnects); '' if none.
    #[serde(default)]
    pub requested_by_client_id: String,
    pub requested_by_name: String,
    /// Enqueue time, server clock (epoch ms).
    #[ts(type = "number")]
    pub added_at: u64,
}

/// Authoritative per-channel music playback, broadcast to channel members
/// after every change and sent as a `Welcome` snapshot to late joiners.
/// `position_sec` is the playback position at `started_at_ms` (server
/// clock); while `status` is "playing" clients derive the expected
/// position as `position_sec + (serverNow - started_at_ms) / 1000` and
/// seek their local player to it. `seq` increments on every change and
/// invalidates stale end-of-track timers. `server_now_ms` at broadcast
/// time lets each client estimate its clock offset against the server.
#[derive(Serialize, Deserialize, Clone, Debug, Default, TS)]
#[ts(export)]
pub struct MusicState {
    /// Waiting items, in play order (the current item is not included).
    #[serde(default)]
    pub queue: Vec<MusicItem>,
    #[serde(default)]
    pub current: Option<MusicItem>,
    /// "playing" | "paused" | "stopped".
    #[serde(default)]
    pub status: String,
    #[ts(type = "number")]
    #[serde(default)]
    pub position_sec: f64,
    #[ts(type = "number")]
    #[serde(default)]
    pub started_at_ms: u64,
    #[ts(type = "number")]
    #[serde(default)]
    pub seq: u64,
    #[ts(type = "number")]
    #[serde(default)]
    pub server_now_ms: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug, TS)]
#[ts(export)]
#[serde(tag = "type", content = "payload", rename_all = "snake_case")]
pub enum Message {
    Hello {
        name: String,
        /// Hex HMAC-SHA256 of the server's `Challenge` nonce keyed with the
        /// room password. The password itself never travels on the wire.
        #[serde(default)]
        proof: Option<String>,
        #[serde(default)]
        avatar: Option<String>,
        #[serde(default)]
        about: String,
        #[serde(default)]
        color: String,
        /// Stable client identity (see PeerInfo.client_id).
        #[serde(default)]
        client_id: String,
    },
    Welcome {
        id: String,
        channel: String,
        channels: Vec<ChannelInfo>,
        peers: Vec<PeerInfo>,
        #[serde(default)]
        admin: bool,
        /// Human-readable room name set by whoever hosts the server.
        #[serde(default)]
        server_name: String,
        #[serde(default)]
        room_icon: String,
        /// Whether the room requires a password (never the password
        /// itself). Lets a hosting client publish an accurate flag in
        /// the signaling server's public listing.
        #[serde(default)]
        password_protected: bool,
        /// Snapshot of the landing channel's music queue/playback, so a
        /// late joiner starts from the server's position mid-track.
        /// Absent in older servers.
        #[serde(default)]
        music: Option<MusicState>,
    },
    Denied {
        reason: String,
    },
    /// Sent by a password-protected server after the first `Hello`: the
    /// client answers with a second `Hello` carrying `proof`.
    Challenge {
        nonce: String,
    },
    PeerJoined {
        peer: PeerInfo,
    },
    PeerUpdated {
        peer: PeerInfo,
    },
    /// Media-state-only change (mute, camera, screen). Avoids resending the
    /// whole profile, avatar included, on every toggle.
    PeerState {
        id: String,
        state: MediaState,
    },
    PeerLeft {
        id: String,
    },
    ChannelList {
        channels: Vec<ChannelInfo>,
    },
    JoinChannel {
        channel: String,
    },
    /// Host changes the room image. The server echoes accepted changes to everyone.
    RoomIcon {
        icon: String,
    },
    CreateChannel {
        name: String,
    },
    DeleteChannel {
        channel: String,
    },
    UpdateProfile {
        name: String,
        avatar: Option<String>,
        about: String,
        color: String,
        /// Stable client identity (see PeerInfo.client_id); servers keep
        /// the previously-seen value when this is empty.
        #[serde(default)]
        client_id: String,
    },
    ServerMute {
        target: String,
        muted: bool,
    },
    SetState {
        state: MediaState,
    },
    Signal {
        to: String,
        from: String,
        #[ts(type = "Record<string, unknown>")]
        data: Value,
    },
    Watch {
        to: String,
        from: String,
        watch: bool,
        /// Which gated track this refers to: "cam", or anything else
        /// (including omitted by older clients) meaning the screen share.
        #[serde(default)]
        media: String,
    },
    SendChat {
        text: String,
        /// A sticker message: `text` may be empty when a sticker is
        /// attached. Older clients omit it.
        #[serde(default)]
        sticker: Option<StickerInfo>,
        #[serde(default)]
        reply: Option<ReplyInfo>,
    },
    Chat {
        /// Server-assigned message id (stable across clients; enables
        /// replies to jump to the original).
        #[serde(default)]
        id: String,
        from: String,
        name: String,
        text: String,
        #[ts(type = "number")]
        ts: u64,
        #[serde(default)]
        sticker: Option<StickerInfo>,
        #[serde(default)]
        reply: Option<ReplyInfo>,
    },
    SendDirect {
        to: String,
        text: String,
        #[serde(default)]
        sticker: Option<StickerInfo>,
        #[serde(default)]
        reply: Option<ReplyInfo>,
    },
    Direct {
        #[serde(default)]
        id: String,
        from: String,
        to: String,
        name: String,
        text: String,
        #[ts(type = "number")]
        ts: u64,
        #[serde(default)]
        sticker: Option<StickerInfo>,
        #[serde(default)]
        reply: Option<ReplyInfo>,
    },
    /// Publish/edit one of the sender's own sticker packs, one sticker per
    /// message (a whole pack would blow the frame cap). The server
    /// stamps the owner from the session — the client-supplied identity is
    /// never trusted. `replace` clears the pack's stickers first (a fresh
    /// publish), `remove_sticker_id` drops one sticker, `deleted` removes
    /// the pack; `sticker: None` with neither is a meta-only upsert
    /// (create/rename).
    StickerPackUpsert {
        pack_id: String,
        pack_name: String,
        #[serde(default)]
        sticker: Option<StickerInfo>,
        #[serde(default)]
        remove_sticker_id: String,
        #[serde(default)]
        replace: bool,
        #[serde(default)]
        deleted: bool,
    },
    /// Server-authoritative sticker-pack delta, broadcast to everyone
    /// after every accepted upsert and replayed pack-by-pack to late
    /// joiners. Clients apply it incrementally to their pack store.
    StickerPackUpdated {
        pack_id: String,
        pack_name: String,
        owner_client_id: String,
        owner_name: String,
        #[serde(default)]
        sticker: Option<StickerInfo>,
        #[serde(default)]
        remove_sticker_id: String,
        #[serde(default)]
        deleted: bool,
    },
    FileOffer {
        offer: FileOffer,
        #[serde(default)]
        to: Option<String>,
    },
    /// The recipient declined a file offer (or cancelled before any byte
    /// was fetched). `to` is the sharer's peer id; the server rewrites
    /// `from`, mirroring `Signal`/`Watch`.
    FileOfferDeclined {
        id: String,
        to: String,
        from: String,
    },
    /// Toggle the sender's reaction on a chat message (by server-issued
    /// message id). `emoji` must be one of the server's allow-listed
    /// reactions; the same reaction again removes it. The server stamps
    /// the reactor's stable client id itself and broadcasts a `Reaction`
    /// to everyone (room-global, like sticker packs — a DM counterpart
    /// may sit in another channel). Like chat itself, reactions are
    /// live-only on the server: each client keeps them on its own
    /// persisted chat items.
    React {
        id: String,
        emoji: String,
    },
    /// Server-authoritative reaction toggle result: `added` is true when
    /// the reaction was just placed, false when it was withdrawn.
    Reaction {
        id: String,
        emoji: String,
        client_id: String,
        added: bool,
    },
    /// Ephemeral "is typing" notice for the chat composer. `to` is the
    /// DM counterpart's peer id, or empty for channel typing; the server
    /// rewrites `from` and forwards to the channel (or that peer). Never
    /// persisted; clients expire it after a few seconds.
    Typing {
        #[serde(default)]
        to: String,
        #[serde(default)]
        from: String,
    },
    /// Append a video to the sender's channel music queue. The server
    /// stamps the requester itself (the client-supplied snapshot carries
    /// no identity) and starts playback immediately if the channel is idle.
    MusicEnqueue {
        video_id: String,
        title: String,
        #[ts(type = "number")]
        #[serde(default)]
        duration_sec: u64,
    },
    /// Control the sender's channel music playback. `action` is one of
    /// "skip" | "pause" | "resume" | "stop" | "clear" | "remove" |
    /// "advance" (local end-of-track report; the server only honours it
    /// near the expected end). `item_id` names a queue item for "remove"
    /// (or the current item for "advance"); empty otherwise. The server
    /// authorizes by admin flag / item authorship — never by the claim.
    MusicControl {
        action: String,
        #[serde(default)]
        item_id: String,
    },
    /// Authoritative music state for the recipient's channel; broadcast
    /// after every change, sent on join and inside `Welcome`.
    MusicState {
        state: MusicState,
    },
}

#[derive(Serialize, Deserialize, Clone, Debug, TS)]
#[ts(export)]
pub struct Envelope {
    pub v: u8,
    #[serde(flatten)]
    pub msg: Message,
}

#[derive(Serialize)]
struct EnvelopeRef<'a> {
    v: u8,
    #[serde(flatten)]
    msg: &'a Message,
}

impl Envelope {
    pub fn encode(msg: &Message) -> String {
        let env = EnvelopeRef { v: VERSION, msg };
        serde_json::to_string(&env).expect("envelope serialization must not fail")
    }

    pub fn decode(text: &str) -> Result<Envelope, serde_json::Error> {
        serde_json::from_str(text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip() {
        let msg = Message::Hello {
            name: "a".into(),
            proof: None,
            avatar: None,
            about: String::new(),
            color: String::new(),
            client_id: "client-1".into(),
        };
        let text = Envelope::encode(&msg);
        assert!(text.contains("\"type\":\"hello\""));
        assert!(text.contains("\"v\":2"));
        let back = Envelope::decode(&text).unwrap();
        assert!(matches!(back.msg, Message::Hello { .. }));
    }

    #[test]
    fn minimal_hello_decodes() {
        let text = r#"{"v":2,"type":"hello","payload":{"name":"a"}}"#;
        let env = Envelope::decode(text).unwrap();
        assert!(matches!(env.msg, Message::Hello { .. }));
    }

    #[test]
    fn chat_without_id_or_reply_decodes() {
        let text = r#"{"v":2,"type":"chat","payload":{"from":"a","name":"A","text":"hi","ts":42}}"#;
        let env = Envelope::decode(text).unwrap();
        match env.msg {
            Message::Chat { id, reply, .. } => {
                assert!(id.is_empty());
                assert!(reply.is_none());
            }
            other => panic!("expected chat, got {other:?}"),
        }
    }

    #[test]
    fn file_offer_without_target_decodes() {
        let text = r#"{"v":2,"type":"file_offer","payload":{"offer":{"id":"x","from":"","name":"f","size":1}}}"#;
        let env = Envelope::decode(text).unwrap();
        assert!(matches!(env.msg, Message::FileOffer { to: None, .. }));
    }

    #[test]
    fn reaction_messages_roundtrip() {
        let react = Message::React {
            id: "msg-1".into(),
            emoji: "\u{2764}\u{fe0f}".into(),
        };
        let text = Envelope::encode(&react);
        assert!(text.contains("\"type\":\"react\""));
        let back = Envelope::decode(&text).unwrap();
        assert!(matches!(back.msg, Message::React { .. }));

        let reaction = Message::Reaction {
            id: "msg-1".into(),
            emoji: "\u{2764}\u{fe0f}".into(),
            client_id: "client-1".into(),
            added: true,
        };
        let text = Envelope::encode(&reaction);
        assert!(text.contains("\"type\":\"reaction\""));
        assert!(text.contains("\"added\":true"));
        let back = Envelope::decode(&text).unwrap();
        match back.msg {
            Message::Reaction { client_id, added, .. } => {
                assert_eq!(client_id, "client-1");
                assert!(added);
            }
            other => panic!("expected reaction, got {other:?}"),
        }
    }

    #[test]
    fn welcome_without_music_still_decodes() {
        // Older servers do not send the music snapshot.
        let text = r#"{"v":1,"type":"welcome","payload":{"id":"a","channel":"lobby","channels":[],"peers":[]}}"#;
        let env = Envelope::decode(text).unwrap();
        match env.msg {
            Message::Welcome { music, .. } => assert!(music.is_none()),
            other => panic!("expected welcome, got {other:?}"),
        }
    }

    #[test]
    fn music_messages_roundtrip() {
        let enqueue = Message::MusicEnqueue {
            video_id: "dQw4w9WgXcQ".into(),
            title: "Song".into(),
            duration_sec: 213,
        };
        let text = Envelope::encode(&enqueue);
        assert!(text.contains("\"type\":\"music_enqueue\""));
        assert!(matches!(
            Envelope::decode(&text).unwrap().msg,
            Message::MusicEnqueue { duration_sec: 213, .. }
        ));

        let state = Message::MusicState {
            state: MusicState {
                queue: vec![],
                current: None,
                status: "stopped".into(),
                position_sec: 0.0,
                started_at_ms: 0,
                seq: 3,
                server_now_ms: 42,
            },
        };
        let text = Envelope::encode(&state);
        assert!(text.contains("\"type\":\"music_state\""));
        match Envelope::decode(&text).unwrap().msg {
            Message::MusicState { state } => assert_eq!(state.seq, 3),
            other => panic!("expected music_state, got {other:?}"),
        }
    }

    #[test]
    fn sticker_chat_and_pack_deltas_roundtrip() {
        let sticker = StickerInfo {
            id: "sticker-1".into(),
            name: "кот".into(),
            image: "data:image/webp;base64,AAAA".into(),
        };
        let chat = Message::Chat {
            id: "m1".into(),
            from: "p".into(),
            name: "A".into(),
            text: String::new(),
            ts: 42,
            sticker: Some(sticker.clone()),
            reply: None,
        };
        let text = Envelope::encode(&chat);
        assert!(text.contains("\"type\":\"chat\""));
        match Envelope::decode(&text).unwrap().msg {
            Message::Chat { sticker, text, .. } => {
                assert_eq!(sticker.map(|s| s.id), Some("sticker-1".into()));
                assert!(text.is_empty());
            }
            other => panic!("expected chat, got {other:?}"),
        }

        let upsert = Message::StickerPackUpsert {
            pack_id: "pack-1".into(),
            pack_name: "Мой пак".into(),
            sticker: Some(sticker),
            remove_sticker_id: String::new(),
            replace: true,
            deleted: false,
        };
        let text = Envelope::encode(&upsert);
        assert!(text.contains("\"type\":\"sticker_pack_upsert\""));
        assert!(matches!(
            Envelope::decode(&text).unwrap().msg,
            Message::StickerPackUpsert { replace: true, .. }
        ));

        let updated = Message::StickerPackUpdated {
            pack_id: "pack-1".into(),
            pack_name: "Мой пак".into(),
            owner_client_id: "client-1".into(),
            owner_name: "A".into(),
            sticker: None,
            remove_sticker_id: String::new(),
            deleted: true,
        };
        let text = Envelope::encode(&updated);
        assert!(text.contains("\"type\":\"sticker_pack_updated\""));
        match Envelope::decode(&text).unwrap().msg {
            Message::StickerPackUpdated { deleted, .. } => assert!(deleted),
            other => panic!("expected sticker_pack_updated, got {other:?}"),
        }
    }

    #[test]
    fn encode_matches_envelope_serialization() {
        let msg = Message::PeerState {
            id: "p".into(),
            state: MediaState::default(),
        };
        let direct = Envelope::encode(&msg);
        let via_struct = serde_json::to_string(&Envelope {
            v: VERSION,
            msg: msg.clone(),
        })
        .unwrap();
        assert_eq!(direct, via_struct);
    }

    #[test]
    fn challenge_roundtrip() {
        let text = Envelope::encode(&Message::Challenge {
            nonce: "abc".into(),
        });
        match Envelope::decode(&text).unwrap().msg {
            Message::Challenge { nonce } => assert_eq!(nonce, "abc"),
            other => panic!("expected challenge, got {other:?}"),
        }
    }
}
