use std::net::SocketAddr;

use lanvoice_signaling::{app, new_state, spawn_cleaner, Config};

#[tokio::main]
async fn main() {
    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(8080);
    let state = new_state(Config::from_env());
    spawn_cleaner(state.clone());
    let listener = tokio::net::TcpListener::bind(("0.0.0.0", port))
        .await
        .expect("bind failed");
    println!("lanvoice-signaling listening on 0.0.0.0:{port}");
    axum::serve(
        listener,
        app(state).into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await
    .expect("server failed");
}
