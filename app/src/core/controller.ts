import { exit } from '@tauri-apps/api/app';
import { isTauri } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { openPath, openUrl } from '@tauri-apps/plugin-opener';
import type { Envelope, FileOffer, MediaState, Message, PeerInfo, ReplyInfo, StickerInfo } from './bindings';
import { AudioEngine, type GateConfig, type Meter } from './audio';
import { applyBindings, clearBindings, formatCombo, type Binding } from './hotkeys';
import { ipc, setP2pTransport, type DownloadOutcome } from './ipc';
import {
  acquireCamera,
  acquireMic,
  acquireScreen,
  isOwnAudioRestricted,
  applyScreenQuality,
  errorText,
  listDevices,
  requestCameraPermission,
  requestMicPermission,
  stopStream
} from './media';
import {
  compactStoredHistories,
  historyKeyFor,
  loadAuthors,
  loadHistory,
  saveAuthors,
  saveHistory,
  type StoredAuthor
} from './history';
import { getPeerAudioPrefs, rememberPeerAudioPrefs } from './peerAudio';
import {
  applyMusicState,
  setMusicHandlers,
  setMusicListening as engineSetListening,
  setMusicPlayerVolume,
  stopMusicLocal
} from './music';
import {
  announceGuestReady,
  announceHostLeaving,
  closeAllHosting,
  getActiveP2pChannel,
  getActiveRoomCode,
  joinRoom,
  leaveP2pGuest,
  normalizeRoomCode,
  promoteStandby,
  publishRoomIcon,
  releaseGuestLink,
  takeSuccession,
  type Succession
} from './signaling';
import { safeRoomIcon } from './roomIcon';
import { isPlausibleFileUrl, passwordProof, safeAvatar, safeSticker } from './safe';
import { loadLocalStickerPacks, localStickerPacks, type LocalStickerPack } from './stickers';
import {
  attachFileChannel,
  cancelP2pDownload,
  isP2pDownload,
  p2pDownload,
  pauseP2pDownload
} from './p2pfiles';
import { debugKeyPresent } from './debug';
import { ensureNotificationPermission, showDesktopNotification } from './notify';
import { playSound, setLocalSoundsSuppressed, unlockSounds } from './sounds';
import {
  CAMERA_BITRATE,
  RtcManager,
  type PeerStats,
  type Role,
  type SignalData,
  type TrackStats
} from './rtc';
import {
  ADAPT_MAX_LEVEL,
  experimentalFeaturesEnabled,
  resolveScreenQuality,
  settings,
  type ScreenQuality,
  type Settings
} from './settings';
import {
  authorAvatars,
  broadcastViewers,
  capturing,
  channels,
  chat,
  chatView,
  devices,
  dmTarget,
  historyLoading,
  recentRooms,
  initialLocal,
  initialLocalStats,
  initialSession,
  local,
  localStats,
  menu,
  meter,
  monitor,
  musicError,
  musicListening,
  musicState,
  peerStats,
  peers,
  pendingInvite,
  session,
  stickerPacks,
  transfers,
  typingPeers,
  unread,
  type ChatItem,
  type PeerView,
  type Transfer
} from './state';
import { locale, tr } from './i18n';

type Payload<T extends Message['type']> = Extract<Message, { type: T }>['payload'];

// ~-42 dBFS on, ~-50 dBFS off: aligned with the sender-side voice gate
// (-45 dB default), so quiet speech the gate lets through also lights
// the ring on receivers (the old 0.02 ≈ -34 dB missed quiet talkers).
const SPEAK_THRESHOLD = 0.008;
const SPEAK_OFF_THRESHOLD = 0.003;
const DEFAULT_PORT = 7777;
/** Backoff between reconnect attempts; the last value repeats indefinitely. */
const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000];
/** A reconnect attempt that produced no Welcome within this window failed. */
const RECONNECT_WELCOME_TIMEOUT_MS = 10_000;
const MIGRATION_DELAYS_MS = [1_000, 2_000, 3_000, 5_000, 5_000, 5_000];

interface ConnectParams {
  addr: string;
  name: string;
  password: string;
  host: boolean;
  port: number;
  channels?: import('./bindings').ChannelInfo[];
  serverName: string;
  roomIcon?: string;
}

interface PeerPrefs {
  volume: number;
  screenVolume: number;
  localMuted: boolean;
}

let engine: AudioEngine | null = null;
let rtc: RtcManager | null = null;
let micStream: MediaStream | null = null;
let camStream: MediaStream | null = null;
let screenStream: MediaStream | null = null;
let screenOwnAudioRestricted = false;
let queue: Promise<void> = Promise.resolve();
let started = false;
let ticker: number | undefined;
let counter = 0;
let micTesting = false;
// Session generations: every connect attempt gets a fresh generation and
// every network event is tagged with the generation that produced it.
// Events from an older generation (late close, queued messages) are dropped.
let sessionGeneration = 0;
let activeGeneration = 0;
// Serializes camera/screen/mic operations so rapid toggles cannot acquire
// overlapping streams.
let mediaQueue: Promise<void> = Promise.resolve();
// Call-stats polling and per-peer adaptive quality (see pollCallStats).
let statsTicker: number | undefined;
let statsPolling = false;
/** Adaptation state per peer we send media to: each viewer's level reacts
 * only to their own link stats, so one bad connection no longer degrades
 * the stream for everyone (the old global level did exactly that). */
interface PeerAdaptState {
  level: number;
  badStreak: number;
  goodStreak: number;
  /** When this peer first showed up as a viewer in the stats; polls inside
   * the grace window are ignored (see evaluatePeerAdaptation). */
  watchedAt: number;
}
const peerAdapt = new Map<string, PeerAdaptState>();
const ADAPT_GRACE_MS = 6_000;
/** Last-known ping per peer, for DISPLAY only (see mergeHeldPing): polls
 * run every 2 s and a single poll can come back without any RTT sample
 * (Chromium omits currentRoundTripTime on some polls/routes, or one
 * peer's getStats hiccups) — without a holdout the channel badge blinked
 * out on stable links. A peer that actually leaves/drops is removed
 * immediately (dropLink / stopRoomMedia); the TTL only bounds how long a
 * genuinely sample-less link keeps showing its last measured ping. */
const lastPingMs = new Map<string, { ms: number; at: number }>();
const PING_HOLD_MS = 60_000;
// Reconnect state: parameters of the last manual connect, kept so an
// established session can be re-opened verbatim after a network drop. The
// token cancels the retry loop (manual leave, Denied, or a fresh connect);
// the waiter lets an in-flight attempt learn about its Welcome/close.
let lastConnectParams: ConnectParams | null = null;
let reconnectToken = 0;
let attemptWaiter: { generation: number; settle: (welcomed: boolean) => void } | null = null;
/** Generation whose Welcome was already handled. Generations only ever
 * increase, so a stale latch can never match a later attempt; it covers
 * a Welcome that lands before waitForWelcome() runs (fast loopback). */
let welcomedGeneration = 0;
// Snapshot taken when a session drops, consumed by the next Welcome to
// restore channel, per-peer volume/mute, and chat history.
let restoringSession = false;
let restoreChannelId = '';
let peerPrefsSnapshot = new Map<string, PeerPrefs>();

function settleAttempt(welcomed: boolean, generation?: number): void {
  const waiter = attemptWaiter;
  if (!waiter) return;
  // A cleanup for a superseded attempt must not settle a newer attempt's waiter.
  if (generation !== undefined && waiter.generation !== generation) return;
  attemptWaiter = null;
  waiter.settle(welcomed);
}

function cancelReconnect(): void {
  reconnectToken += 1;
  settleAttempt(false);
}

function clearRestoreState(): void {
  restoringSession = false;
  restoreChannelId = '';
  peerPrefsSnapshot = new Map();
}

function serializeMedia<T>(op: () => Promise<T>): Promise<T> {
  const run = mediaQueue.then(op);
  mediaQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function normalizeFingerprint(value: string): string {
  return value.replace(/[\s:_-]/g, '').toLowerCase();
}

function ensureEngine(): AudioEngine {
  if (!engine) {
    engine = new AudioEngine();
    engine.onMeter(handleMeter);
  }
  return engine;
}

function handleMeter(m: Meter): void {
  meter.set(m);
  if (m.open !== local.get().speaking) local.update((l) => ({ ...l, speaking: m.open }));
}

function uid(): string {
  counter += 1;
  return `${Date.now().toString(36)}-${counter}`;
}

function post(msg: Message): Promise<boolean> {
  return ipc.send(msg)
    .then(() => true)
    .catch((e) => {
      console.error('send failed', e);
      return false;
    });
}

/** The window counts as "seen" only when focused and not hidden (tray,
 * minimized). Everything arriving meanwhile bumps the unread badge and
 * raises a desktop toast. */
function windowIsActive(): boolean {
  return !document.hidden && document.hasFocus();
}

function activityAlert(title: string, body: string): void {
  if (windowIsActive()) return;
  unread.update((n) => n + 1);
  const text = body.replace(/\s+/g, ' ').trim();
  const clipped = text.length > 140 ? `${text.slice(0, 139)}…` : text;
  void showDesktopNotification(title, clipped);
}

let lastTraySyncKey = '';

/** Push mute/deafen checks, enabled state and the unread count to the tray
 * menu/tooltip. Diffed by key: `local`/`session` change far more often
 * (speaking levels, reconnect countdown) than the tray-relevant fields. */
function syncTrayState(): void {
  const l = local.get();
  const s = session.get();
  const enabled = s.status === 'online' || s.status === 'reconnecting';
  const count = unread.get();
  // The mic check mirrors the ControlBar mic button: effectively off when
  // locally muted, deafened, or muted by an admin.
  const micOff = l.muted || l.deafened || s.serverMuted;
  const key = `${micOff}|${l.deafened}|${enabled}|${count}|${locale.get()}`;
  if (key === lastTraySyncKey) return;
  lastTraySyncKey = key;
  const labels = {
    show: tr('Открыть'),
    mic: tr('Микрофон'),
    sound: tr('Звук'),
    quit: tr('Выход'),
    unread: tr('LanVoice — непрочитанных: {count}', { count: '{n}' }),
    noticeTitle: tr('LanVoice в трее'),
    noticeBody: tr('Приложение продолжает работать в фоновом режиме')
  };
  void ipc.setTrayState(micOff, l.deafened, enabled, count, labels).catch(() => undefined);
}

function notice(text: string): void {
  chat.update((items) => [
    ...items,
    {
      id: uid(),
      from: '',
      name: '',
      text,
      ts: Date.now(),
      system: true,
      direct: false,
      to: '',
      toName: ''
    }
  ]);
}

/** Persisted per-person audio prefs (by stable clientId, any room), or
 * undefined when the peer has none stored — including older clients that
 * send no clientId at all. */
function storedPeerAudio(clientId: string): PeerPrefs | undefined {
  const p = getPeerAudioPrefs(clientId);
  return p ? { volume: p.volume, screenVolume: p.screenVolume, localMuted: p.localMuted } : undefined;
}

/** Push one peer's audio prefs into the engine under their current
 * session id (the engine keys by session id, storage by clientId). */
function applyPeerAudio(info: PeerInfo, pref: PeerPrefs | undefined): void {
  if (!engine || !pref) return;
  engine.setVolume(info.id, pref.volume);
  engine.setVolume(`${info.id}:screen`, pref.screenVolume);
  engine.setLocalMuted(info.id, pref.localMuted);
}

/** Persist the peer's current view values by stable clientId so they
 * survive into other rooms/restarts. No-op without one (legacy clients)
 * or for ourselves. */
function persistPeerAudio(id: string): void {
  const p = peers.get()[id];
  if (!p?.clientId || p.clientId === settings.get().clientId) return;
  rememberPeerAudioPrefs(p.clientId, {
    volume: p.volume,
    screenVolume: p.screenVolume,
    localMuted: p.localMuted
  });
}

function toView(info: PeerInfo, prev?: PeerView): PeerView {
  // First sighting this session: fall back to the prefs stored for this
  // person (by stable clientId) before the engine's per-session values.
  const stored = prev ? undefined : storedPeerAudio(info.client_id ?? '');
  return {
    id: info.id,
    clientId: info.client_id ?? '',
    name: info.name,
    channel: info.channel,
    state: info.state,
    avatar: safeAvatar(info.avatar),
    about: info.about,
    admin: info.admin,
    serverMuted: info.server_muted,
    localMuted: prev?.localMuted ?? stored?.localMuted ?? engine?.isLocalMuted(info.id) ?? false,
    speaking: prev?.speaking ?? false,
    volume: prev?.volume ?? stored?.volume ?? engine?.getVolume(info.id) ?? 1,
    screenVolume:
      prev?.screenVolume ?? stored?.screenVolume ?? engine?.getVolume(`${info.id}:screen`) ?? 1,
    watching: prev?.watching ?? false,
    camWatching: prev?.camWatching ?? false,
    cam: prev?.cam ?? null,
    screen: prev?.screen ?? null,
    link: prev?.link ?? 'none'
  };
}

function patchPeer(id: string, patch: Partial<PeerView>): void {
  peers.update((all) => (all[id] ? { ...all, [id]: { ...all[id], ...patch } } : all));
}

// --- Typing indicators (ephemeral; see the Typing protocol message) ---

const TYPING_TTL_MS = 4000;
const typingTimers = new Map<string, number>();

function clearTyping(key: string): void {
  const timer = typingTimers.get(key);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    typingTimers.delete(key);
  }
  typingPeers.update((all) => {
    if (!(key in all)) return all;
    const next = { ...all };
    delete next[key];
    return next;
  });
}

function markTyping(key: string): void {
  typingPeers.update((all) => ({ ...all, [key]: Date.now() + TYPING_TTL_MS }));
  const prev = typingTimers.get(key);
  if (prev !== undefined) window.clearTimeout(prev);
  typingTimers.set(
    key,
    window.setTimeout(() => clearTyping(key), TYPING_TTL_MS + 100)
  );
}

function onTyping(p: Payload<'typing'>): void {
  if (!p.from || p.from === session.get().meId) return;
  markTyping(p.to ? `dm:${p.from}` : p.from);
}

// --- Shared music queue (synchronized local playback; see music.ts) ---

let lastMusicSeq = -1;
let lastMusicAdvanceAt = 0;

