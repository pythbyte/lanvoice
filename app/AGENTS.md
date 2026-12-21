# LanVoice — notes for AI agents

Voice, camera, screen sharing, and files over LAN/P2P. Tauri 2 + Rust (server/protocol/client glue) + WebRTC in WebView2, frontend Svelte 5 + TypeScript. The UI and most comments are in Russian; identifiers in the code are in English.

## Commands

```powershell
npm run check          # svelte-check (frontend types) — run after every UI/TS change
npm run build          # vite build
npm test               # vitest, including src/core/roomUi.test.ts
cargo test --workspace # all Rust tests (protocol, server, signaling, src-tauri)
npm run tauri dev      # full app launch
npm run bindings       # regenerate TS bindings (see "Protocol" below)
```

Frontend tests in `src/core/*.test.ts` cover pure logic, including room entry, draft keys, panel sizing and message length. Run `npm run check` and `npm run build` for Svelte components. Rust tests cover `crates/protocol`, `crates/server`, `crates/signaling` and `src-tauri`.

## File map: where to look

| Task | Where to look |
|---|---|
| Network messages, join/leave, reconnect, history, volumes, broadcasts | `src/core/controller.ts` — central hub: `handle()` (switch over `Message` types), `onWelcome`, `beginReconnect`, `toggleCamera/toggleScreen`, `sendChat/sendDirect/sendTyping`, `pollCallStats` (quality adaptation) |
| UI state (stores) | `src/core/state.ts` — `session/peers/local/chat/transfers/typingPeers/...` |
| Custom stores | `src/core/store.ts` — only `writable` (no `derived`!); in `.ts` — `.get()/.subscribe()`, in components — auto-subscription `$store` |
| Derived stage data (tiles, offers, stage visibility) | `src/core/stage.ts` — the list is recomputed via subscriptions to the source stores in `recomputeStage()` |
| WebRTC: peers, tracks, broadcasts, statistics | `src/core/rtc.ts` (`RtcManager`, `PeerLink`, roles `mic/cam/screen`, `setViewer/setCamViewer`, transceiver order audio,video,video,audio) |
| Audio: mix, mic gate, volumes, loopback subtraction | `src/core/audio.ts` (two AudioWorklets inside strings: `LvGate`, `LvLoopbackClean`) |
| Per-person volume/mute persisted across rooms | `src/core/peerAudio.ts` (localStorage `lanvoice.peerAudio.v1`, keyed by stable clientId); application/persisting in `src/core/controller.ts` (`toView`/`onWelcome`/`onPeerJoined`, `setVolume`/`setScreenVolume`/`setLocalMute`) |
| Device capture (mic/cam/screen) | `src/core/media.ts` (`acquireMic/acquireCamera/acquireScreen`) |
| Settings (persisted to localStorage) | `src/core/settings.ts` — ⚠️ a field is added in **three** places: the `Settings` interface, `defaults`, and explicit parsing in `load()`; otherwise the value is silently lost |
| Stage: layouts, windows, collisions | `src/ui/Stage.svelte` (modes), `src/ui/StageWindow.svelte` (free-window drag/resize), `src/ui/VideoTile.svelte` (tile), `src/ui/OfferCard.svelte` |
| Chat, feed, typing, search | `src/ui/Chat.svelte`; typing indicator — the `typingPeers` store in `state.ts`, logic in `controller.ts` (`sendTyping/onTyping`) |
| Channel stream offers | `src/ui/LiveOffers.svelte` reads `streamOffers` and calls `watchOffer` |
| Per-participant mixer | `src/ui/MixerDialog.svelte` calls `setVolume` and `setScreenVolume` separately |
| Control bar, broadcast button + broadcast settings popover, stage controls in the center | `src/ui/ControlBar.svelte`, `src/ui/StageControls.svelte` (broadcast settings are no longer in "Settings" — the "Broadcast" tab was removed) |
| Modal windows | `src/ui/Settings.svelte`, `InviteDialog.svelte`, `ThemeWelcome.svelte`, `FirstRunSetup.svelte`, `CloseDialog.svelte`, `LeaveDialog.svelte`, `UpdateNotice.svelte`, `StickerEditor.svelte` |
| Channel tree, connect screen, avatar/hotkey pickers | `src/ui/ChannelTree.svelte`, `src/ui/ConnectScreen.svelte`, `src/ui/AvatarPicker.svelte`, `src/ui/HotkeySettings.svelte` |
| Tile context menu (stop viewing/volume) | `src/ui/TileContextMenu.svelte` — shared component for all modes |
| Themes, UI scale | `src/theme/themes.ts`, `src/theme/theme.css`, `src/theme/chatPatterns.ts`; scale = CSS zoom in `src/main.ts` |
| Chat history per server | `src/core/history.ts` (IndexedDB `lanvoice-history`; localStorage is only a legacy migration source. Key via `historyKeyFor`: server addr, `shareAddr` when hosting, `p2p:<serverName>` for P2P rooms) |
| P2P/HTTPS files | `src/core/p2pfiles.ts`, `src-tauri/src/files.rs`; IPC wrapper — `src/core/ipc.ts` |
| LAN server discovery | `src/core/discovery.ts` + `crates/server` |
| P2P room codes, update notices | `src/core/signaling.ts`, `crates/signaling` (incl. `src/update.rs` — version check + pushed `update_available`) |
| Shared music queue (experimental) | `src/core/music.ts` (synchronized local playback from timing anchors), `src/ui/MusicPanel.svelte`, `src-tauri/src/youtube.rs` (search/resolve audio stream) |
| Participants overlay (main-window sync) | `src/core/overlay.ts` (snapshot → `overlay-state` event), `src/ui/Overlay.svelte` (separate always-on-top window), `src-tauri/src/overlay.rs` |
| Hotkeys | `src/core/hotkeys.ts`, mouse — `src-tauri/src/mouse.rs` |
| Tray, window, Rust client networking | `src-tauri/src/tray.rs`, `main.rs`, `net.rs`, `state.rs`; deep links `lanvoice://join/…` — `invite.rs`, TLS cert pinning for file downloads — `tls.rs` |
| Protocol (TS↔Rust contract) | `crates/protocol/src/lib.rs` — enum `Message`; server handler — `crates/server/src/lib.rs` (`handle`/`hub`) |
| Event sounds, notifications | `src/core/sounds.ts`, `src/core/notify.ts` |
| Localization (ru/en/zh) | `src/core/i18n.ts`, dictionaries `src/core/locales/en.ts` and `zh.ts`, language page — step 0 of `src/ui/FirstRunSetup.svelte`, selector — `Settings.svelte` ("Appearance") |

