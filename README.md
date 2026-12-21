<p align="center">
  <img src="app/assets/128x128.png" width="80" alt="">
</p>

<h1 align="center">LanVoice</h1>

<p align="center">
  <strong>English</strong> · <a href="README.ru.md">Русский</a> · <a href="README.zh.md">简体中文</a>
</p>

<p align="center">
  Voice and video chat for Windows 10 and 11.<br>
  Talk, share your screen, and send files over a local network or the internet.
</p>

<p align="center">
  <a href="https://github.com/pythbyte/lanvoice/releases/latest"><strong>Download LanVoice for Windows</strong></a>
</p>

## Start a conversation

Open the **Create** tab, name your room, and set an optional password. Click **Create and join**. LanVoice starts the room server on your computer, which acts as the host.

| Connection | Host | Guest |
| --- | --- | --- |
| Local network | If the guest cannot see the room, send them the address from **Invite a friend**. | In the **Join** tab, select a room marked **LAN** or enter an address such as `192.168.1.10:7777`. |
| Internet | Select **Invite a friend → Create a code**, then send the guest the code or link. | Paste the code or link into the **Join** tab and confirm. |

Join the same channel to talk. Click **Watch** above the chat to watch a screen share or camera stream.

The app is available in English, Russian, and Simplified Chinese. Pick a language on the welcome screen or change it later in **Settings → Appearance**.

## How connections work

![Two guests connect to the room server for chat. Voice and video travel between guests over WebRTC.](app/assets/connections.en.svg)

The **room server** manages channels and delivers chat messages. On a local network, guests connect to it over WebSocket. When a guest joins with a code, the signaling server helps them find the host and open a WebRTC DataChannel.

**Voice and video** travel directly between participants in the same channel over WebRTC. If the network blocks the direct connection, configure your own TURN server in **Settings → Network**.

WebRTC selects local UDP ports automatically by default. To limit the range, go to **Settings → Network → WebRTC UDP ports**, select **Set a custom range**, enter the first and last ports (1025–65535 inclusive), and click **Save**. Quit LanVoice from the system tray and start it again. To return to automatic selection, clear the checkbox, save, and restart. This setting leaves your router and firewall rules unchanged. If WebView2 does not support the restriction, LanVoice displays a warning and continues to select ports automatically.

> [!NOTE]
> When you join by address, chat traffic is unencrypted (`ws://`). Use a trusted network or a VPN. When you join with a code, other participants may see your IP address.

Enable **Local network only** in **Settings → Network** to disable STUN, TURN, and code-based access for new connections.

## Build from source

On Windows, you need Node.js 20, stable Rust, Visual Studio Build Tools with the C++ components, and the WebView2 Runtime.

```powershell
cd app
npm ci
npm run tauri dev      # Run the app in development mode
npm run tauri build    # Build the installer
```

<details>
<summary>Headless server and network services</summary>

For a permanent LAN room, run the [headless server](app/crates/server) on a computer that stays on. Run this command from the `app` directory.

```powershell
npm run server
```

The server listens on `7777/TCP` and answers discovery requests on `7778/UDP` by default. To set a password, use `npm run server -- --password "your-password"`.

To self-host the [signaling server](app/crates/signaling) and coturn, see [docker-compose.yml](app/docker-compose.yml) and [.env.example](app/.env.example).

</details>
