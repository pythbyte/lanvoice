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
use protocol::{ChannelInfo, Envelope, MediaState, Message, PeerInfo, LOBBY};
use std::{
    collections::HashMap,
    future::Future,
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    net::TcpListener,
    sync::{mpsc, watch},
};

type Tx = mpsc::UnboundedSender<String>;

struct Peer {
    info: PeerInfo,
    tx: Tx,
}

struct Hub {
    peers: HashMap<String, Peer>,
    channels: Vec<ChannelInfo>,
    password: Option<String>,
}

#[derive(Clone)]
struct Shared {
    hub: Arc<Mutex<Hub>>,
    stop: watch::Receiver<bool>,
}

impl Hub {
    fn new(password: Option<String>) -> Self {
        let channel = |id: &str, name: &str| ChannelInfo {
            id: id.into(),
            name: name.into(),
        };
        Hub {
            peers: HashMap::new(),
            channels: vec![
                channel(LOBBY, "Лобби"),
                channel("games", "Игры"),
                channel("music", "Музыка"),
            ],
            password: password.filter(|p| !p.is_empty()),
        }
    }

    fn send_to(&self, id: &str, msg: &Message) {
        if let Some(peer) = self.peers.get(id) {
            let _ = peer.tx.send(Envelope::encode(msg));
        }
    }

    fn broadcast<F: Fn(&Peer) -> bool>(&self, msg: &Message, filter: F) {
        let text = Envelope::encode(msg);
        for peer in self.peers.values() {
            if filter(peer) {
                let _ = peer.tx.send(text.clone());
            }
        }
    }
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

pub async fn bind(addr: SocketAddr) -> std::io::Result<TcpListener> {
    TcpListener::bind(addr).await
}

pub async fn serve(
    listener: TcpListener,
    password: Option<String>,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> std::io::Result<()> {
    let (stop_tx, stop_rx) = watch::channel(false);
    let shared = Shared {
        hub: Arc::new(Mutex::new(Hub::new(password))),
        stop: stop_rx,
    };
    let app = Router::new()
        .route("/ws", get(ws_handler))
        .route("/health", get(|| async { "ok" }))
        .with_state(shared);
    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            shutdown.await;
            let _ = stop_tx.send(true);
        })
        .await
}

async fn ws_handler(ws: WebSocketUpgrade, State(shared): State<Shared>) -> impl IntoResponse {
    ws.on_upgrade(move |socket| session(socket, shared))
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
    let (name, password) = match hello {
        Ok(Some(Envelope {
            msg: Message::Hello { name, password },
            ..
        })) => (clean(&name, 32), password),
        _ => return,
    };

    let allowed = {
        let hub = shared.hub.lock().unwrap();
        match &hub.password {
            Some(expected) => password.as_ref() == Some(expected),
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

    let name = if name.is_empty() { "User".to_string() } else { name };
    let id = uuid::Uuid::new_v4().simple().to_string();
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();

    let welcome = {
        let mut hub = shared.hub.lock().unwrap();
        let info = PeerInfo {
            id: id.clone(),
            name,
            channel: LOBBY.into(),
            state: MediaState::default(),
        };
        let peers: Vec<PeerInfo> = hub.peers.values().map(|p| p.info.clone()).collect();
        hub.broadcast(&Message::PeerJoined { peer: info.clone() }, |_| true);
        hub.peers.insert(
            id.clone(),
            Peer {
                info,
                tx: tx.clone(),
            },
        );
        Message::Welcome {
            id: id.clone(),
            channel: LOBBY.into(),
            channels: hub.channels.clone(),
            peers,
        }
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
        while let Some(text) = rx.recv().await {
            if sink.send(Ws::Text(text)).await.is_err() {
                break;
            }
        }
        let _ = sink.close().await;
    });

    loop {
        tokio::select! {
            incoming = stream.next() => match incoming {
                Some(Ok(Ws::Text(text))) => {
                    if let Ok(envelope) = Envelope::decode(&text) {
                        handle(&shared, &id, envelope.msg);
                    }
                }
                Some(Ok(Ws::Close(_))) | Some(Err(_)) | None => break,
                _ => {}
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
    if hub.peers.remove(id).is_some() {
        hub.broadcast(&Message::PeerLeft { id: id.into() }, |_| true);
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
            if !name.is_empty() && hub.channels.len() < 64 {
                hub.channels.push(ChannelInfo {
                    id: uuid::Uuid::new_v4().simple().to_string(),
                    name,
                });
                let channels = hub.channels.clone();
                hub.broadcast(&Message::ChannelList { channels }, |_| true);
            }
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
        Message::Watch { to, watch, .. } => {
            let same = hub.peers.get(&to).map(|p| p.info.channel == me.channel);
            if same == Some(true) {
                hub.send_to(
                    &to,
                    &Message::Watch {
                        to: to.clone(),
                        from: id.into(),
                        watch,
                    },
                );
            }
        }
        Message::SendChat { text } => {
            let text = clean(&text, 2000);
            if !text.is_empty() {
                let chat = Message::Chat {
                    from: id.into(),
                    name: me.name.clone(),
                    text,
                    ts: now_ms(),
                };
                hub.broadcast(&chat, |p| p.info.channel == me.channel);
            }
        }
        Message::FileOffer { mut offer } => {
            offer.from = id.into();
            hub.broadcast(&Message::FileOffer { offer }, |p| {
                p.info.channel == me.channel && p.info.id != me.id
            });
        }
        _ => {}
    }
}