## Localization

- The Russian source text **is the key**: `tr('Открыть')`, `tr('{name} подключился', { name })`. Russian needs no dictionary; `en.ts`/`zh.ts` map the same keys to translations. A missing key falls back to the Russian text.
- `tr` is both a plain function (`.ts` files, event handlers; reads the active language at call time) and a store: in Svelte templates and component code write `$tr('...')` so the UI re-renders when the language changes. Never name a local variable `tr`.
- Placeholders are `{name}` and must be identical in every translation (the `i18n.test.ts` suite checks key parity, placeholders and that every literal `tr('...')` key exists in both dictionaries).
- Never concatenate translated fragments — put the whole sentence into one key with placeholders. Static data (labels in arrays/objects at module level, `themes.ts`, `screenPresets`, `permMeta`, hotkey rows) keeps the Russian literal and is translated at render: `$tr(item.label)`; the literal still has to be added to both dictionaries.
- Messages that arrive finished from Rust or the server (`Err(String)`, `reason`) are Russian and are translated at display time: `errorText()` and `$tr($session.error)` run them through `translateMessage()`, which also matches keys with `{placeholders}` as patterns. Add every new user-visible Rust/server string to both dictionaries using named placeholders (`{e}`, `{status}`). Code must not compare against translated text.
- The language lives in `settings.language` (`ru|en|zh`); `settings.ts` calls `setLocale()` on every change, the overlay window receives it in `OverlaySnapshot.language`, the tray menu/tooltip/notification texts are pushed to Rust with `set_tray_state` (`TrayLabels`). New profiles get the language from `navigator.languages`; existing profiles stay on `ru`.
- The invite landing page served by `crates/signaling` and the console output of the Rust crates are not localized.

## Data flow

