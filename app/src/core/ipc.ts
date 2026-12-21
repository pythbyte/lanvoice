import { invoke } from '@tauri-apps/api/core';
import type { PortRange, RtcPortSettings } from './rtcPorts';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { Envelope, FileOffer, Message } from './bindings';
import { createFrameReader, sendOverChannel } from './dcframe';
import { tr } from './i18n';

export interface TrayLabels {
  show: string;
  mic: string;
  sound: string;
  quit: string;
  unread: string;
  noticeTitle: string;
  noticeBody: string;
}

export interface FileProgress {
  id: string;
  received: number;
  total: number;
}

export interface FileDone {
  id: string;
  path: string;
}

export interface FileFailed {
  id: string;
  message: string;
}

export interface DownloadOutcome {
  status: 'done' | 'paused' | 'cancelled';
  path: string;
}

/** One YouTube video from the Rust-side search/resolve (`youtube.rs`). */
export interface YtVideo {
  video_id: string;
  title: string;
  channel: string;
  duration_sec: number;
  thumbnail: string;
}

/** A direct (googlevideo) audio stream for a video, resolved Rust-side
 * through public Piped/Invidious instances (`youtube.rs`). */
export interface YtAudioStream {
  url: string;
  mime_type: string;
  bitrate: number;
}

/** One local interface address a room guest can dial (the hosted server
 * binds 0.0.0.0, so every adapter — physical LAN, VPN, VLAN sub-interface
 * — answers). `name` is the OS adapter friendly name. */
export interface LocalInterfaceAddr {
  name: string;
  addr: string;
  /** Service/hypervisor adapters, APIPA and IPv6 rows: collapsed behind
   * the invite dialog's "show all interfaces" toggle by default. Absent
   * when talking to an older backend (treated as visible). */
  hidden?: boolean;
}

export interface DiscoveredServer {
  room_icon?: string;
  addr: string;
  name: string;
  password_protected: boolean;
  peers: number;
  /** Round-trip of the Rust scan's `GET /health` probe, in ms. Absent
   * when the payload predates the field. */
  ping_ms?: number | null;
  version: number;
  /** Per-process server instance id (empty for older servers): the same
   * server answering on several interface addresses shares one id. */
  instance_id: string;
}

interface NetMsgPayload {
  generation: number;
  text: string;
}

// Transport abstraction: normally messages ride the Rust WebSocket
// (invoke/listen), but a P2P DataChannel can take over both directions
// transparently — the controller cannot tell the difference.
type MsgCb = (env: Envelope, generation: number) => void;
type ClosedCb = (generation: number) => void;
const msgCallbacks = new Set<MsgCb>();
const closedCallbacks = new Set<ClosedCb>();
let rustListenersAttached = false;
let p2pDc: RTCDataChannel | null = null;
let p2pGeneration = 0;
let p2pControl: (text: string) => void = () => undefined;
export const P2P_CONTROL = '~h|';

export function setP2pControlHandler(handler: (text: string) => void): void {
  p2pControl = handler;
}

export function dropP2pTransport(): void {
  const dc = p2pDc;
  if (!dc) return;
  p2pDc = null;
  dc.onmessage = null;
  dc.onclose = null;
  dc.close();
  dispatchClosed(p2pGeneration);
}

function dispatchMessage(text: string, generation: number): void {
  let env: Envelope;
  try {
    env = JSON.parse(text) as Envelope;
  } catch {
    return;
  }
  for (const cb of msgCallbacks) cb(env, generation);
}

function dispatchClosed(generation: number): void {
  for (const cb of closedCallbacks) cb(generation);
}

function ensureRustListeners(): void {
  if (rustListenersAttached) return;
  rustListenersAttached = true;
  void listen<NetMsgPayload>('net-msg', (e) => dispatchMessage(e.payload.text, e.payload.generation));
  void listen<number>('net-closed', (e) => dispatchClosed(e.payload));
}

export function setP2pTransport(dc: RTCDataChannel, generation: number): void {
  p2pDc = dc;
  p2pGeneration = generation;
  const read = createFrameReader((text) => {
    if (p2pDc !== dc || generation !== p2pGeneration) return;
    if (text.startsWith(P2P_CONTROL)) p2pControl(text.slice(P2P_CONTROL.length));
    else dispatchMessage(text, generation);
  });
  dc.onmessage = (e) => read(e.data);
  dc.onclose = () => {
    if (p2pDc === dc) p2pDc = null;
    dispatchClosed(generation);
  };
}