function onMusicState(p: Payload<'music_state'>): void {
  const state = p.state;
  if (state.seq !== lastMusicSeq) {
    lastMusicSeq = state.seq;
    musicError.set(null);
  }
  musicState.set(state);
  applyMusicState(state);
}

/** Local player reached the end: report it to the server, which advances
 * the queue only near the expected end (so this cannot skip early) and
 * otherwise relies on its own end-of-track timer. Throttled because an
 * ended player left in place re-fires until the next state lands. */
function onMusicEnded(itemId: string): void {
  const cur = musicState.get()?.current;
  if (!cur || cur.id !== itemId || musicState.get()?.status !== 'playing') return;
  const now = Date.now();
  if (now - lastMusicAdvanceAt < 5000) return;
  lastMusicAdvanceAt = now;
  void post({
    type: 'music_control',
    payload: { action: 'advance', item_id: itemId }
  });
}

function onMusicPlayerError(message: string): void {
  if (!musicState.get()?.current) return;
  musicError.set(tr('{message} Пропустить трек могут его автор или администратор.', { message }));
}

export function enqueueMusic(video: {
  video_id: string;
  title: string;
  duration_sec: number;
}): void {
  void post({
    type: 'music_enqueue',
    payload: {
      video_id: video.video_id,
      title: video.title,
      duration_sec: Math.round(video.duration_sec)
    }
  });
}

export function musicControl(action: string, itemId = ''): void {
  void post({ type: 'music_control', payload: { action, item_id: itemId } });
}

/** Toggle local listening ("Слушать"). The click doubles as the user
 * gesture YouTube autoplay policies need. The whole YouTube/music
 * integration is gated by Settings → «Экспериментальные функции»
 * (inside developer mode): while disabled, listening can never turn
 * on through any path. */
export function setMusicListening(on: boolean): void {
  if (on && !experimentalFeaturesEnabled(settings.get())) {
    musicListening.set(false);
    engineSetListening(false);
    return;
  }
  musicListening.set(on);
  engineSetListening(on);
}

export function setMusicVolume(pct: number): void {
  void updateSettings({ musicVolume: pct });
  setMusicPlayerVolume(pct);
}

/** The user's chosen screen quality. Adaptation no longer modifies this:
 * it is applied per viewer inside RtcManager (share of the total budget ×
 * that peer's own level), while the captured source itself only changes
 * when the preset changes. */
function effectiveScreenQuality(): ScreenQuality {
  return resolveScreenQuality(settings.get());
}

function currentState(): MediaState {
  const l = local.get();
  const screen = l.screen !== null;
  const eff = screen ? effectiveScreenQuality() : null;
  return {
    muted: l.muted || l.deafened,
    deafened: l.deafened,
    camera: l.cam !== null,
    screen,
    screen_height: eff && eff.height > 0 ? eff.height : 0,
    screen_fps: eff ? eff.fps : 0
  };
}

function broadcastState(): Promise<boolean> {
  return post({ type: 'set_state', payload: { state: currentState() } });
}

function gateConfig(): GateConfig {
  const s = settings.get();
  const l = local.get();
  const ses = session.get();
  const pttOk = s.micMode !== 'ptt' || l.pttDown;
  const allowed = ses.status === 'online' ? !l.muted && !l.deafened && !ses.serverMuted && pttOk : true;
  return {
    allowed,
    voice: s.micMode === 'voice',
    threshold: s.voiceThresholdDb,
    hold: s.voiceHoldMs / 1000,
    gain: s.micGain
  };
}

function applyGate(): void {
  engine?.configureGate(gateConfig());
}

function setPtt(down: boolean): void {
  local.update((l) => (l.pttDown === down ? l : { ...l, pttDown: down }));
  applyGate();
}

async function registerBindings(): Promise<void> {
  const s = settings.get();
  if (session.get().status !== 'online') {
    await clearBindings();
    setPtt(false);
    return;
  }
  const list: Binding[] = [];
  if (s.micMode === 'ptt' && s.pttKey) {
    list.push({
      combo: s.pttKey,
      down: () => {
        if (!capturing.get()) setPtt(true);
      },
      up: () => setPtt(false)
    });
  }
  if (s.muteKey) {
    list.push({
      combo: s.muteKey,
      down: () => {
        if (!capturing.get()) toggleMute();
      }
    });
  }
  if (s.deafenKey) {
    list.push({
      combo: s.deafenKey,
      down: () => {
        if (!capturing.get()) toggleDeafen();
      }
    });
  }
  if (s.overlayKey) {
    // A held key auto-repeats the global-hotkey press, and a toggle
    // flipping several times a second just flickers the overlay — so
    // repeat presses are ignored while the key is physically down. A
    // deliberate re-press after release toggles immediately (the old
    // fixed 400ms window ate those and read as "the hotkey lags").
    let held = false;
    let lastToggleAt = 0;
    list.push({
      combo: s.overlayKey,
      down: () => {
        if (capturing.get()) return;
        const now = Date.now();
        // Auto-repeat while held; the 1s cap recovers if a release event
        // was ever missed (held would otherwise stick forever).
        if (held && now - lastToggleAt < 1000) return;
        held = true;
        // Swallow a same-press double-fire from the plugin, nothing more.
        if (now - lastToggleAt < 100) return;
        lastToggleAt = now;
        toggleOverlay();
      },
      up: () => {
        held = false;
      }
    });
  }
  const failed = await applyBindings(list);
  failed.forEach((combo) => notice(tr('Не удалось назначить клавишу {combo}', { combo: formatCombo(combo) })));
  if (s.micMode !== 'ptt') setPtt(false);
}

function sync(): void {
  if (!rtc) return;
  const ses = session.get();
  const current = peers.get();
  const want = new Set(
    Object.values(current)
      .filter((p) => p.channel === ses.channel && p.id !== ses.meId)
      .map((p) => p.id)
  );
  want.forEach((id) => rtc?.ensure(id));
  for (const id of rtc.ids()) {
    if (!want.has(id)) dropLink(id);
  }
}

function notifyStreamStarted(name: string): void {
  playSound('streamStart');
  if (windowIsActive()) return;
  void showDesktopNotification(tr('{name} показывает экран', { name }), tr('Началась трансляция экрана'));
}

function notifyCameraStarted(name: string): void {
  playSound('cameraStart');
  if (windowIsActive()) return;
  void showDesktopNotification(tr('{name} включил камеру', { name }), tr('Веб-камера включена'));
}

/** Track one of our viewers (incoming `watch` for our own broadcast) so the
 * local tile can show who is watching. Clearing on (re)start is done by the
 * toggle paths; dropLink below removes a viewer whose link is gone. */
function setBroadcastViewer(kind: 'screen' | 'cam', peerId: string, on: boolean): void {
  if (!peerId) return;
  broadcastViewers.update((v) => {
    if (on === !!v[kind][peerId]) return v;
    const nextKind = { ...v[kind] };
    if (on) nextKind[peerId] = true;
    else delete nextKind[peerId];
    return { ...v, [kind]: nextKind };
  });
}

function clearBroadcastViewers(kind?: 'screen' | 'cam'): void {
  broadcastViewers.update((v) => {
    if (!kind) return { screen: {}, cam: {} };
    return Object.keys(v[kind]).length ? { ...v, [kind]: {} } : v;
  });
}

function dropLink(id: string): void {
  setBroadcastViewer('screen', id, false);
  setBroadcastViewer('cam', id, false);
  peerAdapt.delete(id);
  lastPingMs.delete(id);
  rtc?.close(id);
  peerStats.update((all) => {
    if (!(id in all)) return all;
    const { [id]: _removed, ...rest } = all;
    return rest;
  });
  engine?.detach(id);
  engine?.detach(`${id}:screen`);
  patchPeer(id, { cam: null, screen: null, watching: false, camWatching: false, link: 'none', speaking: false });
}

function onTrack(peerId: string, role: Role, track: MediaStreamTrack): void {
  if (track.kind === 'audio') {
    engine?.attach(role === 'mic' ? peerId : `${peerId}:screen`, track);
    return;
  }
  const stream = new MediaStream([track]);
  if (role === 'cam') patchPeer(peerId, { cam: stream });
  else if (role === 'screen') patchPeer(peerId, { screen: stream });
}

function startTicker(): void {
  stopTicker();
  ticker = window.setInterval(() => {
    if (!engine) return;
    const current = peers.get();
    let changed = false;
    const next = { ...current };
    for (const id of Object.keys(current)) {
      const p = current[id];
      // Hysteresis: once speaking, require a much lower level to stop, so
      // the indicator does not flicker between syllables.
      const threshold = p.speaking ? SPEAK_OFF_THRESHOLD : SPEAK_THRESHOLD;
      const active = !p.state.muted && !p.serverMuted && engine.level(id) > threshold;
      if (active !== p.speaking) {
        next[id] = { ...p, speaking: active };
        changed = true;
      }
    }
    if (changed) peers.set(next);
  }, 100);
}

function stopTicker(): void {
  if (ticker !== undefined) window.clearInterval(ticker);
  ticker = undefined;
}

function stopStatsTicker(): void {
  if (statsTicker !== undefined) window.clearInterval(statsTicker);
  statsTicker = undefined;
}

function startStatsTicker(): void {
  stopStatsTicker();
  void pollCallStats();
  statsTicker = window.setInterval(() => void pollCallStats(), 2000);
}

function aggregateLocalStats(stats: Record<string, PeerStats>): typeof initialLocalStats {
  const all = Object.values(stats);
  const worst = (pick: (s: PeerStats) => number | null): number | null => {
    let best: number | null = null;
    for (const s of all) {
      const v = pick(s);
      if (v !== null && (best === null || v > best)) best = v;
    }
    return best;
  };
  const mergeTrack = (
    pick: (s: PeerStats) => TrackStats,
    watching: (id: string) => boolean
  ): TrackStats => {
    const out: TrackStats = { ...initialLocalStats.screen };
    for (const [id, s] of Object.entries(stats)) {
      const t = pick(s);
      if (t.sentFps !== null && watching(id)) {
        out.sentFps = out.sentFps === null ? t.sentFps : Math.min(out.sentFps, t.sentFps);
        out.sentFpsMax = out.sentFpsMax === null ? t.sentFps : Math.max(out.sentFpsMax, t.sentFps);
      }
      // Viewers get different shares/scales of the same track since the
      // total-budget split, so per-peer numbers differ: the displayed
      // bitrate is the summed upload, fps the min..max over watchers,
      // dimensions the maximum.
      out.sentBitrateKbps =
        t.sentBitrateKbps === null
          ? out.sentBitrateKbps
          : (out.sentBitrateKbps ?? 0) + t.sentBitrateKbps;
      out.width =
        out.width === null || t.width === null ? (out.width ?? t.width) : Math.max(out.width, t.width);
      out.height =
        out.height === null || t.height === null
          ? (out.height ?? t.height)
          : Math.max(out.height, t.height);
    }
    return out;
  };
  let maxAdaptLevel = 0;
  for (const id of Object.keys(stats)) {
    maxAdaptLevel = Math.max(maxAdaptLevel, peerAdapt.get(id)?.level ?? 0);
  }
  return {
    rttMs: worst((s) => s.rttMs),
    lossPct: worst((s) => s.outboundLossPct),
    cam: mergeTrack((s) => s.cam, (id) => rtc?.isCamViewer(id) === true),
    screen: mergeTrack((s) => s.screen, (id) => rtc?.isViewer(id) === true),
    adaptLevel: maxAdaptLevel
  };
}

/** Apply the user's preset to the live senders: the bitrate is now the
 * TOTAL budget RtcManager splits between viewers, and only the captured
 * source follows the preset (height/fps) — per-viewer adaptation happens
 * per sender inside RtcManager, never by re-constraining the source. */
function applyEffectiveQuality(): void {
  const eff = effectiveScreenQuality();
  rtc?.setScreenQuality(eff.bitrate, eff.fps, eff.height);
  rtc?.setCameraBitrate(CAMERA_BITRATE);
  const video = screenStream?.getVideoTracks()[0];
  if (video) void applyScreenQuality(video, eff);
  if (session.get().status === 'online') void broadcastState();
}

/** Per-peer adaptation: every viewer of our screen/camera gets a level
 * driven only by their own link stats (RTT + receiver-reported loss of
 * what we send them). One struggling viewer steps down alone instead of
 * dragging the quality for everyone, and a newcomer is not judged during
 * the probing grace window right after subscribing. */
function evaluatePeerAdaptation(stats: Record<string, PeerStats>): void {
  if (!rtc) return;
  const now = Date.now();
  for (const id of [...peerAdapt.keys()]) {
    if (!rtc.isViewer(id) && !rtc.isCamViewer(id)) peerAdapt.delete(id);
  }
  for (const [id, s] of Object.entries(stats)) {
    if (!rtc.isViewer(id) && !rtc.isCamViewer(id)) continue;
    let st = peerAdapt.get(id);
    if (!st) {
      st = { level: rtc.peerAdaptLevel(id), badStreak: 0, goodStreak: 0, watchedAt: now };
      peerAdapt.set(id, st);
      // Sync in case a retained level survived a watcher-kind switch.
      rtc.setPeerAdaptLevel(id, st.level);
    }
    if (s.rttMs === null && s.outboundLossPct === null) continue;
    // A fresh subscriber starts with a low-rate probe and a keyframe
    // request; reacting to those polls used to punish the whole stream.
    if (now - st.watchedAt < ADAPT_GRACE_MS) continue;
    const bad = (s.rttMs ?? 0) > 300 || (s.outboundLossPct ?? 0) > 5;
    const good = (s.rttMs ?? 0) <= 170 && (s.outboundLossPct ?? 0) <= 1.5;
    const prevLevel = st.level;
    if (bad) {
      st.goodStreak = 0;
      st.badStreak += 1;
      // Two bad polls (~4 s) before stepping down, so a single spike or a
      // brief reconnection blip does not thrash the quality.
      if (st.badStreak >= 2 && st.level < ADAPT_MAX_LEVEL) st.level += 1;
    } else if (good) {
      st.badStreak = 0;
      st.goodStreak += 1;
      // Three good polls (~6 s) before stepping back up.
      if (st.goodStreak >= 3 && st.level > 0) st.level -= 1;
    } else {
      st.badStreak = 0;
      st.goodStreak = 0;
    }
    if (st.level === prevLevel) continue;
    st.badStreak = 0;
    st.goodStreak = 0;
    rtc.setPeerAdaptLevel(id, st.level);
    const name = peers.get()[id]?.name ?? tr('Участник');
    if (st.level > prevLevel) {
      notice(tr('Сеть у участника «{name}» ухудшилась — качество для него снижено', { name }));
    } else if (st.level === 0) {
      notice(tr('Качество трансляции для участника «{name}» восстановлено', { name }));
    }
  }
}

