import { writable } from './store';
import type { ChannelInfo, MediaState, MusicState, ReplyInfo, StickerInfo, StickerPack } from './bindings';
import type { Devices } from './media';
import type { PeerStats, TrackStats } from './rtc';

export type Status = 'idle' | 'connecting' | 'online' | 'reconnecting';

export interface Session {
  status: Status;
  error: string | null;
  hosting: boolean;
  addr: string;
  shareAddr: string;
  /** Room code (XXXX-XXXX) this client joined by as a P2P guest; '' for
   * direct (IP) joins and for the host. Shown in the server block so a
   * participant can share the code they were invited with. */
  inviteCode: string;
  historyKey: string;
  serverName: string;
  roomIcon: string;
  /** Whether the current room requires a password (from Welcome). The
   * hosting client publishes this flag in its public listing. */
  passwordProtected: boolean;
  meId: string;
  meName: string;
  channel: string;
  admin: boolean;
  serverMuted: boolean;
  /** 1-based reconnect attempt number while `reconnecting`, else 0. */
  reconnectAttempt: number;
  /** Milliseconds until the next reconnect attempt, counted down live. */
  reconnectDelayMs: number;
}

/** Server names longer than this no longer fit the sidebar server block:
 * ChannelTree hides its name heading and TitleBar shows the full name
 * after "LanVoice" instead. */
export const LONG_SERVER_NAME_CHARS = 20;

export interface PeerView {
  /** Per-connection session id assigned by the server. */
  id: string;
  /** Stable client-generated identity (survives reconnects); '' for
   * older clients that do not send one. */
  clientId: string;
  name: string;
  channel: string;
  state: MediaState;
  avatar: string | null;
  about: string;
  admin: boolean;
  serverMuted: boolean;
  localMuted: boolean;
  speaking: boolean;
  volume: number;
  /** Separate gain for this peer's screen-share audio (engine key
   * `${id}:screen`), independent of their microphone volume above. */
  screenVolume: number;
  watching: boolean;
  camWatching: boolean;
  cam: MediaStream | null;
  screen: MediaStream | null;
  link: RTCPeerConnectionState | 'none';
}

export interface LocalView {
  muted: boolean;
  deafened: boolean;
  pttDown: boolean;
  speaking: boolean;
  micAvailable: boolean;
  cam: MediaStream | null;
  screen: MediaStream | null;
}

/** One emoji's reactor set on a chat message (stable client ids; the
 * session id stands in for clients without one). Persisted with the
 * item in history, so chips survive restarts on this client. */
export interface ReactionEntry {
  emoji: string;
  by: string[];
}

export interface ChatItem {
  id: string;
  /** Session id of the author at send time (stale after they rejoin). */
  from: string;
  /** Stable client identity of the author, when known — this is what
   * persisted history uses to find the avatar across sessions. */
  clientId?: string;
  /** Stable client identity of the DM counterpart (own DMs only). */
  toClientId?: string;
  name: string;
  text: string;
  ts: number;
  system: boolean;
  direct: boolean;
  /** Channel the message was sent in, captured at receipt (the server
   * only delivers channel chat to members of the sender's channel, so
   * the author's channel at that moment is the message's channel).
   * Undefined for DMs, system notices and legacy history written before
   * channel tagging — the chat UI treats those as lobby messages. */
  channel?: string;
  to: string;
  toName: string;
  reply?: ReplyInfo;
  /** Persisted image message (from a past file transfer): local path to
   * render inline, kept in per-server history across restarts. */
  image?: { path: string; name: string; size: number };
  /** Sticker message: the image travels inline as a data URL, so the
   * sticker renders for everyone (and survives in persisted history)
   * without any file transfer. `text` is empty for a sticker-only send. */
  sticker?: StickerInfo;
  /** Reaction chips under the message, maintained from the server's
   * `Reaction` toggle broadcasts (live-only server-side, like chat). */
  reactions?: ReactionEntry[];
}

export interface Transfer {
  id: string;
  name: string;
  size: number;
  from: string;
  /** Stable client identity of the sender, when known. */
  fromClientId?: string;
  fromName: string;
  to: string;
  toName: string;
  /** Channel a channel file was offered in (captured at receipt /
   * send time like `ChatItem.channel`); undefined for DM files. */
  channel?: string;
  direction: 'in' | 'out';
  /** Equivalent download addresses for the same offer (best guess first),
   * possibly including the `p2p:<id>` DataChannel marker. */
  urls: string[];
  fingerprint: string;
  /** SHA-256 hex of the contents. */
  hash: string;
  /** Copy of an outgoing image inside the app cache, used for the inline
   * preview so the asset scope never has to cover the user's folders. */
  preview?: string;
  status:
    | 'preparing'
    | 'offered'
    | 'queued'
    | 'downloading'
    | 'paused'
    | 'done'
    | 'error'
    | 'revoked'
    | 'cancelled'
    | 'declined';
  received: number;
  path: string;
  error: string;
  ts: number;
}

export const initialSession: Session = {
  status: 'idle',
  error: null,
  hosting: false,
  addr: '',
  shareAddr: '',
  inviteCode: '',
  historyKey: '',
  serverName: '',
  roomIcon: '',
  passwordProtected: false,
  meId: '',
  meName: '',
  channel: '',
  admin: false,
  serverMuted: false,
  reconnectAttempt: 0,
  reconnectDelayMs: 0
};

export const initialLocal: LocalView = {
  muted: false,
  deafened: false,
  pttDown: false,
  speaking: false,
  micAvailable: false,
  cam: null,
  screen: null
};