```
Rust server (crates/server) ──ws──> src-tauri net ──> ipc.ts dispatch
  └─> controller.handle(env)  (queue + session generation)
        ├─> state.ts stores ──> Svelte components ($store)
        ├─> rtc.ts (WebRTC) ──> onTrack ──> engine.attach (audio) / peers.patch (video streams)
        └─> history.ts (chat persistence), ipc (Rust commands: files, tray, hosting)
```

Session generations (`sessionGeneration/activeGeneration` in the controller) discard late events from a dead session — this is critical for reconnect logic, do not simplify it.

Note: `ipc.ts` can also dispatch over a P2P DataChannel transport (`setP2pTransport`) instead of the Rust `net-msg` listener — both feed the same `controller.handle()` queue.

## Protocol: how to add messages

1. A variant in `Message` (`crates/protocol/src/lib.rs`); "optional" fields — with `#[serde(default)]`.
2. A handler in the server (`crates/server/src/lib.rs`): the server always fills in `from` itself, the client-supplied value is ignored. Pattern for point-to-point delivery — `Watch`/`Signal`, for a channel — `SendChat`.
3. Regenerate TS types with `npm run bindings` (just `cargo test -p protocol`): the tracked `.cargo/config.toml` already sets `TS_RS_EXPORT_DIR=src/core/bindings`, so no manual env variable is needed.

4. Client: a `case` in the controller's `handle()` + `post({type: ...})` for sending.
5. Compatibility: an unknown variant is ignored (the frame fails to decode), but an incompatible format change requires bumping `VERSION` in `crates/protocol` (currently 2) — the server replies "Неверная версия протокола". Ephemeral events (like `typing`) need not be persisted.
6. The room password never travels the network: for a password room the server sends `Challenge { nonce }` after the first `Hello`, and the client replies with a second `Hello` whose `proof` = hex(HMAC-SHA256(password, nonce)) (`password_proof` in `crates/server`, `passwordProof` in `src/core/safe.ts`; shared test vector).

## P2P host handover

- Only a graceful departure (matching plan + bye over the current DataChannel) commits migration. Never promote on ICE loss or a timeout alone. Closing the invitation cancels the plan, including public listing, while keeping existing connections.
- Guests can follow a handover. Becoming the new host is not optional: every guest is willing by default (`willingToHost()` in `signaling.ts`); the only opt-out is Settings → Network → «Только локальная сеть» (`localNetworkOnly`), which is rechecked before starting the embedded LAN server. Standby signaling is private until promotion.
- The new server seeds validated channels before Welcome, preserving UUIDs and discarding previous session owners. History retains its P2P key. New room code, no automatic restoration of video, music or file offers. LAN guests do not migrate.
- Chat image cache limits (500 files, 512 MiB, 30 days) are soft. Startup indexes each history in IndexedDB before pruning unreferenced files. Sticker blobs, references, image pins and eviction changes commit together per room. An absent pin entry means migration is pending.

## Stage — invariants and gotchas