/** Fill in missing ping values from the last-known samples (bounded by
 * PING_HOLD_MS) so a poll that happens to carry no RTT for a peer does not
 * erase their ping badge. Peers whose whole stats entry is missing this
 * poll (a failed getStats) keep their previous entry while the hold lasts.
 * Quality adaptation must NOT use this merged view — it is evaluated on
 * the fresh stats before merging (pollCallStats). */
function mergeHeldPing(
  fresh: Record<string, PeerStats>
): Record<string, PeerStats> {
  const now = Date.now();
  const prev = peerStats.get();
  const out: Record<string, PeerStats> = {};
  for (const [id, s] of Object.entries(fresh)) {
    if (s.rttMs !== null) {
      lastPingMs.set(id, { ms: s.rttMs, at: now });
      out[id] = s;
      continue;
    }
    const held = lastPingMs.get(id);
    if (held && now - held.at <= PING_HOLD_MS) {
      out[id] = { ...s, rttMs: held.ms };
    } else {
      if (held) lastPingMs.delete(id);
      out[id] = s;
    }
  }
  // Whole entry missing this poll: keep the previous one under the same hold.
  for (const [id, s] of Object.entries(prev)) {
    if (id in out) continue;
    const held = lastPingMs.get(id);
    if (held && now - held.at <= PING_HOLD_MS && s.rttMs !== null) out[id] = s;
    else if (held) lastPingMs.delete(id);
  }
  return out;
}

async function pollCallStats(): Promise<void> {
  if (statsPolling || !rtc) return;
  statsPolling = true;
  try {
    const stats = await rtc.pollStats();
    // The manager may have been torn down while awaiting.
    if (!rtc) return;
    // Evaluate first (on fresh values only, so a held ping never drives
    // adaptation) so the aggregated adapt level reflects this poll; the
    // store then gets the display view with last-known pings held over.
    evaluatePeerAdaptation(stats);
    const displayStats = mergeHeldPing(stats);
    peerStats.set(displayStats);
    localStats.set(aggregateLocalStats(displayStats));
  } catch (e) {
    console.error('stats poll failed', e);
  } finally {
    statsPolling = false;
  }
}

async function startMic(): Promise<void> {
  const eng = ensureEngine();
  try {
    await eng.initMic();
  } catch (e) {
    notice(tr('Обработка микрофона недоступна: {error}', { error: errorText(e) }));
  }
  stopStream(micStream);
  try {
    micStream = await acquireMic(settings.get());
  } catch (e) {
    micStream = null;
    notice(tr('Микрофон недоступен: {error}', { error: errorText(e) }));
  }
  eng.setMic(micStream);
  local.update((l) => ({ ...l, micAvailable: micStream !== null }));
  // getUserMedia just granted permission: enumerateDevices() called before
  // it returns no ids/labels (privacy gate), and no 'devicechange' fires
  // for a pure permission grant — refresh now or device pickers stay empty
  // until some later screen happens to re-enumerate (e.g. Settings).
  await refreshDevices();
  applyGate();
}

async function onWelcome(p: Payload<'welcome'>): Promise<void> {
  // A Welcome after a drop restores the previous session instead of
  // starting from scratch: chat/transfers kept, channel re-joined below.
  const returning = restoringSession;
  const channelToRestore = restoreChannelId;
  if (!returning) {
    historyLoading.set(true);
    dmTarget.set(null);
    chatView.set('channel');
    chat.set([]);
    transfers.set([]);
  }
  const prefs = peerPrefsSnapshot;
  session.update((s) => ({
    ...s,
    status: 'online',
    error: null,
    meId: p.id,
    channel: p.channel,
    admin: p.admin,
    serverMuted: false,
    serverName: p.server_name ?? '',
    roomIcon: safeRoomIcon(p.room_icon),
    passwordProtected: p.password_protected ?? false,
    reconnectAttempt: 0,
    reconnectDelayMs: 0
  }));
  playSound('connect');
  // Wake the reconnect loop: this attempt succeeded. The snapshot is
  // consumed into the locals above, so clear it right away. The latch
  // remembers the Welcome even when no waiter exists yet (it beat the
  // reconnect attempt to waitForWelcome on a fast connection).
  welcomedGeneration = activeGeneration;
  settleAttempt(true);
  clearRestoreState();
  channels.set(p.channels);
  const eng = ensureEngine();
  p.peers.forEach((info) => {
    eng.setForcedMuted(info.id, info.server_muted);
    // Reconnect snapshot first: keyed by server peer id, which survives
    // our own reconnect for everyone who stayed connected (and is the
    // only restore path for peers without a stable clientId). Everyone
    // else — fresh join, new room, or a peer who rejoined meanwhile under
    // a new session id — gets their persisted per-person prefs by
    // stable clientId.
    const pref =
      (returning ? prefs.get(info.id) : undefined) ?? storedPeerAudio(info.client_id ?? '');
    applyPeerAudio(info, pref);
  });
  peers.set(Object.fromEntries(p.peers.map((info) => [info.id, toView(info)])));
  // Landing channel's music snapshot (older servers send none); listening
  // itself stays opt-in per session, so this only seeds the panel/player.
  if (p.music) onMusicState({ state: p.music });
  else musicState.set(null);
  // Published sticker packs replay right behind this Welcome as per-sticker
  // deltas (older servers simply never send any); start from empty so a
  // reconnect never mixes the previous session's packs in.
  stickerPacks.set([]);
  if (!returning) {
    // Fresh join: restore this server's persisted history (messages and
    // images only) from local storage instead of starting from an
    // empty chat — search then spans previous visits too. The per-server
    // author cache (by stable client id) makes those old messages show
    // their authors' avatars again.
    const key = historyKeyFor(session.get());
    currentAuthorsKey = key;
    const generation = activeGeneration;
    const savedAuthors = await loadAuthors(key);
    if (generation !== activeGeneration) return;
    currentAuthors = savedAuthors;
    publishAuthors(false);
    for (const info of p.peers) rememberAuthor(info.client_id, info.name, info.avatar);
    rememberAuthor(settings.get().clientId, session.get().meName, settings.get().avatar);
    const history = await loadHistory(key);
    if (generation !== activeGeneration) return;
    chat.set(history ?? []);
    historyLoading.set(false);
    const s = session.get();
    const address = s.inviteCode || s.addr;
    if (!s.hosting && address && address !== 'p2p' && !address.includes('@')) {
      recentRooms.update((rooms) => [
        { name: s.serverName || address, address, online: !!s.inviteCode, protected: s.passwordProtected, icon: s.roomIcon },
        ...rooms.filter((r) => r.address !== address)
      ].slice(0, 5));
    }
    unread.set(0);
  } else if (dmTarget.get() && !p.peers.some((info) => info.id === dmTarget.get())) {
    dmTarget.set(null);
  }
  menu.set(null);

  await startMic();
  try {
    devices.set(await listDevices());
  } catch {
    devices.set({ mics: [], speakers: [], cameras: [] });
  }
  const sinkOk = await engine?.setSink(settings.get().speakerId);
  if (sinkOk === false && settings.get().speakerId) {
    notice(tr('Не удалось переключить устройство вывода звука'));
  }

  rtc = new RtcManager(p.id, {
    signal: (to, data) => {
      void post({
        type: 'signal',
        payload: { to, from: '', data: data as Record<string, unknown> }
      });
    },
    track: onTrack,
    state: (id, state) => patchPeer(id, { link: state }),
    fileChannel: (id, channel) => attachFileChannel(id, channel)
  });
  rtc.setMic(eng.micTrack);
  // Fresh connection: per-peer adaptation starts from the preset again.
  peerAdapt.clear();
  const quality = effectiveScreenQuality();
  rtc.setScreenQuality(quality.bitrate, quality.fps, quality.height);
  rtc.setScreenAudioEnabled(settings.get().screenAudio);

  await broadcastState();
  sync();
  startTicker();
  startStatsTicker();
  await registerBindings();
  // The server always lands us in the lobby; go back to the pre-drop channel.
  if (
    returning &&
    channelToRestore &&
    channelToRestore !== p.channel &&
    p.channels.some((c) => c.id === channelToRestore)
  ) {
    void post({ type: 'join_channel', payload: { channel: channelToRestore } });
  }
  if (session.get().addr === 'p2p') announceGuestReady();
  notice(
    returning
      ? tr('Соединение восстановлено')
      : tr('Вы подключены как {name}', { name: session.get().meName })
  );
}

function onPeerJoined(info: PeerInfo): void {
  engine?.setForcedMuted(info.id, info.server_muted);
  // Arriving (or re-arriving under a new session id) mid-session: apply
  // the prefs stored for this person before any track attaches.
  applyPeerAudio(info, storedPeerAudio(info.client_id ?? ''));
  peers.update((all) => ({ ...all, [info.id]: toView(info, all[info.id]) }));
  rememberAuthor(info.client_id, info.name, info.avatar);
  if (info.channel === session.get().channel) {
    notice(tr('{name} подключился', { name: info.name }));
    if (info.state.screen) notifyStreamStarted(info.name);
    else if (info.state.camera) notifyCameraStarted(info.name);
    else playSound('join');
  }
  sync();
}

function onPeerState(id: string, state: MediaState): void {
  if (id === session.get().meId) return;
  const prev = peers.get()[id];
  if (!prev) return;
  onPeerUpdated({
    id,
    client_id: prev.clientId,
    name: prev.name,
    channel: prev.channel,
    state,
    avatar: prev.avatar,
    about: prev.about,
    color: '',
    admin: prev.admin,
    server_muted: prev.serverMuted
  });
}

async function onChallenge(nonce: string): Promise<void> {
  const params = lastConnectParams;
  const profile = settings.get();
  const proof = params?.password ? await passwordProof(params.password, nonce) : null;
  await post({
    type: 'hello',
    payload: {
      name: params?.name ?? session.get().meName,
      proof,
      avatar: profile.avatar,
      about: profile.about,
      color: '',
      client_id: profile.clientId
    }
  });
}

function onPeerUpdated(info: PeerInfo): void {
  const ses = session.get();
  if (info.id === ses.meId) {
    rememberAuthor(info.client_id, info.name, info.avatar);
    const moved = ses.channel !== info.channel;
    session.update((s) => ({
      ...s,
      channel: info.channel,
      meName: info.name,
      admin: info.admin,
      serverMuted: info.server_muted
    }));
    if (moved) {
      const name = channels.get().find((c) => c.id === info.channel)?.name ?? info.channel;
      notice(tr('Вы перешли в канал «{name}»', { name }));
      playSound('channelSwitch');
    }
    if (info.server_muted !== ses.serverMuted) {
      notice(
        info.server_muted
          ? tr('Администратор отключил вам микрофон')
          : tr('Администратор вернул вам микрофон')
      );
      applyGate();
    }
    if (info.admin && !ses.admin) notice(tr('Вы стали администратором'));
    sync();
    return;
  }
  engine?.setForcedMuted(info.id, info.server_muted);
  const prev = peers.get()[info.id];
  // First sighting via an update rather than a join: seed the engine
  // from the stored per-person prefs, like onPeerJoined does.
  if (!prev) applyPeerAudio(info, storedPeerAudio(info.client_id ?? ''));
  peers.update((all) => ({ ...all, [info.id]: toView(info, all[info.id]) }));
  rememberAuthor(info.client_id, info.name, info.avatar);
  // Keep the received stream and the screen-audio attachment: tracks coming
  // from WebRTC are reused across replaceTrack() and never emit ontrack()
  // again, so clearing them here would break a repeated screen share.
  if (prev?.state.screen && !info.state.screen) {
    patchPeer(info.id, { watching: false });
    if (info.channel === ses.channel) playSound('streamStop');
  }
  if (prev?.state.camera && !info.state.camera) {
    patchPeer(info.id, { camWatching: false });
    if (info.channel === ses.channel) playSound('cameraStop');
  }
  const streamStarted = !prev?.state.screen && info.state.screen && info.channel === ses.channel;
  const cameraStarted = !prev?.state.camera && info.state.camera && info.channel === ses.channel;
  if (streamStarted) {
    notifyStreamStarted(info.name);
  }
  if (cameraStarted) {
    notifyCameraStarted(info.name);
  }
  // Someone switched into or out of our channel: play the same switch
  // motif they hear themselves (the server's PeerUpdated broadcast).
  if (
    !streamStarted &&
    !cameraStarted &&
    prev &&
    prev.channel !== info.channel &&
    (prev.channel === ses.channel || info.channel === ses.channel)
  ) {
    playSound('channelSwitch');
  }
  sync();
}

function onPeerLeft(id: string): void {
  const prev = peers.get()[id];
  clearTyping(id);
  clearTyping(`dm:${id}`);
  dropLink(id);
  engine?.setForcedMuted(id, false);
  engine?.setLocalMuted(id, false);
  if (dmTarget.get() === id) dmTarget.set(null);
  if (menu.get()?.id === id) menu.set(null);
  peers.update((all) => {
    const { [id]: _removed, ...rest } = all;
    return rest;
  });
  if (prev && prev.channel === session.get().channel) {
    notice(tr('{name} отключился', { name: prev.name }));
    playSound('leave');
  }
}

// --- Persistent per-server history (messages + images only) ---
// Authors are remembered by stable client id (per server) so persisted
// messages keep their avatars across sessions: session ids rotate on
// every join, client ids do not.
let currentAuthors: Record<string, StoredAuthor> = {};
let currentAuthorsKey = '';

function publishAuthors(persist: boolean = true): void {
  authorAvatars.set(
    Object.fromEntries(
      Object.entries(currentAuthors).map(([id, a]) => [id, { name: a.name, avatar: a.avatar }])
    )
  );
  if (persist && currentAuthorsKey) void saveAuthors(currentAuthorsKey, currentAuthors);
}

function rememberAuthor(clientId: string | undefined, name: string, rawAvatar: string | null): void {
  if (!clientId) return;
  const avatar = safeAvatar(rawAvatar);
  const prev = currentAuthors[clientId];
  currentAuthors[clientId] = { name, avatar, updatedAt: Date.now() };
  // PeerUpdated also fires on mute/camera toggles — only publish (and
  // write storage) when the profile actually changed.
  if (prev && prev.name === name && prev.avatar === avatar) return;
  publishAuthors();
}

