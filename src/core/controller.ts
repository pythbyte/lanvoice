import { open } from '@tauri-apps/plugin-dialog';
import type { Envelope, MediaState, Message, PeerInfo } from './bindings';
import { AudioEngine } from './audio';
import { bindPtt, unbindPtt } from './hotkeys';
import { ipc } from './ipc';
import {
  acquireCamera,
  acquireMic,
  acquireScreen,
  errorText,
  listDevices,
  stopStream
} from './media';
import { RtcManager, type Role, type SignalData } from './rtc';
import { settings, type Settings } from './settings';
import {
  channels,
  chat,
  devices,
  initialLocal,
  initialSession,
  local,
  peers,
  session,
  transfers,
  type PeerView,
  type Transfer
} from './state';

type Payload<T extends Message['type']> = Extract<Message, { type: T }>['payload'];

const SPEAK_THRESHOLD = 0.02;
const DEFAULT_PORT = 7777;

let engine: AudioEngine | null = null;
let rtc: RtcManager | null = null;
let micStream: MediaStream | null = null;
let camStream: MediaStream | null = null;
let screenStream: MediaStream | null = null;
let queue: Promise<void> = Promise.resolve();
let started = false;
let ticker: number | undefined;
let counter = 0;
// Session generations: every connect attempt gets a fresh generation and
// every network event is tagged with the generation that produced it.
// Events from an older generation (late close, queued messages) are dropped.
let sessionGeneration = 0;
let activeGeneration = 0;
// Serializes camera/screen/mic operations so rapid toggles cannot acquire
// overlapping streams.
let mediaQueue: Promise<void> = Promise.resolve();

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

function uid(): string {
  counter += 1;
  return `${Date.now().toString(36)}-${counter}`;
}

function post(msg: Message): Promise<void> {
  return ipc.send(msg).catch((e) => console.error('send failed', e));
}

function notice(text: string): void {
  chat.update((items) => [
    ...items,
    { id: uid(), from: '', name: '', text, ts: Date.now(), system: true }
  ]);
}

function toView(info: PeerInfo, prev?: PeerView): PeerView {
  return {
    id: info.id,
    name: info.name,
    channel: info.channel,
    state: info.state,
    speaking: prev?.speaking ?? false,
    volume: prev?.volume ?? engine?.getVolume(info.id) ?? 1,
    watching: prev?.watching ?? false,
    cam: prev?.cam ?? null,
    screen: prev?.screen ?? null,
    link: prev?.link ?? 'none'
  };
}

function patchPeer(id: string, patch: Partial<PeerView>): void {
  peers.update((all) => (all[id] ? { ...all, [id]: { ...all[id], ...patch } } : all));
}

function currentState(): MediaState {
  const l = local.get();
  return {
    muted: l.muted || l.deafened,
    deafened: l.deafened,
    camera: l.cam !== null,
    screen: l.screen !== null
  };
}

function broadcastState(): Promise<void> {
  return post({ type: 'set_state', payload: { state: currentState() } });
}

function applyGate(): void {
  const l = local.get();
  const track = micStream?.getAudioTracks()[0];
  if (!track) return;
  track.enabled = !l.muted && !l.deafened && (settings.get().micMode === 'open' || l.pttDown);
}

function setPtt(down: boolean): void {
  local.update((l) => (l.pttDown === down ? l : { ...l, pttDown: down }));
  applyGate();
}

async function registerPtt(): Promise<void> {
  const s = settings.get();
  if (session.get().status !== 'online' || s.micMode !== 'ptt' || !s.pttKey) {
    await unbindPtt();
    setPtt(false);
    return;
  }
  try {
    await bindPtt(s.pttKey, () => setPtt(true), () => setPtt(false));
  } catch (e) {
    notice(`Не удалось назначить клавишу ${s.pttKey}: ${errorText(e)}`);
  }
}

function sync(): void {
  if (!rtc) return;
  const ses = session.get();
  const want = new Set(
    Object.values(peers.get())
      .filter((p) => p.channel === ses.channel && p.id !== ses.meId)
      .map((p) => p.id)
  );
  want.forEach((id) => rtc?.ensure(id));
  for (const id of rtc.ids()) {
    if (!want.has(id)) dropLink(id);
  }
}

