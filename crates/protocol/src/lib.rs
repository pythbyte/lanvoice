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
}

#[derive(Serialize, Deserialize, Clone, Debug, TS)]
#[ts(export)]
pub struct PeerInfo {
    pub id: String,
    pub name: String,
    pub channel: String,
    pub state: MediaState,
}

#[derive(Serialize, Deserialize, Clone, Debug, TS)]
#[ts(export)]
pub struct ChannelInfo {
    pub id: String,
    pub name: String,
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
    /// SHA-256 fingerprint (hex) of the peer's file-server TLS certificate.
    /// The URL is `https://…`; the downloader must pin this certificate.
    #[serde(default)]
    pub fingerprint: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, TS)]
#[ts(export)]
#[serde(tag = "type", content = "payload", rename_all = "snake_case")]
pub enum Message {
    Hello {
        name: String,
        password: Option<String>,
    },
    Welcome {
        id: String,
        channel: String,
        channels: Vec<ChannelInfo>,
        peers: Vec<PeerInfo>,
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
    },
    SendChat {
        text: String,
    },
    Chat {
        from: String,
        name: String,
        text: String,
        #[ts(type = "number")]
        ts: u64,
    },
    FileOffer {
        offer: FileOffer,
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
        serde_json::to_string(&env).unwrap_or_default()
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
        };
        let text = Envelope::encode(&msg);
        assert!(text.contains("\"type\":\"hello\""));
        assert!(text.contains("\"v\":1"));
        let back = Envelope::decode(&text).unwrap();
        assert!(matches!(back.msg, Message::Hello { .. }));
    }
}