/** Stable client id for a message author: by session id when they are
 * currently present, else by unique current name match (legacy history
 * written before client ids existed), else undefined. */
function resolveClientId(fromId: string, fromName?: string): string | undefined {
  if (fromId === session.get().meId) return settings.get().clientId || undefined;
  const all = peers.get();
  if (all[fromId]?.clientId) return all[fromId].clientId;
  if (fromName) {
    const matches = Object.values(all).filter((p) => p.name === fromName && p.clientId);
    if (matches.length === 1) return matches[0].clientId;
  }
  return undefined;
}

let historySaveTimer: number | undefined;
const cachedImagePaths = new Map<string, string>();

async function persistHistory(): Promise<void> {
  const ses = session.get();
  if (ses.status !== 'online' && ses.status !== 'reconnecting') return;
  const key = historyKeyFor(ses);
  if (!key) return;
  const items: ChatItem[] = chat
    .get()
    .filter((i) => !i.system)
    // Enrich legacy entries (written before stable client ids) from the
    // currently-present authors so they gain a durable identity on save.
    .map((i) => ({ ...i, clientId: i.clientId ?? resolveClientId(i.from, i.name) }));
  for (const t of transfers.get()) {
    if (!/\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(t.name) || !t.path) continue;
    let path = t.path;
    if (t.direction === 'in') {
      if (t.status !== 'done') continue;
    } else {
      if (t.status === 'preparing' || t.status === 'error') continue;
      // Cache our own picked/pasted images so history previews keep
      // working after restarts (originals may move or be temp files).
      let cached = t.preview ?? cachedImagePaths.get(t.id);
      if (!cached) {
        try {
          cached = await ipc.cacheImage(path);
          cachedImagePaths.set(t.id, cached);
        } catch {
          cached = undefined;
        }
      }
      path = cached ?? path;
    }
    items.push({
      id: t.id,
      from: t.from,
      clientId: t.fromClientId ?? resolveClientId(t.from, t.fromName),
      toClientId: t.to ? peers.get()[t.to]?.clientId || undefined : undefined,
      name: t.fromName,
      text: '',
      ts: t.ts,
      system: false,
      direct: !!t.to,
      channel: t.to ? undefined : t.channel,
      to: t.to,
      toName: t.toName,
      image: { path, name: t.name, size: t.size }
    });
  }
  if (historyKeyFor(session.get()) !== key) return;
  items.sort((a, b) => a.ts - b.ts);
  void saveHistory(key, ses.serverName, items);
}

function queueHistorySave(): void {
  if (historySaveTimer !== undefined) window.clearTimeout(historySaveTimer);
  historySaveTimer = window.setTimeout(() => {
    historySaveTimer = undefined;
    void persistHistory();
  }, 600);
}

function onChat(p: Payload<'chat'>): void {
  clearTyping(p.from);
  if (p.from !== session.get().meId) {
    // Same notification treatment as a DM (onDirect): the direct-message
    // sound plus a desktop toast naming the author and where it landed.
    playSound('direct');
    const channelId = peers.get()[p.from]?.channel ?? session.get().channel;
    const channelName = channels.get().find((c) => c.id === channelId)?.name;
    const where = channelName ? tr('канал «{channelName}»', { channelName }) : tr('сообщение в канале');
    const body =
      p.text ||
      (p.sticker ? (p.sticker.name ? tr('Стикер «{name}»', { name: p.sticker.name }) : tr('Стикер')) : '');
    activityAlert(`${p.name || tr('Сообщение')} · ${where}`, body);
  }
  chat.update((items) => [
    ...items,
    {
      id: p.id || uid(),
      from: p.from,
      clientId: resolveClientId(p.from, p.name),
      name: p.name,
      text: p.text,
      ts: p.ts,
      system: false,
      direct: false,
      // The server only delivers this to members of the author's
      // channel, so the author's channel right now is the message's
      // channel (for our own echo, our channel). Tagging it lets the
      // chat panel show only the current channel's messages.
      channel:
        p.from === session.get().meId
          ? session.get().channel
          : (peers.get()[p.from]?.channel ?? session.get().channel),
      to: '',
      toName: '',
      sticker: p.sticker ? (safeSticker(p.sticker) ?? undefined) : undefined,
      reply: p.reply ?? undefined
    }
  ]);
}

function onDirect(p: Payload<'direct'>): void {
  clearTyping(`dm:${p.from}`);
  const ses = session.get();
  const mine = p.from === ses.meId;
  if (!mine) {
    playSound('direct');
    const body =
      p.text ||
      (p.sticker ? (p.sticker.name ? tr('Стикер «{name}»', { name: p.sticker.name }) : tr('Стикер')) : '');
    activityAlert(tr('{name} · личное сообщение', { name: p.name }), body);
  }
  const other = peers.get()[mine ? p.to : p.from];
  const authorClientId = resolveClientId(p.from, p.name);
  chat.update((items) => [
    ...items,
    {
      id: p.id || uid(),
      from: p.from,
      clientId: authorClientId,
      toClientId: mine ? other?.clientId || undefined : authorClientId,
      name: p.name,
      text: p.text,
      ts: p.ts,
      system: false,
      direct: true,
      to: p.to,
      toName: mine ? (other?.name ?? '?') : ses.meName,
      sticker: p.sticker ? (safeSticker(p.sticker) ?? undefined) : undefined,
      reply: p.reply ?? undefined
    }
  ]);
}

// --- Published sticker packs (room-global; see stickers.ts) -------------

/** Apply one server delta to the published-packs store. Deltas arrive one
 * sticker at a time (frame cap) and double as the late-joiner replay, so
 * this is pure upsert/remove bookkeeping with no ordering assumptions. */
function onStickerPackUpdated(p: Payload<'sticker_pack_updated'>): void {
  if (!p.pack_id) return;
  stickerPacks.update((packs) => {
    const idx = packs.findIndex((x) => x.id === p.pack_id);
    if (p.deleted) {
      return idx < 0 ? packs : packs.filter((x) => x.id !== p.pack_id);
    }
    const sticker = p.sticker ? safeSticker(p.sticker) : null;
    const pack =
      idx >= 0
        ? { ...packs[idx], stickers: [...packs[idx].stickers] }
        : {
            id: p.pack_id,
            name: p.pack_name?.slice(0, 48) || tr('Стикерпак'),
            owner_client_id: p.owner_client_id ?? '',
            owner_name: p.owner_name ?? '',
            stickers: [] as StickerInfo[]
          };
    if (p.pack_name) pack.name = p.pack_name.slice(0, 48);
    if (p.owner_client_id) pack.owner_client_id = p.owner_client_id;
    if (p.owner_name) pack.owner_name = p.owner_name.slice(0, 48);
    if (p.remove_sticker_id) {
      pack.stickers = pack.stickers.filter((s) => s.id !== p.remove_sticker_id);
    }
    if (sticker) {
      const at = pack.stickers.findIndex((s) => s.id === sticker.id);
      if (at >= 0) pack.stickers[at] = sticker;
      else pack.stickers.push(sticker);
    }
    return idx >= 0 ? packs.map((x, i) => (i === idx ? pack : x)) : [...packs, pack];
  });
}

const AUTO_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
const AUTO_WINDOW_MS = 60_000;
const AUTO_MAX_FILES = 6;
const AUTO_MAX_BYTES = 40 * 1024 * 1024;
const autoDownloadLog = new Map<string, Array<{ ts: number; size: number }>>();

function autoDownloadAllowed(from: string, size: number): boolean {
  if (size > AUTO_IMAGE_MAX_BYTES) return false;
  const now = Date.now();
  const recent = (autoDownloadLog.get(from) ?? []).filter((e) => now - e.ts < AUTO_WINDOW_MS);
  const bytes = recent.reduce((sum, e) => sum + e.size, 0);
  if (recent.length >= AUTO_MAX_FILES || bytes + size > AUTO_MAX_BYTES) {
    autoDownloadLog.set(from, recent);
    return false;
  }
  recent.push({ ts: now, size });
  autoDownloadLog.set(from, recent);
  return true;
}

function onFileOffer(p: Payload<'file_offer'>): void {
  const offer = p.offer;
  const from = peers.get()[offer.from];
  const fromName = from?.name ?? '?';
  const fingerprint = normalizeFingerprint(offer.fingerprint ?? '');
  const hash = normalizeFingerprint(offer.hash ?? '');
  const p2pMarker = `p2p:${offer.id}`;
  const offeredUrls = Array.isArray(offer.urls) ? offer.urls : [];
  const httpsUrls = offeredUrls.filter(isPlausibleFileUrl);
  const p2pOffered = /^[0-9a-f]{32}$/.test(offer.id) && offeredUrls.includes(p2pMarker);
  const httpsOffered = httpsUrls.length > 0 && /^[0-9a-f]{64}$/.test(fingerprint);
  if (
    (!httpsOffered && !p2pOffered) ||
    (hash !== '' && !/^[0-9a-f]{64}$/.test(hash))
  ) {
    notice(tr('Некорректное предложение файла от {fromName}', { fromName }));
    return;
  }
  const transfer: Transfer = {
    id: offer.id,
    name: offer.name,
    size: offer.size,
    from: offer.from,
    fromClientId: resolveClientId(offer.from, fromName),
    fromName,
    to: p.to ?? '',
    toName: p.to ? session.get().meName : '',
    channel: p.to ? undefined : (from?.channel ?? session.get().channel),
    direction: 'in',
    urls: [...new Set([...(httpsOffered ? httpsUrls : []), ...(p2pOffered ? [p2pMarker] : [])])],
    fingerprint: httpsOffered ? fingerprint : '',
    hash,
    status: 'offered',
    received: 0,
    path: '',
    error: '',
    ts: Date.now()
  };
  transfers.update((all) => [transfer, ...all]);
  // Images auto-download (through the normal queue) so they can render
  // inline in chat; anything else waits for an explicit click.
  if (
    offer.from !== session.get().meId &&
    /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(offer.name) &&
    autoDownloadAllowed(offer.from, offer.size)
  ) {
    download(transfer.id);
  }
  if (offer.from !== session.get().meId) {
    playSound('file');
    activityAlert(
      tr('Новый файл'),
      p.to
        ? tr('{fromName} отправляет вам «{name}»', { fromName: transfer.fromName, name: offer.name })
        : tr('{fromName} предлагает файл «{name}»', { fromName: transfer.fromName, name: offer.name })
    );
  }
  notice(
    p.to
      ? tr('{fromName} отправляет вам файл «{name}»', { fromName: transfer.fromName, name: offer.name })
      : tr('{fromName} предлагает файл «{name}»', { fromName: transfer.fromName, name: offer.name })
  );
}

function onFileOfferDeclined(p: Payload<'file_offer_declined'>): void {
  const t = transfers.get().find((x) => x.id === p.id && x.direction === 'out');
  if (!t) return;
  transfers.update((all) =>
    all.map((x) => (x.id === p.id ? { ...x, status: 'declined' as const } : x))
  );
  const name = peers.get()[p.from]?.name ?? '?';
  notice(tr('{name} отклонил файл «{name2}»', { name, name2: t.name }));
}

async function handle(env: Envelope): Promise<void> {
  switch (env.type) {
    case 'welcome':
      return onWelcome(env.payload);
    case 'room_icon': {
      const roomIcon = safeRoomIcon(env.payload.icon);
      session.update((s) => ({ ...s, roomIcon }));
      const current = session.get();
      if (current.hosting) {
        if (lastConnectParams?.host) lastConnectParams.roomIcon = roomIcon;
        publishRoomIcon(roomIcon);
        await updateSettings({ roomIcon });
      } else {
        const address = current.inviteCode || current.addr;
        recentRooms.update((rooms) => rooms.map((r) => r.address === address ? { ...r, icon: roomIcon } : r));
      }
      return;
    }
    case 'challenge':
      return onChallenge(env.payload.nonce);
    case 'denied':
      return teardown(env.payload.reason);
    case 'peer_joined':
      return onPeerJoined(env.payload.peer);
    case 'peer_updated':
      return onPeerUpdated(env.payload.peer);
    case 'peer_state':
      return onPeerState(env.payload.id, env.payload.state);
    case 'peer_left':
      return onPeerLeft(env.payload.id);
    case 'channel_list':
      channels.set(env.payload.channels);
      return;
    case 'signal': {
      const data = env.payload.data as SignalData;
      // The offer can arrive before the peer list has been processed. Create
      // the link on demand so an early offer is not dropped.
      if (data.description) rtc?.ensure(env.payload.from);
      await rtc?.signal(env.payload.from, data);
      return;
    }
    case 'watch':
      if (env.payload.media === 'cam') {
        setBroadcastViewer('cam', env.payload.from, env.payload.watch);
        rtc?.setCamViewer(env.payload.from, env.payload.watch);
      } else {
        setBroadcastViewer('screen', env.payload.from, env.payload.watch);
        rtc?.setViewer(env.payload.from, env.payload.watch);
      }
      return;
    case 'chat':
      return onChat(env.payload);
    case 'direct':
      return onDirect(env.payload);
    case 'typing':
      return onTyping(env.payload);
    case 'reaction':
      return onReaction(env.payload);
    case 'music_state':
      return onMusicState(env.payload);
    case 'sticker_pack_updated':
      return onStickerPackUpdated(env.payload);
    case 'file_offer':
      return onFileOffer(env.payload);
    case 'file_offer_declined':
      return onFileOfferDeclined(env.payload);
    default:
      return;
  }
}

/** Stop ticker, bindings, WebRTC links and local capture. Stores that
 * describe the session (peers, chat, local flags) are reset by the caller,
 * which differs between a terminal teardown and a reconnect drop. */
async function stopRoomMedia(): Promise<void> {
  clearBroadcastViewers();
  stopTicker();
  stopStatsTicker();
  peerAdapt.clear();
  lastPingMs.clear();
  peerStats.set({});
  localStats.set({ ...initialLocalStats });
  await clearBindings();
  rtc?.closeAll();
  rtc = null;
  engine?.reset();
  setLocalSoundsSuppressed(false);
  stopStream(micStream);
  stopStream(camStream);
  stopStream(screenStream);
  micStream = null;
  camStream = null;
  screenStream = null;
  menu.set(null);
  monitor.set(false);
  // Music must not keep playing ghost-audio through a drop/teardown; the
  // next Welcome snapshot re-seeds the state (listening stays opt-in).
  stopMusicLocal();
  musicListening.set(false);
  musicState.set(null);
  musicError.set(null);
  stickerPacks.set([]);
  meter.set({ db: -100, open: false });
}