function dropLink(id: string): void {
  rtc?.close(id);
  engine?.detach(id);
  engine?.detach(`${id}:screen`);
  patchPeer(id, { cam: null, screen: null, watching: false, link: 'none', speaking: false });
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
    const track = micStream?.getAudioTracks()[0];
    const speaking = !!track && track.enabled && engine.localLevel() > SPEAK_THRESHOLD;
    if (speaking !== local.get().speaking) local.update((l) => ({ ...l, speaking }));
    const current = peers.get();
    let changed = false;
    const next = { ...current };
    for (const id of Object.keys(current)) {
      const p = current[id];
      const active = !p.state.muted && engine.level(id) > SPEAK_THRESHOLD;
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

async function startMic(): Promise<void> {
  try {
    micStream = await acquireMic(settings.get());
  } catch (e) {
    micStream = null;
    notice(`Микрофон недоступен: ${errorText(e)}`);
  }
  engine?.setLocal(micStream);
  local.update((l) => ({ ...l, micAvailable: micStream !== null }));
  applyGate();
}

async function onWelcome(p: Payload<'welcome'>): Promise<void> {
  session.update((s) => ({ ...s, status: 'online', error: null, meId: p.id, channel: p.channel }));
  channels.set(p.channels);
  peers.set(Object.fromEntries(p.peers.map((info) => [info.id, toView(info)])));
  chat.set([]);
  transfers.set([]);

  await startMic();
  try {
    devices.set(await listDevices());
  } catch {
    devices.set({ mics: [], speakers: [], cameras: [] });
  }
  await engine?.setSink(settings.get().speakerId);

  rtc = new RtcManager(p.id, {
    signal: (to, data) => {
      void post({
        type: 'signal',
        payload: { to, from: '', data: data as Record<string, unknown> }
      });
    },
    track: onTrack,
    state: (id, state) => patchPeer(id, { link: state })
  });
  rtc.setMic(micStream?.getAudioTracks()[0] ?? null);

  await broadcastState();
  sync();
  startTicker();
  await registerPtt();
  notice(`Вы подключены как ${session.get().meName}`);
}

function onPeerJoined(info: PeerInfo): void {
  peers.update((all) => ({ ...all, [info.id]: toView(info, all[info.id]) }));
  if (info.channel === session.get().channel) notice(`${info.name} подключился`);
  sync();
}

function onPeerUpdated(info: PeerInfo): void {
  const ses = session.get();
  if (info.id === ses.meId) {
    const moved = ses.channel !== info.channel;
    session.update((s) => ({ ...s, channel: info.channel }));
    if (moved) {
      const name = channels.get().find((c) => c.id === info.channel)?.name ?? info.channel;
      notice(`Вы перешли в канал «${name}»`);
    }
    sync();
    return;
  }
  const prev = peers.get()[info.id];
  peers.update((all) => ({ ...all, [info.id]: toView(info, all[info.id]) }));
  // Keep the received stream and the screen-audio attachment: tracks coming
  // from WebRTC are reused across replaceTrack() and never emit ontrack()
  // again, so clearing them here would break a repeated screen share.
  if (prev?.state.screen && !info.state.screen) {
    patchPeer(info.id, { watching: false });
  }
  sync();
}

function onPeerLeft(id: string): void {
  const prev = peers.get()[id];
  dropLink(id);
  peers.update((all) => {
    const { [id]: _removed, ...rest } = all;
    return rest;
  });
  if (prev && prev.channel === session.get().channel) notice(`${prev.name} отключился`);
}

function onChat(p: Payload<'chat'>): void {
  chat.update((items) => [
    ...items,
    { id: uid(), from: p.from, name: p.name, text: p.text, ts: p.ts, system: false }
  ]);
}

function isLocalIpHost(host: string): boolean {
  if (host.includes(':')) return true; // IPv6 literal (URL strips brackets)
  const parts = host.split('.');
  return (
    parts.length === 4 &&
    parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)
  );
}

function isPlausibleOfferUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || !u.port || u.username || u.password || u.search || u.hash) {
      return false;
    }
    if (!isLocalIpHost(u.hostname)) return false;
    return /^\/f\/[0-9a-f]{32}$/.test(u.pathname);
  } catch {
    return false;
  }
}

function onFileOffer(offer: Payload<'file_offer'>['offer']): void {
  const from = peers.get()[offer.from];
  const fromName = from?.name ?? '?';
  const fingerprint = normalizeFingerprint(offer.fingerprint ?? '');
  if (!isPlausibleOfferUrl(offer.url) || !/^[0-9a-f]{64}$/.test(fingerprint)) {
    notice(`Некорректное предложение файла от ${fromName}`);
    return;
  }
  const transfer: Transfer = {
    id: offer.id,
    name: offer.name,
    size: offer.size,
    from: offer.from,
    fromName,
    direction: 'in',
    url: offer.url,
    fingerprint,
    status: 'offered',
    received: 0,
    path: '',
    error: '',
    ts: Date.now()
  };
  transfers.update((all) => [transfer, ...all]);
  notice(`${transfer.fromName} предлагает файл «${offer.name}»`);
}

