use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

pub const VERSION: u8 = 1;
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
    pub url: String,
    /// Every equivalent download URL for this offer (same port, token and
    /// certificate on each of the sharer's interface addresses), best
    /// guess first. A multi-homed sharer (physical LAN + VPN/overlay +
    /// hotspot adapters) cannot know which of its addresses a given peer
    /// can route to — the host's primary LAN IP is unreachable for peers
    /// who joined over an overlay — so downloaders try each in order.
    /// `url` duplicates the first entry for older clients. Empty for
    /// offers from older builds.
    #[serde(default)]
    pub urls: Vec<String>,
    /// SHA-256 fingerprint (hex) of the peer's file-server TLS certificate.
    /// The URL is `https://…`; the downloader must pin this certificate.
    #[serde(default)]
    pub fingerprint: String,
    /// SHA-256 (hex) of the file contents, computed by the sharer. The
    /// downloader verifies the completed `.part` against it before it is
    /// renamed into place. Empty for offers from older builds.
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

#[derive(Serialize, Deserialize, Clone, Debug, TS)]
#[ts(export)]
#[serde(tag = "type", content = "payload", rename_all = "snake_case")]
pub enum Message {
    Hello {
        name: String,
        password: Option<String>,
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
        /// Whether the room requires a password (never the password
        /// itself). Lets a hosting client publish an accurate flag in
        /// the signaling server's public listing.
        #[serde(default)]
        password_protected: bool,
    },
    Denied {
        reason: String,
    },
    PeerJoined {
        peer: PeerInfo,
    },
    PeerUpdated {
        peer: PeerInfo,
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
        reply: Option<ReplyInfo>,
    },
    SendDirect {
        to: String,
        text: String,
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
        reply: Option<ReplyInfo>,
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
}

#[derive(Serialize, Deserialize, Clone, Debug, TS)]
#[ts(export)]
pub struct Envelope {
    pub v: u8,
    #[serde(flatten)]
    pub msg: Message,
}

impl Envelope {
    pub fn encode(msg: &Message) -> String {
        let env = Envelope {
            v: VERSION,
            msg: msg.clone(),
        };
        // All protocol types are JSON-safe by construction; fail loudly
        // instead of silently sending an empty frame.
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
            password: None,
            avatar: None,
            about: String::new(),
            color: String::new(),
            client_id: "client-1".into(),
        };
        let text = Envelope::encode(&msg);
        assert!(text.contains("\"type\":\"hello\""));
        assert!(text.contains("\"v\":1"));
        let back = Envelope::decode(&text).unwrap();
        assert!(matches!(back.msg, Message::Hello { .. }));
    }

    #[test]
    fn old_hello_still_decodes() {
        let text = r#"{"v":1,"type":"hello","payload":{"name":"a","password":null}}"#;
        let env = Envelope::decode(text).unwrap();
        assert!(matches!(env.msg, Message::Hello { .. }));
    }

    #[test]
    fn old_chat_without_id_or_reply_decodes() {
        let text = r#"{"v":1,"type":"chat","payload":{"from":"a","name":"A","text":"hi","ts":42}}"#;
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
        let text = r#"{"v":1,"type":"file_offer","payload":{"offer":{"id":"x","from":"","name":"f","size":1,"url":"u"}}}"#;
        let env = Envelope::decode(text).unwrap();
        assert!(matches!(env.msg, Message::FileOffer { to: None, .. }));
    }
}