async function teardown(
  error: string | null,
  generation: number = activeGeneration
): Promise<void> {
  if (generation !== activeGeneration) return;
  // A terminal teardown (manual leave, Denied, initial-connect failure)
  // stops any pending reconnect loop and forgets the session entirely.
  cancelReconnect();
  clearRestoreState();
  lastConnectParams = null;
  // Invalidate this session before any await, so late events tagged with
  // its generation are ignored instead of tearing down the next session.
  activeGeneration = ++sessionGeneration;
  const before = session.get();
  if (before.status === 'idle') return;
  // Stop our own embedded server BEFORE going idle: the connect screen
  // mounts (and rescans) as soon as status flips to idle, and must not
  // find the room we just left still answering discovery/health probes.
  leaveP2pGuest();
  if (before.hosting) {
    await announceHostLeaving();
    closeAllHosting();
    await ipc.hostStop().catch(() => undefined);
  }
  playSound('disconnect');
  session.set({ ...initialSession, error });
  unread.set(0);
  haltDownloads('cancel');
  await stopRoomMedia();
  local.set({ ...initialLocal });
  peers.set({});
  channels.set([]);
  dmTarget.set(null);
  chatView.set('channel');
  await ipc.disconnect().catch(() => undefined);
  if (micTesting) await startMic();
}

function waitForWelcome(generation: number): Promise<boolean> {
  if (welcomedGeneration === generation) {
    welcomedGeneration = 0;
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    const timer = window.setTimeout(() => {
      if (attemptWaiter?.generation === generation) attemptWaiter = null;
      resolve(false);
    }, RECONNECT_WELCOME_TIMEOUT_MS);
    attemptWaiter = {
      generation,
      settle: (welcomed) => {
        window.clearTimeout(timer);
        resolve(welcomed);
      }
    };
  });
}

function sleepCountdown(ms: number, token: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const deadline = Date.now() + ms;
    const id = window.setInterval(() => {
      if (token !== reconnectToken) {
        window.clearInterval(id);
        resolve();
        return;
      }
      const remaining = Math.max(0, deadline - Date.now());
      session.update((s) =>
        s.status === 'reconnecting' && s.reconnectDelayMs !== remaining
          ? { ...s, reconnectDelayMs: remaining }
          : s
      );
      if (remaining <= 0) {
        window.clearInterval(id);
        resolve();
      }
    }, 100);
  });
}

/** One reconnect attempt: open the socket, then report whether a Welcome
 * arrived before the socket closed or the welcome timeout elapsed. The
 * waiter is registered BEFORE the socket opens: on a fast (loopback)
 * connection the Welcome can be handled while openSocket is still in
 * flight, and a waiter created afterwards would sit out the full timeout
 * on an already-established session, then tear it down and retry —
 * replaying the connect sound every cycle. */
async function attemptReconnectOnce(
  o: ConnectParams,
  generation: number
): Promise<'welcome' | 'failed' | 'aborted'> {
  await ensureEngine().resume();
  if (generation !== activeGeneration) return 'aborted';
  const welcomed = waitForWelcome(generation);
  let opened: boolean;
  try {
    opened = await openSocket(o, generation);
  } catch (e) {
    settleAttempt(false, generation);
    throw e;
  }
  if (!opened) {
    settleAttempt(false, generation);
    return 'aborted';
  }
  if (!(await welcomed)) {
    // Close/timeout/denied: kill anything still open and make sure late
    // frames from this attempt cannot be mistaken for the next one.
    if (generation === activeGeneration) activeGeneration = ++sessionGeneration;
    await ipc.disconnect().catch(() => undefined);
    return 'failed';
  }
  return 'welcome';
}

async function reconnectLoop(token: number): Promise<void> {
  const o = lastConnectParams;
  if (!o) return;
  let failures = 0;
  while (token === reconnectToken) {
    const delay = RECONNECT_DELAYS_MS[Math.min(failures, RECONNECT_DELAYS_MS.length - 1)];
    const attempt = failures + 1;
    session.update((s) =>
      s.status === 'reconnecting'
        ? { ...s, reconnectAttempt: attempt, reconnectDelayMs: delay, error: tr('Соединение потеряно') }
        : s
    );
    await sleepCountdown(delay, token);
    if (token !== reconnectToken) return;
    const generation = ++sessionGeneration;
    activeGeneration = generation;
    session.update((s) =>
      s.status === 'reconnecting'
        ? { ...s, reconnectAttempt: attempt, reconnectDelayMs: 0, error: tr('Попытка подключения {attempt}…', { attempt }) }
        : s
    );
    let outcome: 'welcome' | 'failed' | 'aborted';
    try {
      outcome = await attemptReconnectOnce(o, generation);
    } catch (e) {
      if (token !== reconnectToken || generation !== activeGeneration) return;
      console.error('reconnect attempt failed', e);
      outcome = 'failed';
    }
    if (token !== reconnectToken) return;
    if (outcome === 'welcome' || outcome === 'aborted') return;
    failures += 1;
  }
}

/** The socket of an established session dropped: snapshot what the next
 * Welcome should restore, clean up dead media/links, and start the retry
 * loop in the background (it must not block the message queue — the
 * Welcome it waits for is delivered through that very queue). */
async function beginReconnect(generation: number): Promise<void> {
  if (generation !== activeGeneration) return;
  const before = session.get();
  if (before.status === 'online' && before.addr === 'p2p') {
    const plan = takeSuccession();
    if (!plan || !lastConnectParams) {
      await teardown(tr('Соединение с хостом закрыто'), generation);
      return;
    }
    const token = ++reconnectToken;
    void migrateHost(plan, token).catch((e) => {
      if (token !== reconnectToken) return;
      console.error('host migration failed', e);
      void teardown(tr('Не удалось передать роль хоста'), activeGeneration);
    });
    return;
  }
  if (before.status !== 'online' || !lastConnectParams) {
    await teardown(tr('Соединение закрыто'), generation);
    return;
  }
  if (!(await suspendSession(tr('Соединение потеряно')))) return;
  const token = ++reconnectToken;
  void reconnectLoop(token).catch((e) => {
    console.error('reconnect loop failed', e);
    if (token === reconnectToken && session.get().status === 'reconnecting') {
      void teardown(tr('Не удалось восстановить соединение'), activeGeneration);
    }
  });
}

async function suspendSession(message: string): Promise<boolean> {
  const before = session.get();
  restoringSession = true;
  restoreChannelId = before.channel;
  peerPrefsSnapshot = new Map(
    Object.values(peers.get()).map((p) => [
      p.id,
      { volume: p.volume, screenVolume: p.screenVolume, localMuted: p.localMuted }
    ])
  );
  // Invalidate the dead generation before any await.
  activeGeneration = ++sessionGeneration;
  playSound('disconnect');
  session.update((s) => ({
    ...s,
    status: 'reconnecting',
    error: message,
    reconnectAttempt: 1,
    reconnectDelayMs: RECONNECT_DELAYS_MS[0]
  }));
  // Running downloads pause (their `.part` survives for resume after the
  // session is back); outgoing shares die with the socket (Rust clears
  // file tokens on the next connect).
  haltDownloads('pause');
  transfers.update((all) =>
    all.map((t) => {
      if (t.status === 'queued') {
        return { ...t, status: t.received > 0 ? ('paused' as const) : ('offered' as const) };
      }
      if (t.direction === 'out' && t.status === 'offered') return { ...t, status: 'revoked' as const };
      return t;
    })
  );
  await stopRoomMedia();
  // engine.reset() un-deafened the master gain; restore the user's flag.
  // Muted/deafened themselves survive in `local`; camera/screen do not
  // (restarting them needs fresh user consent / a picker, so they stay off).
  engine?.setDeafened(local.get().deafened);
  local.update((l) => ({ ...l, cam: null, screen: null, micAvailable: false, speaking: false, pttDown: false }));
  peers.set({});
  await ipc.disconnect().catch(() => undefined);
  // NOTE: no hostStop here — when we host, the embedded server must stay
  // up so we (and everyone else) can reconnect to it.
  return session.get().status === 'reconnecting';
}

async function republishPacks(ids: string[], token: number): Promise<void> {
  if (ids.length === 0) return;
  await loadLocalStickerPacks();
  for (const pack of localStickerPacks.get()) {
    if (token !== reconnectToken) return;
    if (ids.includes(pack.id)) await publishStickerPack(pack);
  }
}

async function migrateHost(plan: Succession, token: number): Promise<void> {
  const before = session.get();
  const params = lastConnectParams!;
  const oldChannels = channels.get();
  const ownPacks = stickerPacks
    .get()
    .filter((p) => p.owner_client_id === settings.get().clientId)
    .map((p) => p.id);
  const historyKey = historyKeyFor(before);
  releaseGuestLink();
  const suspended = await suspendSession(
    plan.me
      ? tr('Хост вышел — роль хоста переходит к вам…')
      : tr('Хост вышел — переходим к новому хосту…')
  );
  if (!suspended || token !== reconnectToken) return;

  if (plan.me) {
    if (settings.get().localNetworkOnly) {
      await teardown(tr('Передача роли хоста отменена'), activeGeneration);
      return;
    }
    const hostParams: ConnectParams = {
      addr: '',
      name: params.name,
      password: params.password,
      host: true,
      port: DEFAULT_PORT,
      serverName: before.serverName,
      roomIcon: before.roomIcon,
      channels: oldChannels
    };
    lastConnectParams = hostParams;
    session.update((s) => ({ ...s, hosting: true, inviteCode: '', historyKey }));
    for (let i = 0; i < 3; i += 1) {
      const generation = ++sessionGeneration;
      activeGeneration = generation;
      let outcome: 'welcome' | 'failed' | 'aborted' = 'failed';
      try {
        outcome = await attemptReconnectOnce(hostParams, generation);
      } catch (e) {
        console.error('host takeover failed', e);
        hostParams.port = 0;
      }
      if (token !== reconnectToken) return;
      if (outcome !== 'welcome') continue;
      const promoted = await promoteStandby(`ws://${session.get().addr}/ws`, {
        public: plan.public,
        name: before.serverName,
        passwordProtected: before.passwordProtected
      });
      if (token !== reconnectToken) return;
      notice(
        promoted
          ? tr('Теперь вы хост комнаты')
          : tr('Вы хост комнаты, но запасной код потерян — создайте новое приглашение')
      );
      await republishPacks(ownPacks, token);
      return;
    }
    await teardown(tr('Не удалось запустить комнату на этом компьютере'), activeGeneration);
    return;
  }

  for (let i = 0; i < MIGRATION_DELAYS_MS.length; i += 1) {
    session.update((s) => ({
      ...s,
      reconnectAttempt: i + 1,
      reconnectDelayMs: MIGRATION_DELAYS_MS[i]
    }));
    await sleepCountdown(MIGRATION_DELAYS_MS[i], token);
    if (token !== reconnectToken) return;
    try {
      await joinRoom(plan.code);
    } catch (e) {
      if (token !== reconnectToken) return;
      console.warn('join of the new host failed', e);
      continue;
    }
    const dc = getActiveP2pChannel();
    if (token !== reconnectToken || !dc) return;
    const generation = ++sessionGeneration;
    activeGeneration = generation;
    session.update((s) => ({ ...s, inviteCode: plan.code }));
    const welcomed = waitForWelcome(generation);
    setP2pTransport(dc, generation);
    const profile = settings.get();
    await post({
      type: 'hello',
      payload: {
        name: params.name,
        proof: null,
        avatar: profile.avatar,
        about: profile.about,
        color: '',
        client_id: profile.clientId
      }
    });
    if (await welcomed) {
      await republishPacks(ownPacks, token);
      return;
    }
    if (token !== reconnectToken) return;
    activeGeneration = ++sessionGeneration;
    await ipc.disconnect().catch(() => undefined);
    if (token !== reconnectToken) return;
    releaseGuestLink();
  }
  await teardown(tr('Не удалось перейти к новому хосту'), activeGeneration);
}

/** Manual reconnect (Settings → «Сеть»): drop the current socket and run
 * the same restore-and-retry loop a network drop would trigger, so the
 * retry re-reads the current network settings (TURN, локальная сеть).
 * No-ops outside a live WebSocket session: P2P room-code sessions cannot
 * re-pair by themselves, and an ongoing reconnect already has a loop. */
export async function forceReconnect(): Promise<void> {
  const s = session.get();
  if (s.status !== 'online' || s.addr === 'p2p' || !lastConnectParams) return;
  await beginReconnect(activeGeneration);
}

let inviteNonce = 0;

/** A `lanvoice://join/<code>` deep link arrived (cold launch arg pulled at
 * init, or forwarded by a second process while we run). Parking the code
 * in `pendingInvite` hands it to the connect screen, which switches to
 * the by-code tab and joins — the manual path, so password prompts and
 * errors behave exactly as if the user typed the code. The connect screen
 * then asks the user to confirm before anything is joined. Links arriving
 * while a session is live/busy are dropped with a notice instead of
 * queueing a surprise join after a later disconnect. */
function routeInviteCode(raw: string): void {
  const code = normalizeRoomCode(raw);
  if (!code) return;
  if (session.get().status !== 'idle') {
    notice(
      tr('Вы уже подключаетесь или находитесь в комнате — выйдите из неё, чтобы зайти по ссылке-приглашению')
    );
    return;
  }
  pendingInvite.set({ code, nonce: ++inviteNonce });
}