- **Source of truth is `src/core/stage.ts`**, not components: `stageTiles`, `streamOffers` (with a `since` field — when the broadcast started), `stageVisible`. Chat and the stage read the same data.
- **The stage does not open on its own:** `stageVisible = there are live tiles OR the local user pressed "watch" (`watching/camWatching`)`. Offers by themselves do not open the stage — this is deliberate. Offer cards live inside an already-open stage and above the channel conversation.
- **The sender sends video only to "viewers"** (`watch`/`watchCam` → `RtcManager.setViewer/setCamViewer`). There can be no live preview of someone else's broadcast before subscribing.
- The window key for persistence is the **stable** `clientId:screen|cam` (`resolveClientId` logic in the controller; in stage — its own `stableKey` with a `peer-<sessionId>` fallback for old clients without a clientId). The runtime key `peerId:screen` changes between sessions — it is not suitable for storage.
- Free-mode window coordinates are **fractions of the canvas** (0..1); the offer card's position = the future window's position (same stableKey).
- Layout is persisted to `localStorage` under the key `lanvoice.stageLayout.v2` (fields: `mode` — default **focus**, `windows`, `snap`, `focusKey`). App reset (`resetAppToFirstRun` in `settings.ts`) wipes all `lanvoice.*` localStorage keys and clears the history IndexedDB (`clearAllHistory`).
- Free mode: drag/resize on Pointer Events + `setPointerCapture` on the gesture element; movement — `transform`, resize — direct inline styles, committed to the store on `pointerup`. ⚠️ **`<video>` loses playback when reparented to a different parent** — do not move DOM nodes inside a gesture.
- ⚠️ **Svelte style directives are diffed:** if you manually clear an inline style that Svelte considers unchanged (`style:width={win.w}` with the same `win.w`), it will not be restored — the window collapses. Therefore on `pointerup` the candidate rectangle is written to styles **explicitly**, not cleared.
- Collisions (only when snapping `snap` is enabled): move — swept axis-by-axis resolution from the last accepted position (the window stops against and slides along a neighbor, it does not teleport past it); resize — incremental clamping of each edge from the last accepted position, taking aspect-lock into account. Already-overlapping windows (legacy) are skipped in checks — they can be pulled apart.
- Placement of new windows (`ensureWindowPlacements`): candidates from the edges of existing windows; when space is short, size shrinks in steps (1/0.85/0.7/0.55/0.4); when fully occupied — minimal overlap. A collapsed window occupies only its title bar (34 px, `WINDOW_HEADER_H`).
- Fullscreen mode is **grid/focus only** (focus layout on the stage root). There is no fullscreen entry at all in free mode (`StageWindow` has no `onFullscreen` prop).
- Stage controls (mode switcher, snap, cinema toggle, exit) live in the center of the control bar (`StageControls.svelte` inside `ControlBar.svelte`), shown only while `stageVisible` — the stage canvas itself has no toolbar row/overlay, so free windows can use the full canvas height. (In fullscreen the control bar is outside the fullscreen element, so the controls are unreachable there, as before.) Without the stage, the profile (left) and right group act as animated `flex-grow`/`flex-basis` springs keeping the mic/cam/screen/mixer group clustered in the center; opening the stage transitions the springs to the always-mounted center slot (`flex-grow` 0→1, negative `margin-right` cancelling the extra container gap while closed — `display:none` there would snap the spread), the profile narrows to its 42px avatar box (name truncates, no `display:none` jump), and the mic group glides left as the controls fade in; closing reverses it. The mode switcher and the connect-screen tabs share the same sliding-pill pattern (`.seg::before` / `.tabs::before`, `--seg-i` / `--tab-i` custom property, 0.36s `--ease-spring`).
- The splitter in `Room.svelte` changes the chat width in stage mode. `chatPanelWidth` in `core/roomUi.ts` clamps the visible width after each resize, leaving 300 px for the stage and 280 px for chat. `lanvoice.chatPanelW` stores the preferred width. Double-click or Home resets it. In stage mode below 1020 CSS px the sidebar becomes a drawer. Cinema hides the sidebar and chat while keeping both mounted.
- Free windows lie in the stage's stacking context (`z-index: 0` on `.stage`): their z (bring-to-front counter, pinned +10000) must not break through above the app's modals (Settings backdrop is `z-index: 10`).
- Minimizing a remote window = unsubscribing (`watch: false`, saves mesh traffic); closing = unsubscribe + forget the placement.

## Audio — gotchas