export const emptyTrackStats: TrackStats = {
  fps: null,
  width: null,
  height: null,
  bitrateKbps: null,
  lossPct: null,
  sentFps: null,
  sentFpsMax: null,
  sentBitrateKbps: null
};

/** Aggregate of our outbound side across viewers (worst RTT/loss, the
 * track numbers we are sending) plus the adaptive level in effect. */
export interface LocalStats {
  rttMs: number | null;
  lossPct: number | null;
  cam: TrackStats;
  screen: TrackStats;
  adaptLevel: number;
}

export const initialLocalStats: LocalStats = {
  rttMs: null,
  lossPct: null,
  cam: { ...emptyTrackStats },
  screen: { ...emptyTrackStats },
  adaptLevel: 0
};

// Successful guest connections for this app run only. Never store passwords.
export type RecentRoom = { name: string; address: string; online: boolean; protected: boolean; icon: string };
export const recentRooms = writable<RecentRoom[]>([]);
export const historyLoading = writable(false);
export const session = writable<Session>({ ...initialSession });
export const peers = writable<Record<string, PeerView>>({});
export const peerStats = writable<Record<string, PeerStats>>({});
export const presentedFps = writable<Record<string, number>>({});
export const localStats = writable<LocalStats>({ ...initialLocalStats });
export const channels = writable<ChannelInfo[]>([]);
/** Last-seen profile per stable client id for the current server, so
 * persisted messages from previous visits can render their author's
 * avatar even when that author is currently offline. */
export interface AuthorAvatar {
  name: string;
  avatar: string | null;
}
export const authorAvatars = writable<Record<string, AuthorAvatar>>({});
/** Update notice pushed by the signaling server when this client's
 * version is behind the operator-configured latest (see
 * crates/signaling/src/update.rs). Null = up to date / unknown. */
export interface AppUpdateInfo {
  latestVersion: string;
  minVersion: string;
  downloadUrl: string;
  force: boolean;
}
export const appUpdate = writable<AppUpdateInfo | null>(null);
export const local = writable<LocalView>({ ...initialLocal });
export const chat = writable<ChatItem[]>([]);
export const transfers = writable<Transfer[]>([]);
export const devices = writable<Devices>({ mics: [], speakers: [], cameras: [] });
export const meter = writable<{ db: number; open: boolean }>({ db: -100, open: false });
export const monitor = writable<boolean>(false);
export const capturing = writable<boolean>(false);
/** Messages/files that arrived while the window was inactive (unfocused,
 * minimized or hidden in the tray). Drives the chat badge, the window
 * title prefix and the tray tooltip; cleared when the window regains focus. */
export const unread = writable<number>(0);
export const dmTarget = writable<string | null>(null);
/** Which conversation the chat panel shows: the current channel, a DM
 * with `dmTarget`, or the shared-music queue panel. Reset to 'channel'
 * on a fresh join / leave; kept across reconnects. */
export type ChatView = 'channel' | 'dm' | 'music';
export const chatView = writable<ChatView>('channel');
/** Ephemeral typing indicators: key (`peerId` for channel, `dm:peerId`
 * for direct messages) -> expiry timestamp (ms). Entries are removed by
 * timer in the controller; the chat renders whoever is still unexpired. */
export const typingPeers = writable<Record<string, number>>({});
/** One-shot invite deep link (`lanvoice://join/<code>` from the browser):
 * the controller parks the code here and the connect screen consumes it
 * (switches to the by-code tab and joins). Nonce distinguishes repeats. */
export const pendingInvite = writable<{ code: string; nonce: number } | null>(null);
export const menu = writable<{ id: string; x: number; y: number } | null>(null);
/** Who is currently watching OUR broadcast, per kind: peer ids that sent
 * `watch` for our screen/camera (record peerId -> true). Maintained by
 * the controller from incoming watch messages and cleared when a viewer
 * leaves/unsubscribes, when our share (re)starts, and on session teardown.
 * stage.ts resolves these ids to names/avatars for the tiny viewer
 * thumbnails on the local tile; ids of peers that are gone are filtered
 * out there, so a stale id can never render. */
export const broadcastViewers = writable<{
  screen: Record<string, boolean>;
  cam: Record<string, boolean>;
}>({ screen: {}, cam: {} });
/** Authoritative playback state of the current channel's shared music
 * queue (from the server's `MusicState` broadcasts / Welcome snapshot);
 * null when no queue exists for this session. The local player in
 * `music.ts` mirrors it; the panel renders from it. */
export const musicState = writable<MusicState | null>(null);
/** Local subscription to the music playback ("Слушать" toggle). Playback
 * is synchronized-local, so this is a per-user opt-in (also the user
 * gesture autoplay policies need); reset on every session drop. */
export const musicListening = writable<boolean>(false);
/** Local player problem for the current item (e.g. embed blocked), shown
 * in the music panel. Cleared when the current item or `seq` changes. */
export const musicError = writable<string | null>(null);
/** Diagnostics of the local YouTube player (API load, readiness, playback
 * state code, volume/mute, last error) for the music panel's status line —
 * the panel's progress bar is computed from server anchors, so this is the
 * only place a silently-paused/blocked player becomes visible. */
export interface MusicPlayerDiag {
  api: string;
  ready: boolean;
  state: number | null;
  volume: number | null;
  muted: boolean | null;
  error: number | null;
}
export const musicPlayerDiag = writable<MusicPlayerDiag | null>(null);
/** Published sticker packs of the current room, mirrored from the
 * server's `StickerPackUpdated` deltas (replayed on join, one sticker per
 * frame). Includes our own published packs (echoed back); the picker
 * dedupes them against the local packs in `stickers.ts`. Reset on every
 * session drop — the next Welcome replays the room's packs. */
export const stickerPacks = writable<StickerPack[]>([]);
