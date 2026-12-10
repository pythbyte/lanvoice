use std::net::SocketAddr;

#[tokio::main]
async fn main() {
    let mut port: u16 = 7777;
    let mut password: Option<String> = None;
    let mut name: Option<String> = None;
    // Stable client_id of the designated admin (the operator's own
    // LanVoice profile id). Without it this bare server has no admin
    // at all — joining first never grants the role.
    let mut admin_client_id: Option<String> = None;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--port" => port = args.next().and_then(|v| v.parse().ok()).unwrap_or(7777),
            "--password" => password = args.next(),
            "--name" => name = args.next(),
            "--admin-client-id" => admin_client_id = args.next(),
            _ => {}
        }
    }
    let listener = server::bind(SocketAddr::from(([0, 0, 0, 0], port)))
        .await
        .expect("cannot bind port");
    println!("lanvoice-server listening on ws://0.0.0.0:{port}");
    let result = server::serve(listener, password, name, admin_client_id, async {
        let _ = tokio::signal::ctrl_c().await;
    })
    .await;
    if let Err(e) = result {
        eprintln!("server error: {e}");
    }
}