- Engine playback keys: `peerId` (microphone) and `` `${peerId}:screen` `` (broadcast audio) — **volumes per key are independent**. `effective(key)`/`applyKey(key)` must look at the key itself, not the owner: `owner()` strips the `:screen` suffix and is used only for grouping when muting. Muting a person (`localMuted/forcedMuted`) applies **only to the microphone key**.
- Per-person `volume`/`screenVolume`/`localMuted` also persist by the peer's **stable clientId** (`src/core/peerAudio.ts`, localStorage `lanvoice.peerAudio.v1` — global, not per-server; entries at defaults 1/1/false are dropped, cap 512 LRU by `updatedAt`) and are re-applied on Welcome/join in any room (`storedPeerAudio`/`applyPeerAudio` in `controller.ts`; the engine stays session-id keyed). The reconnect snapshot (session-id keyed) still takes precedence on a returning Welcome — it is the only restore path for peers without a clientId (`''`, older clients), who never get a stored entry.
- UI: the volume slider on a camera tile is **not shown anywhere** (the camera has no audio of its own; a person's voice volume lives in their personal context menu). For screen tiles, volume is `setScreenVolume` (key `:screen`).
- Loopback-clean (`LvLoopbackClean` in `audio.ts`): subtracts the app's own mix from the broadcast's system capture. Telemetry — `console.debug('[loopback-clean]', ...)` every ~2 s (lag/corr/gains/RMS); fallback to the raw track is logged via `console.warn` in the controller. Acoustic echo through the sharer's microphone (speakers without headphones) is not covered by this mechanism — a separate path; `echoCancellation` is off by default.
- Worklet classes live as strings in `audio.ts`; they are tested by extracting the class in Node with `AudioWorkletProcessor/sampleRate` stubs (synthetic delays/external sound — a working way to verify the estimator without a call).

## Room icons

- The host can upload or clear a square WebP thumbnail in ConnectScreen or ChannelTree. RoomIconPicker uses core/roomIcon.ts and caps the complete data URL at 4096 bytes. The embedded server receives the initial icon through host_start and accepts RoomIcon updates only from its admin. Welcome and /health include room_icon. Keep the UDP discovery packet small.
- Public rooms include the same thumbnail in the signaling host/update metadata and GET /rooms. A server without this field still works with a flag or the app icon as the default (RoomMark fallback; clearing an icon returns to it). The standard default is not stored: RoomMark renders it live from theme vars (`--bg-bar` tile, `--accent` bars — the title-bar logo pairing, ≥3.6:1 in every theme), so it follows each viewer's theme. The picker also stores generated colored variants of that app icon (`defaultRoomIcons` in roomIcon.ts) — same WebP data-URL path, no protocol change. Handover keeps the existing room image.

## Chat

- `Chat.svelte` merges messages and transfers by timestamp. `LiveOffers.svelte` lists available streams by `since` above the channel feed. Offers disappear on subscription or when sharing ends. They have no effect on unread counts or message history.
- Typing: sending — `sendTyping` (throttled 2 s/context), receiving — `typingPeers` with keys `peerId` (channel) and `dm:peerId` (DM), TTL 4 s with timers in the controller; a message arriving from the author and their leaving clear the indicator.
- Own messages are recognized by the stable `clientId`, not only by session id (history survives reconnects).
- Select a channel or participant in `ChannelTree.svelte`. «Переписки» in the sidebar (chat header only while the sidebar is hidden) lists online peers across channels. Ctrl+K searches local history and people. The control bar opens the music queue. The header invite button opens `InviteDialog` for hosts and copies the join link or address for guests.
- Drafts and replies are scoped to the active conversation. LAN drafts use `lanvoice.chatDrafts.v2` with the room history key. P2P drafts and all quotes stay in component memory. A fresh welcome marks restored messages as already read via `historyLoading`.
- `ConnectScreen.svelte` accepts a code, join link or address. `recentRooms` keeps up to five successful guest connections in memory. Never store passwords in this list.
- New profiles default to `dark` («Классика»). The title bar switches reversible dark/light pairs in `src/theme/themes.ts`. Keep new color tokens registered and transitioned in theme.css.

## Stickers

- A sticker is a raster data URL riding inside the chat message itself (`Chat`/`Direct.sticker`, `StickerInfo` in `crates/protocol`): `text` may be empty, the image renders for everyone with no file transfer, and it persists in history (`ChatItem.sticker` in `state.ts`). Validation mirrors avatars (`safeSticker`/`MAX_STICKER_CHARS` in `safe.ts`, `clean_sticker`/`MAX_STICKER_IMAGE` in `crates/server`): one sticker per frame, image cap 6,000,000 chars (~4.5 MiB binary — sized so animated GIFs pass through untouched) inside the 8 MiB `MAX_WS_MESSAGE` frame budget both WS endpoints enforce. The frame cap is global (all message types); the flood guard is two per-peer buckets in `crates/server` — a message-count bucket (100/s, burst 200) plus a byte bucket for frames >64 KiB (64 MiB burst, 16 MiB/s refill, checked pre-decode), so the count bucket cannot be spent on max-size frames at 100/s. A whole-room publish fits one byte-bucket burst because the room cap bounds stored images at 48 Mi chars.
- **Packs are room-global and server-mirrored.** Local packs live in IndexedDB (`src/core/stickers.ts`, db `lanvoice-stickers`); publishing sends `StickerPackUpsert` deltas — one sticker per message, first delta with `replace: true` — to `Hub.sticker_packs` (keyed by pack id, owner stamped from the stable `client_id`; caps: 24 stickers/pack, 3 packs/owner, 64 packs, 128 stickers and 48 Mi chars of images room-wide). The server broadcasts `StickerPackUpdated` to everyone and replays all packs to a late joiner right behind `Welcome`, one sticker per frame, queued under the hub lock (order is safe: the controller's `handle()` queue is sequential, so the reset in `onWelcome` always lands before the replay deltas). Clients apply deltas in `onStickerPackUpdated` → `stickerPacks` store.
- Editor (`StickerEditor.svelte`): files/paste/drag-drop in, canvas re-encode out (≤512 px, WebP quality/size ladder down to 128px/q0.35 until the data URL fits the frame budget; animated GIFs under the image cap pass through untouched, bigger ones flatten to their first frame, captions flatten via `addCaptionToSticker`). "Published" is a content signature (`packSignature`), so any edit flips the badge to "needs republish" automatically. Picker (`StickerPicker.svelte`) shows local packs plus everyone else's published packs (deduped by pack id), sends into the current channel/DM scope.
- History stores sticker images once, content-addressed (`sticker:<sha256>` in `lanvoice-history`, items keep `ref:<sha256>`), with a global 64 Mi-char budget; oldest messages lose the image first (`planStickerStore` in `history.ts`).
- Older clients/servers: the new fields are serde-defaulted, so old peers ignore stickers (text still flows; a sticker-only send to an old server is silently dropped).

## Music (experimental)

- Shared YouTube queue with **synchronized local playback**: nothing is streamed over WebRTC. The server broadcasts `MusicState` (queue + timing anchors `started_at_ms`/`position_sec`/`server_now_ms`); every listening client plays the same audio locally via `HTMLAudioElement` and seeks to the expected position (`src/core/music.ts`). The audio URL is resolved Rust-side (`yt_audio_url` in `src-tauri/src/youtube.rs`, Piped/Invidious failover); one re-resolve on stream error.
- Gated by `experimentalFeaturesEnabled` = `developerMode && experimentalFeatures` (settings, defaults off): when disabled the panel is hidden and nothing plays or loads yt-dlp. Server caps: queue 100 items, 10 per peer, max duration 6 h (`MAX_MUSIC_*` in `crates/server`). Protocol: `MusicEnqueue`/`MusicControl`/`MusicState`, plus a `Welcome.music` snapshot for late joiners.

## Miscellaneous, easy to forget

- The WebView2 `getDisplayMedia` picker **cannot be eliminated** from JS (Chromium system UI; a source-id cannot be passed). Broadcast settings live in the popover above the broadcast button (`ControlBar.svelte`); from there — the system picker.
- The global `contextmenu` in the web is suppressed in `main.ts` (except in input fields) — attach custom menus via `oncontextmenu` with `preventDefault`.
- ⚠️ Both windows (main and overlay) share one CSS bundle, and `:global()` in Svelte is not scoped: the transparency rule in `Overlay.svelte` must be gated by the `overlay-window` class on `<html>` (set by `main.ts` only for the overlay window). Without the gate, `html,body,#app{background:transparent!important}` killed all per-theme `body` backgrounds in the main window (stage/connect screen showed a solid canvas color).
- z-index stack (root context): Settings backdrop 10, ThemeWelcome 40, ContextMenu/debug 50, InviteDialog 110, StickerEditor 115, ImageMessage/P2pDebug 120, FirstRunSetup 1000, TileContextMenu 100000 (inside the stage — limited by its stacking context).
- Shell is PowerShell: quote paths; `cargo` may wait on a file lock if `tauri dev` is running.
- Never hand-edit `dist/`.
- Verification: `npm run check` + `npm run build` + `npm test` (+ `cargo test --workspace` for Rust). A live two-client call is not covered by tests — track/volume logic is verified by reading code and simulating worklets.