export async function init(): Promise<void> {
  if (started) return;
  started = true;
  setMusicHandlers({ onEnded: onMusicEnded, onError: onMusicPlayerError });
  // The YouTube integration (incl. the yt-dlp download) runs only
  // while experimental features are enabled inside developer mode.
  // Warm the extractor when they are (first run only; cached after),
  // so the first track in a room never waits on an 18 MB download;
  // disabling them mid-session stops local playback and leaves the
  // music view.
  let ytWarmed = false;
  let experimentalOn = experimentalFeaturesEnabled(settings.get());
  const warmYt = () => {
    if (ytWarmed) return;
    ytWarmed = true;
    void ipc.ytWarmup().catch(() => undefined);
  };
  if (experimentalOn) warmYt();
  // Re-evaluated on settings changes and when the debug-key check lands
  // after startup (effective developer mode depends on both).
  const syncExperimental = () => {
    const on = experimentalFeaturesEnabled(settings.get());
    if (on === experimentalOn) return;
    experimentalOn = on;
    if (on) {
      warmYt();
    } else {
      musicListening.set(false);
      engineSetListening(false);
      if (chatView.get() === 'music') chatView.set('channel');
    }
  };
  settings.subscribe(syncExperimental);
  debugKeyPresent.subscribe(syncExperimental);
  void syncDownloadDir();
  await ipc.onMessage((env, generation) => {
    queue = queue
      .then(() => {
        if (generation !== activeGeneration) return;
        return handle(env);
      })
      .catch((e) => console.error('handler failed', e));
  });
  await ipc.onClosed((generation) => {
    queue = queue
      .then(async () => {
        if (generation !== activeGeneration) return;
        const status = session.get().status;
        if (status === 'reconnecting') {
          // An attempt's socket closed: fail that attempt, the loop backs off.
          settleAttempt(false);
          return;
        }
        if (status === 'online') {
          await beginReconnect(generation);
          return;
        }
        await teardown(tr('Соединение закрыто'), generation);
      })
      .catch((e) => console.error(e));
  });
  if ('mediaDevices' in navigator && 'addEventListener' in navigator.mediaDevices) {
    navigator.mediaDevices.addEventListener('devicechange', () => {
      void onDevicesChanged();
    });
  }
  // An AudioContext suspended by system sleep does not recover on its own;
  // resume it when the user returns. Regaining window focus also drops a
  // possibly stuck PTT press (a lost key-up would leave the mic open).
  const resumeAudio = (): void => {
    void engine?.resume().catch(() => undefined);
  };
  window.addEventListener('pointerdown', resumeAudio);
  window.addEventListener('focus', () => {
    resumeAudio();
    setPtt(false);
    unread.set(0);
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      resumeAudio();
      unread.set(0);
    }
  });
  // Tray/menu and badge plumbing: the tray mirrors mute/deafen/unread,
  // and its clicks come back here as toggles of the same local state.
  local.subscribe(syncTrayState);
  session.subscribe(syncTrayState);
  locale.subscribe(syncTrayState);
  unread.subscribe((n) => {
    syncTrayState();
    document.title = n > 0 ? `(${n > 99 ? '99+' : n}) LanVoice` : 'LanVoice';
  });
  void compactStoredHistories();
  chat.subscribe(queueHistorySave);
  transfers.subscribe(queueHistorySave);
  await ipc.onTrayToggle((kind) => {
    const status = session.get().status;
    if (status !== 'online' && status !== 'reconnecting') return;
    if (kind === 'mute') toggleMute();
    else toggleDeafen();
  });
  // Invite deep links: listen first (a link can land any moment), then
  // pull a code a cold launch may have stashed before we existed.
  await ipc
    .onInviteLink((code) => routeInviteCode(code))
    .catch(() => undefined);
  const launchedInvite = await ipc.takePendingInvite().catch(() => null);
  if (launchedInvite) routeInviteCode(launchedInvite);
  void ensureNotificationPermission();
  await ipc.onFileProgress((p) => {
    transfers.update((all) =>
      all.map((t) =>
        t.id === p.id ? { ...t, status: 'downloading', received: p.received, size: p.total || t.size } : t
      )
    );
  });
  await ipc.onFileDone((p) => {
    transfers.update((all) =>
      all.map((t) =>
        t.id === p.id ? { ...t, status: 'done', path: p.path, received: t.size } : t
      )
    );
  });
  await ipc.onFileError((p) => {
    transfers.update((all) =>
      all.map((t) => (t.id === p.id ? { ...t, status: 'error', error: p.message } : t))
    );
  });
}

/** Resolve user input to a `ws` target (and, when hosting, make sure the
 * embedded server is running). Returns null when this generation was
 * superseded while awaiting. On reconnect attempts the server is usually
 * still up, so "already running" reuses it instead of failing. */