async function handle(env: Envelope): Promise<void> {
  switch (env.type) {
    case 'welcome':
      return onWelcome(env.payload);
    case 'denied':
      return teardown(env.payload.reason);
    case 'peer_joined':
      return onPeerJoined(env.payload.peer);
    case 'peer_updated':
      return onPeerUpdated(env.payload.peer);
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
      rtc?.setViewer(env.payload.from, env.payload.watch);
      return;
    case 'chat':
      return onChat(env.payload);
    case 'file_offer':
      return onFileOffer(env.payload.offer);
    default:
      return;
  }
}

async function teardown(
  error: string | null,
  generation: number = activeGeneration
): Promise<void> {
  if (generation !== activeGeneration) return;
  // Invalidate this session before any await, so late events tagged with
  // its generation are ignored instead of tearing down the next session.
  activeGeneration = ++sessionGeneration;
  const before = session.get();
  if (before.status === 'idle') return;
  session.set({ ...initialSession, error });
  stopTicker();
  await unbindPtt();
  rtc?.closeAll();
  rtc = null;
  engine?.reset();
  stopStream(micStream);
  stopStream(camStream);
  stopStream(screenStream);
  micStream = null;
  camStream = null;
  screenStream = null;
  local.set({ ...initialLocal });
  peers.set({});
  channels.set([]);
  await ipc.disconnect().catch(() => undefined);
  if (before.hosting) await ipc.hostStop().catch(() => undefined);
}

export async function init(): Promise<void> {
  if (started) return;
  started = true;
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
        await teardown('Соединение закрыто', generation);
      })
      .catch((e) => console.error(e));
  });
  if ('mediaDevices' in navigator && 'addEventListener' in navigator.mediaDevices) {
    navigator.mediaDevices.addEventListener('devicechange', () => {
      void onDevicesChanged();
    });
  }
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

export async function connect(o: {
  addr: string;
  name: string;
  password: string;
  host: boolean;
  port: number;
}): Promise<void> {
  if (session.get().status !== 'idle') return;
  const generation = ++sessionGeneration;
  activeGeneration = generation;
  const name = o.name.trim() || 'User';
  // Mark connecting synchronously so a second click cannot start a rival
  // connection attempt while we await below.
  session.set({ ...initialSession, status: 'connecting', hosting: o.host, meName: name });
  engine ??= new AudioEngine();
  await engine.resume();
  if (generation !== activeGeneration) return;
  try {
    let addr = o.addr.trim();
    let shareAddr = '';
    // Signaling is plain ws:// on the LAN; a pasted wss:// or ws:// prefix and
    // a trailing /ws are tolerated, a `#fingerprint` suffix (older builds)
    // is stripped and ignored.
    addr = addr
      .replace(/^wss?:\/\//i, '')
      .replace(/\/ws\/?$/, '')
      .trim();
    const hashIdx = addr.indexOf('#');
    if (hashIdx >= 0) addr = addr.slice(0, hashIdx);
    if (o.host) {
      const port = await ipc.hostStart(o.port, o.password || null);
      if (generation !== activeGeneration) {
        await ipc.hostStop().catch(() => undefined);
        return;
      }
      addr = `127.0.0.1:${port}`;
      shareAddr = `${(await ipc.localIp()) || '127.0.0.1'}:${port}`;
    } else if (!/:\d+$/.test(addr) && !addr.endsWith(']')) {
      addr = `${addr}:${DEFAULT_PORT}`;
    }
    session.update((s) => ({ ...s, addr, shareAddr }));
    await ipc.connect(addr, name, o.password || null, generation);
  } catch (e) {
    await teardown(String(e), generation);
  }
}

export async function leave(): Promise<void> {
  await teardown(null, activeGeneration);
}

export function joinChannel(id: string): void {
  if (id !== session.get().channel) void post({ type: 'join_channel', payload: { channel: id } });
}

export function createChannel(name: string): void {
  const clean = name.trim();
  if (clean) void post({ type: 'create_channel', payload: { name: clean } });
}

export function toggleMute(): void {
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
    rtc?.setCamera(null);
  } else {
    let stream: MediaStream;
    try {
      stream = await acquireCamera(settings.get());
    } catch (e) {
      notice(`Камера недоступна: ${errorText(e)}`);
      return;
    }
    camStream = stream;
    const track = stream.getVideoTracks()[0];
    track.onended = () => {
      if (local.get().cam) void toggleCamera();
    };
    local.update((l) => ({ ...l, cam: stream }));
    rtc?.setCamera(track);
  }
  await broadcastState();
}