export function clearP2pTransport(): void {
  const dc = p2pDc;
  p2pDc = null;
  try {
    dc?.close();
  } catch {
    // already closed
  }
}

const PROTOCOL_VERSION = 2;

export const ipc = {
  rtcPortSettings: () => invoke<RtcPortSettings>('rtc_port_settings'),
  setRtcPortRange: (range: PortRange | null) =>
    invoke<RtcPortSettings>('set_rtc_port_range', { range }),
  localIp: () => invoke<string>('local_ip'),
  /** All shareable local interface addresses (primary first, then
   * virtual/VPN/VLAN adapters); read fresh so adapters brought up after
   * hosting started still appear. Empty outside Tauri / on failure. */
  localIps: () => invoke<LocalInterfaceAddr[]>('local_ips'),
  /** Whether a `debug.key` file sits next to the executable (see core/debug.ts). */
  debugKeyPresent: () => invoke<boolean>('debug_key_present'),
  /** Installed Windows font families (GDI enumeration, fonts.rs);
   * empty on non-Windows / outside Tauri. */
  listFonts: () => invoke<string[]>('list_fonts'),
  scanLan: () => invoke<DiscoveredServer[]>('scan_lan'),
  hostStart: (
    port: number,
    password: string | null,
    name: string | null,
    clientId: string | null,
    channels: import('./bindings').ChannelInfo[] = [],
    icon = ''
  ) =>
    invoke<number>('host_start', { port, password, name, clientId, channels, icon }),
  hostStop: () => invoke<void>('host_stop'),
  connect: (
    addr: string,
    name: string,
    avatar: string | null,
    about: string,
    color: string,
    clientId: string,
    generation: number
  ) => invoke<void>('connect', { addr, name, avatar, about, color, clientId, generation }),
  disconnect: () => {
    if (p2pDc) clearP2pTransport();
    return invoke<void>('disconnect');
  },
  send: (msg: Message) => {
    const text = JSON.stringify({ v: PROTOCOL_VERSION, ...msg });
    if (p2pDc) {
      if (p2pDc.readyState !== 'open') {
        return Promise.reject(new Error(tr('P2P-канал закрыт')));
      }
      return sendOverChannel(p2pDc, text);
    }
    return invoke<void>('send', { msg: text });
  },
  shareFile: (path: string) => invoke<FileOffer>('share_file', { path }),
  shareFileP2p: (path: string) => invoke<FileOffer>('share_file_p2p', { path }),
  p2pShareSize: (id: string) => invoke<number>('p2p_share_size', { id }),
  p2pReadShare: (id: string, offset: number, len: number) =>
    invoke<ArrayBuffer>('p2p_read_share', { id, offset, len }),
  p2pBeginPart: (id: string) => invoke<number>('p2p_begin_part', { id }),
  p2pWritePart: (id: string, offset: number, data: Uint8Array) =>
    invoke<void>('p2p_write_part', data, { headers: { 'x-id': id, 'x-offset': String(offset) } }),
  p2pFinishPart: (id: string, name: string, hash: string, total: number) =>
    invoke<DownloadOutcome>('p2p_finish_part', { id, name, hash, total }),
  revokeFile: (id: string) => invoke<void>('revoke_file', { id }),
  downloadFile: (
    id: string,
    urls: string[],
    name: string,
    fingerprint: string,
    hash: string
  ) => invoke<DownloadOutcome>('download_file', { id, urls, name, fingerprint, hash }),
  pauseDownload: (id: string) => invoke<void>('pause_download', { id }),
  /** Built-in folder (Downloads/LanVoice), shown in Settings when the user
   * has not picked a custom download folder. */
  defaultDownloadDir: () => invoke<string>('default_download_dir'),
  /** Sync the persisted download folder to Rust; null = built-in default. */
  setDownloadDir: (dir: string | null) => invoke<void>('set_download_dir', { dir }),
  cancelDownload: (id: string) => invoke<void>('cancel_download', { id }),
  revealFile: (path: string) => invoke<void>('reveal_file', { path }),
  savePastedImage: (data: Uint8Array, ext: string) =>
    invoke<string>('save_pasted_image', data, { headers: { 'x-ext': ext } }),
  cacheImage: (path: string) => invoke<string>('cache_chat_image', { path }),
  pruneImageCache: (paths: string[]) => invoke<void>('prune_chat_image_cache', { paths }),
  clearImageCache: () => invoke<void>('clear_chat_image_cache'),
  /** YouTube search via the Rust side (page scrape; no API key, and the
   * WebView fetch would be CORS-blocked anyway). */
  ytSearch: (query: string) => invoke<YtVideo[]>('yt_search', { query }),
  /** Resolve a pasted YouTube link to its queue metadata. */
  ytResolve: (url: string) => invoke<YtVideo>('yt_resolve', { url }),
  /** Resolve the direct audio stream URL for a video id (the playback
   * path that bypasses the official player's embed restrictions). */
  ytAudioUrl: (videoId: string) => invoke<YtAudioStream>('yt_audio_url', { videoId }),
  /** Pre-download the yt-dlp extractor at app start (no-op when cached). */
  ytWarmup: () => invoke<void>('yt_warmup'),
  setTrayState: (
    muted: boolean,
    deafened: boolean,
    enabled: boolean,
    unreadCount: number,
    labels: TrayLabels
  ) => invoke<void>('set_tray_state', { muted, deafened, enabled, unread: unreadCount, labels }),
  setTrayIconColor: (accent: string) => invoke<void>('set_tray_icon_color', { accent }),
  // Overlay window control (Rust-side: positioning/click-through/no-activate
  // show — see src-tauri/src/overlay.rs). Size is logical px.
  overlayApply: (visible: boolean, clickThrough: boolean, position: string, width: number, height: number) =>
    invoke<void>('overlay_apply', { visible, clickThrough, position, width, height }),
  overlayResize: (position: string, width: number, height: number) =>
    invoke<void>('overlay_resize', { position, width, height }),
  setMouseHook: (enabled: boolean) => invoke<void>('set_mouse_hook', { enabled }),
  // Room code from a cold `lanvoice://join/…` launch, pulled once at init
  // (the `invite-link` event below covers arrivals while already running).
  takePendingInvite: () => invoke<string | null>('take_pending_invite'),

  // Messages and close events carry the session generation that produced
  // them, so events from a previous session can be ignored safely.
  onMessage: (cb: (env: Envelope, generation: number) => void): Promise<UnlistenFn> => {
    ensureRustListeners();
    msgCallbacks.add(cb);
    return Promise.resolve(() => {
      msgCallbacks.delete(cb);
    });
  },
  onClosed: (cb: (generation: number) => void): Promise<UnlistenFn> => {
    ensureRustListeners();
    closedCallbacks.add(cb);
    return Promise.resolve(() => {
      closedCallbacks.delete(cb);
    });
  },
  onFileProgress: (cb: (p: FileProgress) => void): Promise<UnlistenFn> =>
    listen<FileProgress>('file-progress', (e) => cb(e.payload)),
  onFileDone: (cb: (p: FileDone) => void): Promise<UnlistenFn> =>
    listen<FileDone>('file-done', (e) => cb(e.payload)),
  onFileError: (cb: (p: FileFailed) => void): Promise<UnlistenFn> =>
    listen<FileFailed>('file-error', (e) => cb(e.payload)),
  // Tray menu toggles are emitted by Rust; the actual mute/deafen state
  // lives here in the frontend, so the toggle is applied by the controller.
  onLanFound: (cb: (server: DiscoveredServer) => void): Promise<UnlistenFn> =>
    listen<DiscoveredServer>('lan-found', (e) => cb(e.payload)),
  onTrayToggle: (cb: (kind: 'mute' | 'deafen') => void): Promise<UnlistenFn> =>
    listen<string>('tray-toggle', (e) => {
      if (e.payload === 'mute' || e.payload === 'deafen') cb(e.payload);
    }),
  // Invite deep links forwarded by a second process (app already running).
  onInviteLink: (cb: (code: string) => void): Promise<UnlistenFn> =>
    listen<string>('invite-link', (e) => cb(e.payload))
};
