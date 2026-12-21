<p align="center">
  <img src="app/assets/128x128.png" width="80" alt="">
</p>

<h1 align="center">LanVoice</h1>

<p align="center">
  <a href="README.md">English</a> · <a href="README.ru.md">Русский</a> · <strong>简体中文</strong>
</p>

<p align="center">
  适用于 Windows 10 和 11 的语音和视频聊天工具。<br>
  通过局域网或互联网通话、共享屏幕和传输文件。
</p>

<p align="center">
  <a href="https://github.com/pythbyte/lanvoice/releases/latest"><strong>下载 Windows 版 LanVoice</strong></a>
</p>

## 开始聊天

打开**创建**标签页，输入房间名称，也可以设置密码。点击**创建并加入**。LanVoice 会在你的电脑上启动房间服务器，由你的电脑担任主机。

| 连接方式 | 房主 | 访客 |
| --- | --- | --- |
| 局域网 | 如果访客看不到房间，请将**邀请好友**窗口中的地址发给对方。 | 在**加入**标签页选择标有 **LAN** 的房间，或输入地址，例如 `192.168.1.10:7777`。 |
| 互联网 | 点击**邀请好友 → 创建代码**，然后将代码或链接发给访客。 | 在**加入**标签页粘贴代码或链接，然后确认加入。 |

加入同一个频道即可通话。点击聊天区上方的**观看**，即可观看屏幕共享或摄像头画面。

应用界面支持英语、俄语和简体中文。你可以在欢迎页面选择语言，也可以稍后在**设置 → 外观**中更改。

## 连接原理

![两位访客连接房间服务器进行文字聊天，语音和视频通过 WebRTC 在访客之间传输。](app/assets/connections.zh.svg)

**房间服务器**负责管理频道和转发聊天消息。在局域网内，访客通过 WebSocket 连接房间服务器。使用代码加入时，信令服务器会帮助访客找到主机，并与其建立 WebRTC 数据通道（DataChannel）。

同一频道的参与者通过 WebRTC 直接传输**语音和视频**。如果网络阻止直连，可以在**设置 → 网络**中配置自己的 TURN 服务器。

WebRTC 默认自动选择本地 UDP 端口。要限制范围，请在**设置 → 网络 → WebRTC UDP 端口**中勾选**手动设置端口范围**，输入起始和结束端口（1025 至 65535，含两端），然后点击**保存**。请从系统托盘菜单退出 LanVoice，再重新启动。要恢复自动选择，请取消勾选，保存并重新启动。此设置不会修改路由器或防火墙规则。如果 WebView2 不支持端口限制，LanVoice 会显示提示并继续自动选择端口。

> [!NOTE]
> 通过地址加入时，聊天消息通过未加密的连接（`ws://`）传输。请使用可信的网络或 VPN。通过代码加入时，其他参与者可能会看到你的 IP 地址。

在**设置 → 网络**中开启**仅局域网**后，新连接将停用 STUN、TURN 和通过代码加入的功能。

## 从源代码构建

在 Windows 上构建需要 Node.js 20、Rust 稳定版、包含 C++ 组件的 Visual Studio Build Tools，以及 WebView2 Runtime。

```powershell
cd app
npm ci
npm run tauri dev      # 以开发模式运行应用
npm run tauri build    # 构建安装程序
```

<details>
<summary>无界面服务器和网络服务</summary>

要创建常驻局域网房间，请在一台常开电脑上运行[无界面服务器](app/crates/server)。在 `app` 目录中运行以下命令。

```powershell
npm run server
```

服务器默认监听 `7777/TCP`，并通过 `7778/UDP` 响应局域网发现请求。要设置密码，请使用 `npm run server -- --password "你的密码"`。

如需自行部署[信令服务器](app/crates/signaling)和 coturn，请参阅 [docker-compose.yml](app/docker-compose.yml) 和 [.env.example](app/.env.example)。

</details>