async function stopScreenLocked(): Promise<void> {
  if (!screenStream) return;
  screenStream.getTracks().forEach((t) => {
    t.onended = null;
  });
  stopStream(screenStream);
  screenStream = null;
  local.update((l) => ({ ...l, screen: null }));
  rtc?.setScreen(null, null);
  await broadcastState();
}

async function stopScreen(): Promise<void> {
  return serializeMedia(stopScreenLocked);
}

export async function toggleScreen(): Promise<void> {
  return serializeMedia(toggleScreenLocked);
}

async function toggleScreenLocked(): Promise<void> {
  if (local.get().screen) {
    await stopScreenLocked();
    return;
  }
  let stream: MediaStream;
  try {
    stream = await acquireScreen();
  } catch (e) {
    if (!(e instanceof DOMException && e.name === 'NotAllowedError')) {
      notice(`Не удалось начать демонстрацию экрана: ${errorText(e)}`);
    }
    return;
  }
  screenStream = stream;
  const video = stream.getVideoTracks()[0];
  const audio = stream.getAudioTracks()[0] ?? null;
  video.onended = () => {
    void stopScreen();
  };
  local.update((l) => ({ ...l, screen: stream }));
  rtc?.setScreen(video, audio);
  await broadcastState();
}

export function watch(id: string, on: boolean): void {
  patchPeer(id, { watching: on });
  void post({ type: 'watch', payload: { to: id, from: '', watch: on } });
}

export function setVolume(id: string, value: number): void {
  engine?.setVolume(id, value);
  patchPeer(id, { volume: value });
}

export function sendChat(text: string): void {
  const clean = text.trim();
  if (clean) void post({ type: 'send_chat', payload: { text: clean } });
}

async function sharePath(path: string): Promise<void> {
  const offer = await ipc.shareFile(path);
  const ses = session.get();
  const transfer: Transfer = {
    id: offer.id,
    name: offer.name,
    size: offer.size,
    from: ses.meId,
    fromName: ses.meName,
    direction: 'out',
    url: offer.url,
    fingerprint: normalizeFingerprint(offer.fingerprint ?? ''),
    status: 'offered',
    received: 0,
    path,
    error: '',
    ts: Date.now()
  };
  transfers.update((all) => [transfer, ...all]);
  await post({ type: 'file_offer', payload: { offer } });
}

export async function sendFiles(paths: string[]): Promise<void> {
  for (const path of paths) {
    try {
      await sharePath(path);
    } catch (e) {
      const name = path.split(/[\\/]/).pop() || path;
      notice(`Не удалось отправить «${name}»: ${errorText(e)}`);
    }
  }
}

export async function pickFiles(): Promise<void> {
  const picked = await open({ multiple: true, directory: false });
  if (picked && picked.length > 0) await sendFiles(picked);
}

export function download(id: string): void {
  const t = transfers.get().find((x) => x.id === id);
  if (!t || t.direction !== 'in' || t.status === 'downloading') return;
  transfers.update((all) =>
    all.map((x) => (x.id === id ? { ...x, status: 'downloading', received: 0, error: '' } : x))
  );
  ipc.downloadFile(t.id, t.url, t.name, t.fingerprint).catch(() => undefined);
}

export function revealFile(path: string): void {
  void ipc.revealFile(path);
}

async function onDevicesChanged(): Promise<void> {
  await refreshDevices();
  if (session.get().status !== 'online') return;
  notice('Изменился список устройств ввода/вывода');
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

export async function refreshDevices(): Promise<void> {
  try {
    devices.set(await listDevices());
  } catch {
    return;
  }
}

async function restartMic(): Promise<void> {
  return serializeMedia(restartMicLocked);
}

async function restartMicLocked(): Promise<void> {
  if (session.get().status !== 'online') return;
  stopStream(micStream);
  await startMic();
  rtc?.setMic(micStream?.getAudioTracks()[0] ?? null);
  await refreshDevices();
}

export async function revokeShare(id: string): Promise<void> {
  try {
    await ipc.revokeFile(id);
  } catch (e) {
    notice(`Не удалось закрыть доступ к файлу: ${errorText(e)}`);
    return;
  }
  transfers.update((all) =>
    all.map((t) => (t.id === id && t.direction === 'out' ? { ...t, status: 'revoked' as const } : t))
  );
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
  if (prev.speakerId !== next.speakerId) await engine?.setSink(next.speakerId);
  if (prev.micMode !== next.micMode || prev.pttKey !== next.pttKey) {
    await registerPtt();
    applyGate();
  }
  if (prev.cameraId !== next.cameraId && local.get().cam) {
    await toggleCamera();
    await toggleCamera();
  }
}