async function resolveConnectAddr(
  o: ConnectParams,
  generation: number
): Promise<{ addr: string; shareAddr: string } | null> {
  let addr = o.addr.trim();
  let shareAddr = '';
  addr = addr
    .replace(/^wss?:\/\//i, '')
    .replace(/\/ws\/?$/, '')
    .trim();
  if (o.host) {
    let startedHere = false;
    let port = o.port;
    try {
      port = await ipc.hostStart(
        o.port,
        o.password || null,
        o.serverName || null,
        // Designates this client (by stable client_id) as the room
        // admin on the embedded server we are about to start.
        settings.get().clientId,
        o.channels,
        o.roomIcon ?? settings.get().roomIcon
      );
      startedHere = true;
      o.port = port;
    } catch (e) {
      if (!String(e).includes('Сервер уже запущен')) throw e;
    }
    if (generation !== activeGeneration) {
      if (startedHere) await ipc.hostStop().catch(() => undefined);
      return null;
    }
    addr = `127.0.0.1:${port}`;
    shareAddr = `${(await ipc.localIp()) || '127.0.0.1'}:${port}`;
    if (generation !== activeGeneration) {
      if (startedHere) await ipc.hostStop().catch(() => undefined);
      return null;
    }
  } else if (!/:\d+$/.test(addr) && !addr.endsWith(']')) {
    addr = `${addr}:${DEFAULT_PORT}`;
  }
  return { addr, shareAddr };
}

/** Open the signaling socket (Hello is sent by the Rust side once the
 * WebSocket handshake completes). Returns false when superseded mid-way;
 * throws on connect errors. The Welcome itself arrives asynchronously. */
async function openSocket(o: ConnectParams, generation: number): Promise<boolean> {
  const target = await resolveConnectAddr(o, generation);
  if (!target) return false;
  session.update((s) => ({ ...s, addr: target.addr, shareAddr: target.shareAddr }));
  const profile = settings.get();
  await ipc.connect(
    target.addr,
    o.name,
    profile.avatar,
    profile.about,
    '',
    profile.clientId,
    generation
  );
  return generation === activeGeneration;
}

export async function connect(o: {
  addr: string;
  name: string;
  password: string;
  host: boolean;
  port: number;
  serverName?: string;
}): Promise<void> {
  if (session.get().status !== 'idle') return;
  cancelReconnect();
  clearRestoreState();
  const generation = ++sessionGeneration;
  activeGeneration = generation;
  const name = o.name.trim() || 'User';
  // Remembered verbatim so a later drop can re-open the same session.
  lastConnectParams = { ...o, name, serverName: (o.serverName ?? '').trim().slice(0, 48) };
  // Mark connecting synchronously so a second click cannot start a rival
  // connection attempt while we await below.
  session.set({ ...initialSession, status: 'connecting', hosting: o.host, meName: name });
  const eng = ensureEngine();
  unlockSounds();
  try {
    await eng.resume();
    if (generation !== activeGeneration) return;
    await openSocket(lastConnectParams, generation);
  } catch (e) {
    await teardown(String(e), generation);
  }
}

/** Guest side of a P2P room-code join: the DataChannel (already open) is
 * attached as the transport and we Hello through it to the host's
 * embedded room server, exactly like a LAN WebSocket session. */
export async function connectP2p(nameRaw: string, password: string): Promise<void> {
  if (session.get().status !== 'idle') return;
  const dc = getActiveP2pChannel();
  if (!dc) return;
  cancelReconnect();
  clearRestoreState();
  const generation = ++sessionGeneration;
  activeGeneration = generation;
  const name = nameRaw.trim() || 'User';
  lastConnectParams = {
    addr: 'p2p',
    name,
    password,
    host: false,
    port: 7777,
    serverName: ''
  };
  session.set({
    ...initialSession,
    status: 'connecting',
    hosting: false,
    meName: name,
    addr: 'p2p',
    inviteCode: getActiveRoomCode()
  });
  setP2pTransport(dc, generation);
  const eng = ensureEngine();
  unlockSounds();
  try {
    await eng.resume();
    if (generation !== activeGeneration) return;
    const profile = settings.get();
    await post({
      type: 'hello',
      payload: {
        name,
        proof: null,
        avatar: profile.avatar,
        about: profile.about,
        color: '',
        client_id: profile.clientId
      }
    });
  } catch (e) {
    await teardown(String(e), generation);
  }
}

export async function leave(): Promise<void> {
  await teardown(null, activeGeneration);
}

/** Exit LanVoice completely (same as the tray's «Выход»). Unlike closing
 * the window — which main.rs intercepts to hide into the tray — this
 * terminates the process, tray icon included. */
export async function quitApp(): Promise<void> {
  if (session.get().hosting) await announceHostLeaving();
  if (isTauri()) {
    await exit(0).catch(() => undefined);
    return;
  }
  window.close();
}

export function joinChannel(id: string): void {
  if (id !== session.get().channel) void post({ type: 'join_channel', payload: { channel: id } });
}

export async function changeRoomIcon(icon: string): Promise<void> {
  const s = session.get();
  if (!s.hosting || !s.admin || s.status !== 'online' || safeRoomIcon(icon) !== icon) {
    throw new Error(tr('Иконку может изменить только подключённый хост.'));
  }
  if (!(await post({ type: 'room_icon', payload: { icon } }))) {
    throw new Error(tr('Иконка не отправлена. Проверьте подключение.'));
  }
}

export function createChannel(name: string): void {
  const clean = name.trim();
  if (clean) void post({ type: 'create_channel', payload: { name: clean } });
}

export function deleteChannel(id: string): void {
  void post({ type: 'delete_channel', payload: { channel: id } });
}

export function toggleMute(): void {
  if (session.get().serverMuted) {
    notice(tr('Администратор отключил вам микрофон'));
    return;
  }
  local.update((l) => ({ ...l, muted: !l.muted }));
  applyGate();
  void broadcastState();
}

export function toggleDeafen(): void {
  local.update((l) => ({ ...l, deafened: !l.deafened }));
  engine?.setDeafened(local.get().deafened);
  applyGate();
  void broadcastState();
}

/** Flip the participants overlay setting. Shared by the overlay hotkey
 * (registerBindings) and the ControlBar pin button; the settings store
 * subscription in core/overlay.ts does the window show/hide. */
export function toggleOverlay(): void {
  settings.update((s) => ({ ...s, overlayEnabled: !s.overlayEnabled }));
}

export async function toggleCamera(): Promise<void> {
  return serializeMedia(toggleCameraLocked);
}

async function toggleCameraLocked(): Promise<void> {
  if (local.get().cam) {
    // Clear onended first so stopping the tracks does not re-enter here.
    camStream?.getTracks().forEach((t) => {
      t.onended = null;
    });
    stopStream(camStream);
    camStream = null;
    local.update((l) => ({ ...l, cam: null }));
    clearBroadcastViewers('cam');
    rtc?.setCamera(null);
    playSound('cameraStop');
  } else {
    try {
      camStream = await acquireCamera(settings.get());
    } catch (e) {
      notice(tr('Камера недоступна: {error}', { error: errorText(e) }));
      return;
    }
    const track = camStream.getVideoTracks()[0];
    track.onended = () => {
      if (local.get().cam) void toggleCamera();
    };
    local.update((l) => ({ ...l, cam: camStream }));
    // Same permission-gated enumeration as the mic: refresh so device
    // labels/ids appear in pickers right after the grant.
    await refreshDevices();
    // Fresh broadcast: forget anyone who watched a previous camera session.
    clearBroadcastViewers('cam');
    rtc?.setCamera(track);
    playSound('cameraStart');
  }
  await broadcastState();
}

/** Local UI sounds must not be played while our screen share transmits
 * system audio, or viewers would hear them through the loopback capture.
 * (Voices are subtracted from the share by the audio engine instead.) */
function syncOwnSoundSuppression(): void {
  const sharingWithAudio =
    local.get().screen !== null &&
    !screenOwnAudioRestricted &&
    (screenStream?.getAudioTracks().length ?? 0) > 0 &&
    settings.get().screenAudio;
  setLocalSoundsSuppressed(sharingWithAudio);
}

async function stopScreenLocked(): Promise<void> {
  if (!screenStream) return;
  screenStream.getTracks().forEach((t) => {
    t.onended = null;
  });
  stopStream(screenStream);
  screenStream = null;
  screenOwnAudioRestricted = false;
  engine?.stopProcessedScreenAudio();
  local.update((l) => ({ ...l, screen: null }));
  clearBroadcastViewers('screen');
  rtc?.setScreen(null, null);
  setLocalSoundsSuppressed(false);
  playSound('streamStop');
  await broadcastState();
}

async function stopScreen(): Promise<void> {
  return serializeMedia(stopScreenLocked);
}

export async function toggleScreen(): Promise<void> {
  return serializeMedia(toggleScreenLocked);
}

/** How long the native screen-picker may stay unanswered before we treat
 * it as wedged (see toggleScreenLocked). */
const SCREEN_PICKER_TIMEOUT_MS = 60_000;

async function toggleScreenLocked(): Promise<void> {
  if (local.get().screen) {
    await stopScreenLocked();
    return;
  }
  const quality = effectiveScreenQuality();
  const wantAudio = settings.get().screenAudio;
  // The picker is native Chromium/WebView2 UI outside our JS. Occasionally
  // it wedges — an invisible modal grab, or a getDisplayMedia promise that
  // never settles after cancel — and without a timeout that pending
  // promise would wedge serializeMedia's queue forever: every later
  // camera/screen/mic-restart operation would hang behind it.
  const acquiring = acquireScreen(quality, wantAudio);
  let pickerTimer: number | undefined;
  try {
    screenStream = await Promise.race([
      acquiring,
      new Promise<never>((_, reject) => {
        pickerTimer = window.setTimeout(
          () => reject(new DOMException('timeout', 'TimeoutError')),
          SCREEN_PICKER_TIMEOUT_MS
        );
      })
    ]);
  } catch (e) {
    if (e instanceof DOMException && e.name === 'TimeoutError') {
      // A late resolution must not leak a live capture nobody owns.
      acquiring.then(
        (s) => stopStream(s),
        () => undefined
      );
      notice(
        tr('Окно выбора экрана не ответило. Если оно где-то открыто — закройте его (Alt+Tab) и попробуйте ещё раз.')
      );
    } else if (!(e instanceof DOMException && e.name === 'NotAllowedError')) {
      notice(tr('Не удалось начать демонстрацию экрана: {error}', { error: errorText(e) }));
    }
    // The native picker can leave the renderer with a stuck mouse button
    // (the pointerup of the launching click happened while the picker was
    // modal): I-beam cursor, further clicks eaten as a text-selection
    // drag. Clear the selection and cycle focus as a best-effort reset —
    // a still-open invisible picker itself can only be closed via Alt+Tab.
    window.getSelection()?.removeAllRanges();
    window.blur();
    window.focus();
    return;
  } finally {
    window.clearTimeout(pickerTimer);
  }
  const video = screenStream.getVideoTracks()[0];
  const audio = screenStream.getAudioTracks()[0] ?? null;
  if (wantAudio && !audio) {
    notice(tr('Системный звук недоступен для этого источника — трансляция без звука'));
  }
  // Strip this app's own playback (remote voices, mic monitor) out of the
  // captured system audio: viewers otherwise hear themselves echoed back
  // through the share. Falls back to the raw track if processing fails.
  let sendAudio = audio;
  screenOwnAudioRestricted = isOwnAudioRestricted(audio);
  console.info('[screen-audio] restrictOwnAudio applied:', screenOwnAudioRestricted);
  if (audio && wantAudio && engine && !screenOwnAudioRestricted) {
    try {
      sendAudio = await engine.processScreenAudio(audio);
    } catch (e) {
      console.warn('Loopback cleanup unavailable — sending raw system audio', e);
      sendAudio = audio;
    }
  }
  video.contentHint = quality.hint;
  video.onended = () => {
    void stopScreen();
  };
  local.update((l) => ({ ...l, screen: screenStream }));
  // Fresh broadcast: forget anyone who watched a previous share.
  clearBroadcastViewers('screen');
  rtc?.setScreenQuality(quality.bitrate, quality.fps, quality.height);
  rtc?.setScreenAudioEnabled(settings.get().screenAudio);
  rtc?.setScreen(video, sendAudio);
  syncOwnSoundSuppression();
  playSound('streamStart');
  await broadcastState();
}

/** Left-clicking a user (chat author, stream-offer card or channel-tree
 * participant) opens a DM conversation with them. */
export function openDmWith(peerId: string): void {
  if (!peerId) return;
  dmTarget.set(peerId);
  chatView.set('dm');
}

export function watch(id: string, on: boolean): void {
  patchPeer(id, { watching: on });
  void post({ type: 'watch', payload: { to: id, from: '', watch: on, media: 'screen' } });
}

export function watchCam(id: string, on: boolean): void {
  patchPeer(id, { camWatching: on });
  void post({ type: 'watch', payload: { to: id, from: '', watch: on, media: 'cam' } });
}

export function setVolume(id: string, value: number): void {
  engine?.setVolume(id, value);
  patchPeer(id, { volume: value });
  persistPeerAudio(id);
}

/** Volume of a peer's screen-share audio channel (`${id}:screen` in the
 * audio engine), kept apart from their microphone volume. */
export function setScreenVolume(id: string, value: number): void {
  engine?.setVolume(`${id}:screen`, value);
  patchPeer(id, { screenVolume: value });
  persistPeerAudio(id);
}

export function setLocalMute(id: string, on: boolean): void {
  engine?.setLocalMuted(id, on);
  patchPeer(id, { localMuted: on });
  persistPeerAudio(id);
}

export function serverMute(id: string, muted: boolean): void {
  void post({ type: 'server_mute', payload: { target: id, muted } });
}

const typingSentAt = new Map<string, number>();

/** Notify the channel (to = null) or one peer (DM) that we are typing.
 * Throttled to one notice per target per 2 s; receivers expire the
 * indicator after TYPING_TTL_MS, so steady typing keeps it alive. */
export function sendTyping(to: string | null): void {
  if (session.get().status !== 'online') return;
  const key = to ?? '';
  const now = Date.now();
  if (now - (typingSentAt.get(key) ?? 0) < 2000) return;
  typingSentAt.set(key, now);
  void post({ type: 'typing', payload: { to: key, from: '' } });
}

/** Apply one server reaction toggle to its chat item (channel or DM —
 * both live in the single `chat` store). The reactor set is deduped by
 * stable client id, so a repeated frame never double-counts. */
function onReaction(p: Payload<'reaction'>): void {
  if (!p.id || !p.emoji || !p.client_id) return;
  let changed = false;
  chat.update((items) =>
    items.map((item) => {
      if (item.id !== p.id) return item;
      const reactions = (item.reactions ?? []).map((r) => ({ emoji: r.emoji, by: [...r.by] }));
      let entry = reactions.find((r) => r.emoji === p.emoji);
      if (!entry) {
        if (!p.added) return item;
        entry = { emoji: p.emoji, by: [] };
        reactions.push(entry);
      }
      const at = entry.by.indexOf(p.client_id);
      if (p.added && at < 0) entry.by.push(p.client_id);
      if (!p.added && at >= 0) entry.by.splice(at, 1);
      // One reaction per person per message (server-enforced; also
      // self-heals chips persisted before the rule existed): an
      // addition withdraws the same reactor from every other emoji.
      if (p.added) {
        for (const other of reactions) {
          if (other === entry) continue;
          const mineAt = other.by.indexOf(p.client_id);
          if (mineAt >= 0) other.by.splice(mineAt, 1);
        }
      }
      changed = true;
      return {
        ...item,
        reactions: reactions.filter((r) => r.by.length > 0)
      };
    })
  );
  if (changed) queueHistorySave();
}

/** Toggle my reaction on a message. The server stamps identity and
 * broadcasts the authoritative toggle; chips update from that echo. */
export function sendReaction(id: string, emoji: string): void {
  if (!id || !emoji) return;
  void post({ type: 'react', payload: { id, emoji } });
}

export async function sendChat(text: string, reply?: ReplyInfo | null): Promise<boolean> {
  const clean = text.trim();
  if (!clean) return false;
  const ok = await post({
    type: 'send_chat',
    payload: { text: clean, sticker: null, reply: reply ?? null }
  });
  if (!ok) notice(tr('Сообщение не отправлено: нет соединения'));
  return ok;
}

export async function sendDirect(
  to: string,
  text: string,
  reply?: ReplyInfo | null
): Promise<boolean> {
  const clean = text.trim();
  if (!clean) return false;
  const ok = await post({
    type: 'send_direct',
    payload: { to, text: clean, sticker: null, reply: reply ?? null }
  });
  if (!ok) notice(tr('Сообщение не отправлено: нет соединения'));
  return ok;
}

/** Send a sticker as a chat message (channel when `to` is null, DM
 * otherwise). The image travels inline, so every recipient renders it
 * immediately — no file transfer, and it persists in chat history. */
export async function sendStickerMessage(
  sticker: StickerInfo,
  to: string | null,
  reply?: ReplyInfo | null
): Promise<boolean> {
  const cleanSticker = safeSticker(sticker);
  if (!cleanSticker) {
    notice(tr('Этот стикер не помещается в одно сообщение и не может быть отправлен'));
    return false;
  }
  const ok = to
    ? await post({
        type: 'send_direct',
        payload: { to, text: '', sticker: cleanSticker, reply: reply ?? null }
      })
    : await post({
        type: 'send_chat',
        payload: { text: '', sticker: cleanSticker, reply: reply ?? null }
      });
  if (!ok) notice(tr('Стикер не отправлен: нет соединения'));
  return ok;
}

function waitForPublishedStickers(packId: string, ids: string[], timeoutMs: number): Promise<string[]> {
  const missing = () => {
    const pack = stickerPacks.get().find((p) => p.id === packId);
    const have = new Set(pack?.stickers.map((s) => s.id) ?? []);
    return ids.filter((id) => !have.has(id));
  };
  return new Promise((resolve) => {
    let timer = 0;
    let unsubscribe = () => {};
    const finish = () => {
      window.clearTimeout(timer);
      unsubscribe();
      resolve(missing());
    };
    timer = window.setTimeout(finish, timeoutMs);
    unsubscribe = stickerPacks.subscribe(() => {
      if (missing().length === 0) queueMicrotask(finish);
    });
  });
}

/** Publish a local sticker pack to the room, one sticker per message
 * (a whole pack would exceed the WebSocket frame cap). The first
 * delta replaces the server's copy, so republishing after edits is exact.
 * The server stamps ownership itself; everyone in the room then sees the
 * pack in their picker and receives every sent sticker inline. */
export async function publishStickerPack(pack: LocalStickerPack): Promise<boolean> {
  if (session.get().status !== 'online') {
    notice(tr('Публикация стикеров доступна после подключения к комнате'));
    return false;
  }
  const stickers = pack.stickers
    .map((s) => safeSticker(s))
    .filter((s): s is StickerInfo => s !== null);
  const base = { pack_id: pack.id, pack_name: pack.name };
  const first = await post({
    type: 'sticker_pack_upsert',
    payload: {
      ...base,
      sticker: stickers[0] ?? null,
      remove_sticker_id: '',
      replace: true,
      deleted: false
    }
  });
  if (!first) {
    notice(tr('Стикерпак не опубликован: нет соединения'));
    return false;
  }
  for (const sticker of stickers.slice(1)) {
    const ok = await post({
      type: 'sticker_pack_upsert',
      payload: { ...base, sticker, remove_sticker_id: '', replace: false, deleted: false }
    });
    if (!ok) {
      notice(tr('Публикация стикерпака оборвалась — попробуйте ещё раз'));
      return false;
    }
  }
  const totalChars = stickers.reduce((sum, s) => sum + s.image.length, 0);
  const lost = await waitForPublishedStickers(
    pack.id,
    stickers.map((s) => s.id),
    15_000 + Math.ceil(totalChars / 400)
  );
  if (lost.length > 0) {
    notice(
      tr('Сервер принял не все стикеры ({accepted} из {total}). Возможно, в комнате исчерпан лимит объёма стикеров — уберите самые тяжёлые гифки и повторите', { accepted: stickers.length - lost.length, total: stickers.length })
    );
    return false;
  }
  return true;
}

/** Remove a published pack from the room (server only accepts the owner). */
export async function unpublishStickerPack(packId: string): Promise<boolean> {
  if (session.get().status !== 'online') {
    notice(tr('Снятие публикации доступно после подключения к комнате'));
    return false;
  }
  const ok = await post({
    type: 'sticker_pack_upsert',
    payload: {
      pack_id: packId,
      pack_name: '',
      sticker: null,
      remove_sticker_id: '',
      replace: false,
      deleted: true
    }
  });
  if (!ok) notice(tr('Не удалось снять публикацию: нет соединения'));
  return ok;
}

/** Send a pasted image blob (e.g. a screenshot) through the normal file
 * offer path so it lands in the current channel/DM like any other file. */
export async function sendPastedImage(blob: Blob, to: string | null): Promise<void> {
  try {
    const ext = (blob.type.split('/')[1] ?? 'png').replace('+xml', '').toLowerCase();
    const data = new Uint8Array(await blob.arrayBuffer());
    const path = await ipc.savePastedImage(data, ext === 'jpeg' ? 'jpg' : ext);
    await sendFiles([path], to);
  } catch (e) {
    notice(tr('Не удалось отправить снимок экрана: {error}', { error: errorText(e) }));
  }
}

/** A just-picked file, shown in chat immediately while the Rust side is
 * still hashing it (for a 2 GB file that can take a while — before, the
 * card only appeared once the offer existed, looking like nothing was
 * happening at all). */
function pendingTransfer(path: string, to: string | null): Transfer {
  const ses = session.get();
  return {
    id: `preparing-${uid()}`,
    name: path.split(/[\\/]/).pop() || path,
    size: 0,
    from: ses.meId,
    fromName: ses.meName,
    to: to ?? '',
    toName: to ? (peers.get()[to]?.name ?? '?') : '',
    channel: to ? undefined : ses.channel,
    direction: 'out',
    urls: [],
    fingerprint: '',
    hash: '',
    status: 'preparing',
    received: 0,
    path,
    error: '',
    ts: Date.now()
  };
}

async function shareOffer(path: string): Promise<FileOffer> {
  const online = session.get().addr === 'p2p';
  const base = online
    ? await ipc.shareFileP2p(path)
    : await ipc.shareFile(path).catch(() => ipc.shareFileP2p(path));
  const marker = `p2p:${base.id}`;
  const urls = Array.isArray(base.urls) ? base.urls : [];
  return { ...base, urls: urls.includes(marker) ? urls : [...urls, marker] };
}

async function sharePending(pending: Transfer, to: string | null): Promise<void> {
  try {
    const offer = await shareOffer(pending.path);
    const transfer: Transfer = {
      ...pending,
      id: offer.id,
      name: offer.name,
      size: offer.size,
      urls: Array.isArray(offer.urls) ? offer.urls : [],
      fingerprint: normalizeFingerprint(offer.fingerprint ?? ''),
      hash: normalizeFingerprint(offer.hash ?? ''),
      status: 'offered'
    };
    transfers.update((all) => all.map((x) => (x.id === pending.id ? transfer : x)));
    if (/\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(offer.name)) {
      ipc
        .cacheImage(pending.path)
        .then((preview) => patchTransfer(offer.id, { preview }))
        .catch(() => undefined);
    }
    await post({ type: 'file_offer', payload: { offer, to } });
  } catch (e) {
    patchTransfer(pending.id, { status: 'error', error: String(e) });
  }
}

export async function sendFiles(paths: string[], to: string | null = null): Promise<void> {
  if (!paths.length) return;
  // Show every picked file up front, then prepare them one by one.
  const pendings = paths.map((path) => pendingTransfer(path, to));
  transfers.update((all) => [...pendings, ...all]);
  for (const pending of pendings) {
    await sharePending(pending, to);
  }
}

export async function pickFilesFor(to: string | null): Promise<void> {
  const picked = await open({ multiple: true, directory: false });
  if (picked && picked.length > 0) await sendFiles(picked, to);
}

export async function pickFiles(): Promise<void> {
  await pickFilesFor(null);
}

/** At most this many downloads fetch at once; the rest wait in queue. */
const MAX_PARALLEL_DOWNLOADS = 3;
const activeDownloads = new Set<string>();
const downloadQueue: string[] = [];

function patchTransfer(id: string, patch: Partial<Transfer>): void {
  transfers.update((all) => all.map((x) => (x.id === id ? { ...x, ...patch } : x)));
}

function dequeue(id: string): void {
  const i = downloadQueue.indexOf(id);
  if (i >= 0) downloadQueue.splice(i, 1);
}

/** Pause (keep `.part`) or cancel (discard it) every running download and
 * drop the queue — used on leave (cancel) and on a reconnect drop (pause,
 * so the transfers can resume after the session is restored). */
function haltDownloads(mode: 'pause' | 'cancel'): void {
  for (const id of activeDownloads) {
    void (mode === 'pause' ? pauseAny(id) : cancelAny(id)).catch(
      () => undefined
    );
  }
  downloadQueue.length = 0;
}

function pumpDownloadQueue(): void {
  while (activeDownloads.size < MAX_PARALLEL_DOWNLOADS && downloadQueue.length > 0) {
    const id = downloadQueue.shift()!;
    const t = transfers.get().find((x) => x.id === id);
    if (!t || t.direction !== 'in' || t.status !== 'queued') continue;
    startDownload(t);
  }
}

function offeredP2p(t: Transfer): boolean {
  return t.urls.some((u) => u.startsWith('p2p:'));
}

function offeredHttps(t: Transfer): boolean {
  return t.urls.some((u) => u !== '' && !u.startsWith('p2p:'));
}

async function runDownload(t: Transfer): Promise<DownloadOutcome> {
  const viaP2p = () =>
    p2pDownload(t, (received, total) =>
      patchTransfer(t.id, { status: 'downloading', received, size: total || t.size })
    );
  const viaHttps = () => ipc.downloadFile(t.id, t.urls, t.name, t.fingerprint, t.hash);
  const canP2p = offeredP2p(t);
  if (canP2p && (!offeredHttps(t) || session.get().addr === 'p2p')) return viaP2p();
  if (!canP2p) return viaHttps();
  // HTTPS first (faster on a LAN), DataChannel only as a fallback for
  // failures before any byte arrived — unreachable addresses, bad links.
  // Once this attempt has made progress, an HTTPS failure (hash mismatch,
  // mid-transfer drop) is final: retrying over DC would just re-download
  // (or fail the same integrity check) and bury the real error. The
  // baseline is this attempt's starting offset, so resuming a paused
  // download (received > 0) still counts progress correctly. The Rust
  // side reports progress through file-progress events into the store.
  const startReceived = t.received;
  let httpsErr: unknown;
  try {
    return await viaHttps();
  } catch (e) {
    httpsErr = e;
  }
  const progressed =
    (transfers.get().find((x) => x.id === t.id)?.received ?? startReceived) > startReceived;
  if (progressed) throw httpsErr;
  // The file-error event has already flipped the card to 'error'; clear it
  // so the DC attempt shows as a normal connecting/downloading transfer.
  patchTransfer(t.id, { status: 'downloading', error: '' });
  try {
    return await viaP2p();
  } catch (p2pErr) {
    const text = (e: unknown) => (e instanceof Error ? e.message : String(e));
    const combined = `HTTPS: ${text(httpsErr)}\nP2P: ${text(p2pErr)}`;
    patchTransfer(t.id, { status: 'error', error: combined });
    throw new Error(combined);
  }
}

function pauseAny(id: string): Promise<void> {
  return isP2pDownload(id) ? pauseP2pDownload(id) : ipc.pauseDownload(id);
}

function cancelAny(id: string): Promise<void> {
  return isP2pDownload(id) ? cancelP2pDownload(id) : ipc.cancelDownload(id);
}

function startDownload(t: Transfer): void {
  activeDownloads.add(t.id);
  patchTransfer(t.id, { status: 'downloading', error: '' });
  runDownload(t)
    .then((outcome) => {
      if (outcome.status === 'done') {
        patchTransfer(t.id, { status: 'done', path: outcome.path, received: t.size });
      } else if (outcome.status === 'paused') {
        patchTransfer(t.id, { status: 'paused' });
      } else {
        patchTransfer(t.id, { status: 'cancelled', received: 0 });
      }
    })
    .catch((e) => {
      // The file-error event usually beat us to this; only patch if the
      // transfer is still (unexpectedly) marked downloading.
      const cur = transfers.get().find((x) => x.id === t.id);
      if (cur?.status === 'downloading') {
        patchTransfer(t.id, { status: 'error', error: String(e) });
      }
    })
    .finally(() => {
      activeDownloads.delete(t.id);
      pumpDownloadQueue();
    });
}

/** Start (or resume) a download, respecting the parallel-download limit:
 * beyond it the transfer waits as `queued` and starts automatically. */
export function download(id: string): void {
  const t = transfers.get().find((x) => x.id === id);
  if (!t || t.direction !== 'in') return;
  if (t.status === 'downloading' || t.status === 'queued') return;
  patchTransfer(id, { status: 'queued', error: '' });
  if (!downloadQueue.includes(id)) downloadQueue.push(id);
  pumpDownloadQueue();
}

export async function pauseDownload(id: string): Promise<void> {
  const t = transfers.get().find((x) => x.id === id);
  if (!t) return;
  if (t.status === 'queued') {
    dequeue(id);
    patchTransfer(id, { status: 'paused' });
    return;
  }
  if (t.status !== 'downloading') return;
  // The Rust loop stops between chunks, keeps the `.part`, and resolves
  // with `paused`, which is what flips the status (and frees the slot).
  await pauseAny(id).catch(() => undefined);
}

function sendDecline(t: Transfer): void {
  void post({
    type: 'file_offer_declined',
    payload: { id: t.id, to: t.from, from: '' }
  });
}

/** Decline an offer we never accepted fetch for. The sharer is notified
 * and sees the transfer as declined on their side. */
export function rejectOffer(id: string): void {
  const t = transfers.get().find((x) => x.id === id);
  if (!t || t.direction !== 'in' || t.status === 'downloading') return;
  dequeue(id);
  patchTransfer(id, { status: 'declined', received: 0 });
  // Rejecting after a failed attempt also discards the leftover `.part`.
  void ipc.cancelDownload(id).catch(() => undefined);
  sendDecline(t);
}

/** Cancel whatever stage an incoming transfer is in: a running fetch is
 * aborted and its `.part` discarded by Rust; a paused/queued one is
 * dropped locally (and its `.part` deleted); a never-started offer turns
 * into a decline so the sharer is not left hanging. */
export async function cancelDownload(id: string): Promise<void> {
  const t = transfers.get().find((x) => x.id === id);
  if (!t || t.direction !== 'in') return;
  switch (t.status) {
    case 'offered':
      rejectOffer(id);
      return;
    case 'queued': {
      dequeue(id);
      patchTransfer(id, { status: 'cancelled', received: 0 });
      void ipc.cancelDownload(id).catch(() => undefined);
      if (t.received === 0) sendDecline(t);
      return;
    }
    case 'paused':
      patchTransfer(id, { status: 'cancelled', received: 0 });
      void ipc.cancelDownload(id).catch(() => undefined);
      return;
    case 'downloading':
      // The loop exits as `cancelled`, which patches the status and
      // frees the queue slot.
      await cancelAny(id).catch(() => undefined);
      return;
    default:
      return;
  }
}

export function revealFile(path: string): void {
  void ipc.revealFile(path);
}

/** Open an http(s) link in the system browser. Anchors with target=_blank
 * do nothing inside WebView2, so chat links go through the opener plugin. */
export async function openExternalLink(url: string): Promise<void> {
  try {
    await openUrl(url);
  } catch (e) {
    console.error('openUrl failed', e);
    notice(tr('Не удалось открыть ссылку: {error}', { error: errorText(e) }));
  }
}

/** Open a downloaded/pasted image in its default viewer. */
export async function openLocalFile(path: string): Promise<void> {
  try {
    await openPath(path);
  } catch {
    revealFile(path);
  }
}

export async function revokeShare(id: string): Promise<void> {
  try {
    await ipc.revokeFile(id);
  } catch (e) {
    notice(tr('Не удалось закрыть доступ к файлу: {error}', { error: errorText(e) }));
    return;
  }
  transfers.update((all) =>
    all.map((t) =>
      t.id === id && t.direction === 'out' ? { ...t, status: 'revoked' as const } : t
    )
  );
}

export async function refreshDevices(): Promise<void> {
  try {
    devices.set(await listDevices());
  } catch {
    return;
  }
}

/** Ask for camera permission so enumerateDevices() returns real camera
 * ids/labels (before any grant they come back empty), then refresh the
 * device list. Returns false when permission was denied/unavailable. */
export async function ensureCameraPermission(): Promise<boolean> {
  try {
    await requestCameraPermission();
  } catch {
    return false;
  }
  await refreshDevices();
  return true;
}

/** Mic counterpart of ensureCameraPermission (first-run permissions step). */
export async function ensureMicPermission(): Promise<boolean> {
  try {
    await requestMicPermission();
  } catch {
    return false;
  }
  await refreshDevices();
  return true;
}

async function restartMic(): Promise<void> {
  return serializeMedia(restartMicLocked);
}

async function restartMicLocked(): Promise<void> {
  if (session.get().status !== 'online' && !micTesting) return;
  await startMic();
  await refreshDevices();
}

async function onDevicesChanged(): Promise<void> {
  await refreshDevices();
  if (session.get().status !== 'online') return;
  notice(tr('Изменился список устройств ввода/вывода'));
  const micTrack = micStream?.getAudioTracks()[0];
  if (micTrack && micTrack.readyState === 'ended') {
    micStream = null;
    await restartMic();
    return;
  }
  const camTrack = camStream?.getVideoTracks()[0];
  if (camTrack && camTrack.readyState === 'ended' && local.get().cam) {
    camTrack.onended = null;
    stopStream(camStream);
    camStream = null;
    local.update((l) => ({ ...l, cam: null }));
    rtc?.setCamera(null);
    await broadcastState();
  }
}

export async function startMicTest(): Promise<void> {
  micTesting = true;
  if (session.get().status === 'online') return;
  await ensureEngine().resume();
  await startMic();
}

export async function stopMicTest(): Promise<void> {
  micTesting = false;
  engine?.setMonitor(false);
  monitor.set(false);
  if (session.get().status === 'online') return;
  stopStream(micStream);
  micStream = null;
  engine?.setMic(null);
  local.update((l) => ({ ...l, micAvailable: false, speaking: false }));
  meter.set({ db: -100, open: false });
}

export function setMonitor(on: boolean): void {
  engine?.setMonitor(on);
  monitor.set(on);
}

/** Sync the persisted download folder to Rust ('' = built-in default).
 * Best-effort: in a plain browser there is no Rust side to sync to. */
async function syncDownloadDir(): Promise<void> {
  const dir = settings.get().downloadDir;
  try {
    await ipc.setDownloadDir(dir || null);
  } catch {
    // No Tauri backend (browser dev) — downloads are unavailable there anyway.
  }
}

/** Built-in download folder (Downloads/LanVoice) for display in Settings
 * while no custom folder is chosen; '' when unavailable (browser dev). */
export async function getDefaultDownloadDir(): Promise<string> {
  try {
    return await ipc.defaultDownloadDir();
  } catch {
    return '';
  }
}

/** Settings -> Профиль: pick a custom download folder via the native dialog. */
export async function pickDownloadDir(): Promise<void> {
  const picked = await open({ directory: true, multiple: false });
  if (typeof picked === 'string' && picked) {
    await updateSettings({ downloadDir: picked });
  }
}

function pushProfile(): void {
  const s = settings.get();
  void post({
    type: 'update_profile',
    payload: {
      name: s.name.trim() || 'User',
      avatar: s.avatar,
      about: s.about,
      color: '',
      client_id: s.clientId
    }
  });
}

export async function updateSettings(patch: Partial<Settings>): Promise<void> {
  const prev = settings.get();
  const next = { ...prev, ...patch };
  settings.set(next);
  const micChanged =
    prev.micId !== next.micId ||
    prev.echoCancellation !== next.echoCancellation ||
    prev.noiseSuppression !== next.noiseSuppression ||
    prev.autoGain !== next.autoGain;
  if (micChanged) await restartMic();
  if (prev.speakerId !== next.speakerId) {
    const sinkOk = await engine?.setSink(next.speakerId);
    if (sinkOk === false) {
      settings.set({ ...settings.get(), speakerId: prev.speakerId });
      notice(tr('Не удалось переключить устройство вывода звука'));
    }
  }
  if (
    prev.micMode !== next.micMode ||
    prev.pttKey !== next.pttKey ||
    prev.muteKey !== next.muteKey ||
    prev.deafenKey !== next.deafenKey ||
    prev.overlayKey !== next.overlayKey
  ) {
    await registerBindings();
  }
  if (
    prev.micMode !== next.micMode ||
    prev.voiceThresholdDb !== next.voiceThresholdDb ||
    prev.voiceHoldMs !== next.voiceHoldMs ||
    prev.micGain !== next.micGain
  ) {
    applyGate();
  }
  const qualityBefore = resolveScreenQuality(prev);
  const qualityAfter = resolveScreenQuality(next);
  if (
    qualityBefore.height !== qualityAfter.height ||
    qualityBefore.fps !== qualityAfter.fps ||
    qualityBefore.bitrate !== qualityAfter.bitrate ||
    qualityBefore.hint !== qualityAfter.hint
  ) {
    // A preset change re-bases the total budget; per-peer levels stay.
    applyEffectiveQuality();
  }
  if (prev.screenAudio !== next.screenAudio) {
    const audioTrack = screenStream?.getAudioTracks()[0] ?? null;
    if (audioTrack) audioTrack.enabled = next.screenAudio;
    rtc?.setScreenAudioEnabled(next.screenAudio);
    syncOwnSoundSuppression();
    if (next.screenAudio && local.get().screen && !audioTrack) {
      notice(
        tr('Системный звук недоступен для текущего источника — перезапустите трансляцию')
      );
    }
  }
  if (
    session.get().status === 'online' &&
    (prev.name !== next.name || prev.avatar !== next.avatar || prev.about !== next.about)
  ) {
    pushProfile();
  }
  if (prev.cameraId !== next.cameraId && local.get().cam) {
    await toggleCamera();
    await toggleCamera();
  }
  if (prev.downloadDir !== next.downloadDir) {
    await syncDownloadDir();
  }
  if (prev.musicVolume !== next.musicVolume) {
    setMusicPlayerVolume(next.musicVolume);
  }
}
