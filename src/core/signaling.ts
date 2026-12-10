import { acceptAvatarChunk, accountToken, avatarHashOf } from './account';
import { getIceServers } from './rtc';
import { DEFAULT_SIGNALING_URL, settings } from './settings';
import { appUpdate, peers } from './state';
import { writable } from './store';

export interface HostGuest {
  peerId: string;
  label: string;
  status: string;
}

export interface HostInvite {
  code: string | null;
  status: string;
  guests: HostGuest[];
  /** Whether this room is published in the signaling server's public
   * listing (clients see it in the general server list). */
  public: boolean;
}

/** Public-listing metadata published to the signaling server when a
 * room code is created. The room password itself is never sent — only
 * whether one is set. */
export interface HostPublicMeta {
  public?: boolean;
  name?: string;
  passwordProtected?: boolean;
}

/** One room from the signaling server's public listing (`GET /rooms`). */
export interface PublicRoom {
  code: string;
  name: string;
  password_protected: boolean;
  peers: number;
}

export const hostInvite = writable<HostInvite | null>(null);

interface SignalMsg {
  type: string;
  room?: string;
  from?: string;
  peer_id?: string;
  peers?: string[];
  data?: unknown;
  message?: string;
  // Accounts/update groundwork (crates/signaling/ACCOUNTS.md).
  user_id?: string;
  from_user_id?: string;
  to_user_id?: string;
  avatar_hash?: string;
  seq?: number;
  chunks?: number;
  latest_version?: string;
  download_url?: string;
  force?: boolean;
}

/** App version reported to signaling for update notices. TODO: single
 * source of truth from the Tauri bundle version (getVersion()) instead
 * of a literal that must be bumped with each release. */
const APP_VERSION = '0.3.0';

/** Chunk size for relayed avatar data (server frame cap is 16 KiB). */
const AVATAR_CHUNK_CHARS = 12_000;

/**
 * Answer an `avatar_request` relayed by signaling: if the request asks
 * for exactly the avatar this client currently advertises, stream it
 * back as `avatar_chunk` messages. The requester hashes and caches it;
 * signaling never stores the bytes.
 */
async function respondAvatarRequest(m: SignalMsg, ws: WebSocket | null): Promise<void> {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const from = m.from_user_id;
  const hash = m.avatar_hash?.toLowerCase();
  const own = settings.get().avatar;
  if (!from || !hash || !own) return;
  if ((await avatarHashOf(own)) !== hash) return;
  const total = Math.ceil(own.length / AVATAR_CHUNK_CHARS);
  for (let seq = 0; seq < total; seq++) {
    sendSignal(ws, {
      type: 'avatar_chunk',
      to_user_id: from,
      avatar_hash: hash,
      seq,
      chunks: total,
      data: own.slice(seq * AVATAR_CHUNK_CHARS, (seq + 1) * AVATAR_CHUNK_CHARS)
    });
  }
}

/** Record a server `update_available` push (either socket flavour). */
function noteUpdateAvailable(m: SignalMsg): void {
  if (!m.latest_version) return;
  appUpdate.set({
    latestVersion: m.latest_version,
    downloadUrl: m.download_url ?? '',
    force: m.force === true
  });
}

interface Link {
  pc: RTCPeerConnection;
  hasRemote: boolean;
  remoteQueue: RTCIceCandidateInit[];
  localQueue: RTCIceCandidateInit[];
  sent: boolean;
}

interface HostPairing extends Link {
  peerId: string;
  dc: RTCDataChannel;
  ws: WebSocket | null;
  wsQueue: string[];
  open: boolean;
  label: string;
  status: string;
}

interface DebugEntry {
  at: number;
  scope: string;
  msg: string;
}

const debugEntries: DebugEntry[] = [];
const debugStart = Date.now();
const DEBUG_MAX = 400;

function dbg(scope: string, msg: string): void {
  debugEntries.push({ at: Date.now(), scope, msg });
  if (debugEntries.length > DEBUG_MAX) debugEntries.splice(0, debugEntries.length - DEBUG_MAX);
}

export function clearP2pDebugLog(): void {
  debugEntries.length = 0;
}

function statStr(v: unknown): string {
  return v === undefined || v === null ? '-' : String(v);
}

function statEntries(report: RTCStatsReport): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  report.forEach((entry) => {
    out.push(entry as unknown as Record<string, unknown>);
  });
  return out;
}

async function statsSnapshot(pc: RTCPeerConnection): Promise<string> {
  const head = `iceGathering=${pc.iceGatheringState} ice=${pc.iceConnectionState} conn=${pc.connectionState} sig=${pc.signalingState}`;
  try {
    const entries = statEntries(await pc.getStats());
    const byId = new Map<string, Record<string, unknown>>();
    for (const e of entries) byId.set(String(e.id), e);
    const addrOf = (id: unknown): string => {
      const e = typeof id === 'string' ? byId.get(id) : undefined;
      return e ? `${statStr(e.candidateType)} ${statStr(e.address)}:${statStr(e.port)}` : statStr(id);
    };
    const lines = [head];
    for (const s of entries) {
      switch (s.type) {
        case 'candidate-pair':
          lines.push(
            `pair state=${statStr(s.state)} nominated=${statStr(s.nominated)} local=[${addrOf(s.localCandidateId)}] remote=[${addrOf(s.remoteCandidateId)}] sent=${statStr(s.bytesSent)} recv=${statStr(s.bytesReceived)} checks=${statStr(s.requestsSent)}/${statStr(s.responsesReceived)} reqRecv=${statStr(s.requestsReceived)} respSent=${statStr(s.responsesSent)}`
          );
          break;
        case 'local-candidate':
        case 'remote-candidate':
          lines.push(
            `${String(s.type)} ${statStr(s.candidateType)} ${statStr(s.address)}:${statStr(s.port)} ${statStr(s.protocol)}${s.relayProtocol ? ` via ${statStr(s.relayProtocol)}` : ''}`
          );
          break;
        case 'transport':
          lines.push(
            `transport dtls=${statStr(s.dtlsState)} packets=${statStr(s.packetsSent)}/${statStr(s.packetsReceived)} bytes=${statStr(s.bytesSent)}/${statStr(s.bytesReceived)}`
          );
          break;
        case 'data-channel':
          lines.push(
            `data-channel ${statStr(s.label)} state=${statStr(s.state)} sent=${statStr(s.messagesSent)} recv=${statStr(s.messagesReceived)}`
          );
          break;
      }
    }
    return lines.join('\n');
  } catch (e) {
    return `${head}\ngetStats failed: ${String(e)}`;
  }
}

const pairWatches = new Map<RTCPeerConnection, { timer: number; inflight: boolean }>();

async function pairStatsTick(
  pc: RTCPeerConnection,
  label: string,
  watch?: { inflight: boolean }
): Promise<void> {
  if (watch) {
    if (watch.inflight) return;
    watch.inflight = true;
  }
  try {
    const entries = statEntries(await pc.getStats());
    const byId = new Map<string, Record<string, unknown>>();
    for (const e of entries) byId.set(String(e.id), e);
    const endpoint = (id: unknown): string => {
      const e = typeof id === 'string' ? byId.get(id) : undefined;
      return e ? `${statStr(e.candidateType)} ${statStr(e.address)}:${statStr(e.port)}` : '?';
    };
    const pairs = entries
      .filter((s) => s.type === 'candidate-pair')
      .sort(
        (a, b) =>
          Number(b.requestsSent ?? 0) - Number(a.requestsSent ?? 0) ||
          Number(b.responsesReceived ?? 0) - Number(a.responsesReceived ?? 0)
      );
    const shown = pairs
      .slice(0, 8)
      .map(
        (s) =>
          `${statStr(s.state)}${s.nominated ? ' NOM' : ''} [${endpoint(s.localCandidateId)} -> ${endpoint(s.remoteCandidateId)}] req=${statStr(s.requestsSent)}/${statStr(s.responsesReceived)} reqRecv=${statStr(s.requestsReceived)} respSent=${statStr(s.responsesSent)}`
      );
    dbg(
      'stats',
      `${label} ice=${pc.iceConnectionState} pairs(${pairs.length}): ${shown.length ? shown.join(' ; ') : '(none)'}`
    );
  } catch (e) {
    dbg('stats', `${label} getStats failed: ${String(e)}`);
  } finally {
    if (watch) watch.inflight = false;
  }
}

function startPairWatch(pc: RTCPeerConnection, label: string): void {
  if (pairWatches.has(pc)) return;
  const watch = { inflight: false, timer: 0 };
  watch.timer = window.setInterval(() => {
    void pairStatsTick(pc, label, watch);
  }, 4000);
  pairWatches.set(pc, watch);
}

function stopPairWatch(pc: RTCPeerConnection, label: string): void {
  const watch = pairWatches.get(pc);
  if (!watch) return;
  pairWatches.delete(pc);
  window.clearInterval(watch.timer);
  void pairStatsTick(pc, label, watch);
}

function noteIceState(pc: RTCPeerConnection, label: string): void {
  const state = pc.iceConnectionState;
  if (state === 'checking') startPairWatch(pc, label);
  else if (state === 'connected' || state === 'completed' || state === 'failed' || state === 'closed') {
    stopPairWatch(pc, label);
  }
}

export async function getP2pDebugSnapshot(): Promise<string> {
  const sections: string[] = [
    'LanVoice P2P diagnostics',
    `time: ${new Date().toISOString()}`,
    `log base: ${new Date(debugStart).toISOString()} (event offsets are ms since this moment)`,
    `ua: ${typeof navigator !== 'undefined' ? navigator.userAgent : 'n/a'}`,
    `signaling: ${currentSignalingUrl()}`,
    `ice servers: ${getIceServers()
      .map((s) => (Array.isArray(s.urls) ? s.urls.join('|') : s.urls))
      .join(', ')}`,
    '',
    '--- events (oldest first) ---'
  ];
  if (debugEntries.length === 0) sections.push('(empty)');
  for (const e of debugEntries) sections.push(`[+${e.at - debugStart}ms] ${e.scope}: ${e.msg}`);
  sections.push('', '--- guest pc stats ---');
  sections.push(guestPc ? await statsSnapshot(guestPc) : '(no guest connection created)');
  sections.push('', '--- host pairings stats ---');
  if (hostPairings.size === 0) sections.push('(no host pairings)');
  for (const [peerId, pairing] of hostPairings) {
    sections.push(`guest ${peerId}:`);
    sections.push(await statsSnapshot(pairing.pc));
  }
  return sections.join('\n');
}

function currentSignalingUrl(): string {
  return DEFAULT_SIGNALING_URL;
}

export function inviteLink(code: string): string {
  // Deep link, not the signaling server's https landing page: opening it
  // in a browser hands the code straight to the app (protocol handler),
  // which joins the room by itself.
  return `lanvoice://join/${code}`;
}

/** HTTP base of the signaling server derived from its WebSocket URL
 * (`wss://host/signal` -> `https://host`), or null when unparseable. */
function signalingHttpBase(): string | null {
  try {
    const u = new URL(currentSignalingUrl());
    u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:';
    u.pathname = u.pathname.replace(/\/signal\/?$/, '');
    u.search = '';
    u.hash = '';
    return u.toString().replace(/\/$/, '');
  } catch {
    return null;
  }
}

/** Fetch the signaling server's public room listing (`GET /rooms`):
 * rooms whose hosts opted into publishing. Never throws — an older
 * signaling server without the endpoint (or an unreachable one) simply
 * yields no rooms, so LAN discovery is unaffected. */
export async function listPublicRooms(): Promise<PublicRoom[]> {
  const base = signalingHttpBase();
  if (!base) return [];
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), 4000);
  try {
    const res = await fetch(`${base}/rooms`, {
      signal: ctrl.signal,
      headers: { Accept: 'application/json' }
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { rooms?: unknown };
    if (!Array.isArray(data.rooms)) return [];
    const out: PublicRoom[] = [];
    for (const entry of data.rooms) {
      if (!entry || typeof entry !== 'object') continue;
      const r = entry as Record<string, unknown>;
      const code = normalizeRoomCode(typeof r.code === 'string' ? r.code : '');
      if (!code) continue;
      const peersRaw = typeof r.peers === 'number' && Number.isFinite(r.peers) ? r.peers : 0;
      out.push({
        code,
        name: typeof r.name === 'string' ? r.name.slice(0, 48) : '',
        password_protected: r.password_protected === true,
        peers: Math.max(0, Math.min(100_000, Math.floor(peersRaw)))
      });
    }
    return out;
  } catch {
    return [];
  } finally {
    window.clearTimeout(timer);
  }
}

export function normalizeRoomCode(input: string): string | null {
  const s = input.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  if (s.length !== 8) return null;
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

function newId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const part = () => Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, '0');
  return `p-${Date.now().toString(36)}-${part()}${part()}`;
}

function humanError(message: string | undefined): string {
  switch (message) {
    case 'room not found':
      return 'Комната с таким кодом не найдена';
    case 'room full':
      return 'Комната заполнена';
    case 'room closed':
      return 'Хост закрыл комнату';
    case 'rate limited':
      return 'Слишком много попыток, подождите минуту';
    case 'server full':
      return 'Сервер сигналинга переполнен';
    default:
      return message ? `Ошибка сигналинга: ${message}` : 'Ошибка сигналинга';
  }
}

/** Whether any configured ICE server is a TURN relay (user-configured;
 * getIceServers falls back to STUN-only when none is). */
function hasTurnConfigured(): boolean {
  return getIceServers().some((s) => {
    const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
    return urls.some((u) => u.startsWith('turn:') || u.startsWith('turns:'));
  });
}

/**
 * Failure text for a dead ICE negotiation. Without a TURN relay the
 * likely cause is hard NAT on one/both sides (CGNAT, symmetric mapping):
 * srflx candidates then exist only toward the STUN server and the peer's
 * connectivity checks are dropped — no amount of retrying helps, only a
 * relay configured on the machines does.
 */
function iceFailMessage(): string {
  return hasTurnConfigured()
    ? 'Не удалось установить P2P-соединение (ICE)'
    : 'Не удалось установить P2P-соединение (ICE): похоже, обе стороны за NAT/CGNAT и прямое соединение невозможно — укажите TURN-сервер в «Настройки → Сеть» на обеих машинах';
}

function safeClose(target: { close(): void } | null | undefined): void {
  try {
    target?.close();
  } catch {
    return;
  }
}

function sendSignal(ws: WebSocket | null, payload: Record<string, unknown>): void {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}

function serial(fn: (m: SignalMsg) => Promise<void> | void): (m: SignalMsg) => void {
  let chain: Promise<void> = Promise.resolve();
  return (m) => {
    chain = chain
      .then(() => fn(m))
      .catch((e) => {
        dbg('signal', `handler error for ${m.type}: ${String(e)}`);
      });
  };
}

function openSignal(
  onMessage: (m: SignalMsg) => void,
  onClose: (ws: WebSocket) => void
): Promise<WebSocket> {
  return new Promise<WebSocket>((resolve, reject) => {
    const url = currentSignalingUrl();
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      reject(new Error('Неверный адрес сервера сигналинга'));
      return;
    }
    dbg('signal', `connecting ${url}`);
    let opened = false;
    const timer = window.setTimeout(() => {
      if (opened) return;
      safeClose(ws);
      reject(new Error('Сервер сигналинга не отвечает'));
    }, 10000);
    ws.onopen = () => {
      opened = true;
      window.clearTimeout(timer);
      dbg('signal', 'socket open');
      resolve(ws);
    };
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') return;
      try {
        onMessage(JSON.parse(e.data) as SignalMsg);
      } catch {
        dbg('signal', 'unparseable message dropped');
      }
    };
    ws.onerror = () => {
      dbg('signal', 'socket error');
    };
    ws.onclose = () => {
      window.clearTimeout(timer);
      dbg('signal', 'socket closed');
      if (!opened) reject(new Error('Не удалось подключиться к серверу сигналинга'));
      onClose(ws);
    };
  });
}

async function applyRemote(link: Link, desc: RTCSessionDescriptionInit): Promise<void> {
  await link.pc.setRemoteDescription(desc);
  link.hasRemote = true;
  for (const c of link.remoteQueue.splice(0)) {
    await link.pc.addIceCandidate(c).catch((e) => dbg('ice', `addIceCandidate failed: ${String(e)}`));
  }
}

async function remoteCandidate(link: Link, c: RTCIceCandidateInit): Promise<void> {
  if (!link.hasRemote) {
    link.remoteQueue.push(c);
    return;
  }
  await link.pc.addIceCandidate(c).catch((e) => dbg('ice', `addIceCandidate failed: ${String(e)}`));
}

function localCandidate(
  link: Link,
  c: RTCIceCandidateInit,
  send: (c: RTCIceCandidateInit) => void
): void {
  if (link.sent) send(c);
  else link.localQueue.push(c);
}

function releaseLocal(link: Link, send: (c: RTCIceCandidateInit) => void): void {
  link.sent = true;
  for (const c of link.localQueue.splice(0)) send(c);
}

function newLink(pc: RTCPeerConnection): Link {
  return { pc, hasRemote: false, remoteQueue: [], localQueue: [], sent: false };
}

let hostSock: WebSocket | null = null;
let hostPeerId = '';
let hostLocalUrl = '';
let guestCounter = 0;
let hostWait: { resolve: (code: string) => void; reject: (e: Error) => void } | null = null;
const hostPairings = new Map<string, HostPairing>();

/** Participants in the host's embedded room server: the host itself plus
 * everyone in the peers store (LAN-direct and bridged guests alike). */
function roomPeerCount(): number {
  return Object.keys(peers.get()).length + 1;
}

let lastReportedPeers = -1;

// Keep the public listing's participant count in step with the room
// while a code is active (the count only changes on join/leave, so this
// stays quiet during a call). The server falls back to host+signaling
// guests when a host never reports.
peers.subscribe((p) => {
  const count = Object.keys(p).length + 1;
  if (count === lastReportedPeers) return;
  if (!hostSock || !hostInvite.get()?.code) return;
  lastReportedPeers = count;
  sendSignal(hostSock, { type: 'update', peers: count });
});

/** Publish/unpublish the hosted room in the public listing. */
export function setHostPublic(isPublic: boolean): void {
  const cur = hostInvite.get();
  if (cur) hostInvite.set({ ...cur, public: isPublic });
  lastReportedPeers = roomPeerCount();
  sendSignal(hostSock, { type: 'update', public: isPublic, peers: lastReportedPeers });
}

function publishHost(status?: string): void {
  const cur = hostInvite.get();
  if (!cur) return;
  hostInvite.set({
    ...cur,
    status: status ?? cur.status,
    guests: [...hostPairings.values()].map((p) => ({
      peerId: p.peerId,
      label: p.label,
      status: p.status
    }))
  });
}

function closeHostPairing(peerId: string): void {
  const p = hostPairings.get(peerId);
  if (!p) return;
  hostPairings.delete(peerId);
  stopPairWatch(p.pc, `host ${peerId}`);
  safeClose(p.ws);
  p.ws = null;
  safeClose(p.dc);
  safeClose(p.pc);
  publishHost();
}

function bridgeToLocalServer(p: HostPairing): void {
  const ws = new WebSocket(hostLocalUrl);
  p.ws = ws;
  ws.onopen = () => {
    for (const t of p.wsQueue.splice(0)) ws.send(t);
  };
  ws.onmessage = (e) => {
    if (p.dc.readyState === 'open' && typeof e.data === 'string') p.dc.send(e.data);
  };
  ws.onerror = () => {
    p.status = 'Ошибка соединения с локальным сервером комнаты';
    publishHost();
  };
  ws.onclose = () => {
    if (p.ws !== ws) return;
    p.ws = null;
    if (p.dc.readyState === 'open') safeClose(p.dc);
  };
}

async function hostAddGuest(peerId: string): Promise<void> {
  if (hostPairings.has(peerId)) closeHostPairing(peerId);
  const pc = new RTCPeerConnection({ iceServers: getIceServers() });
  const dc = pc.createDataChannel('lanvoice-signaling', { ordered: true });
  guestCounter += 1;
  const p: HostPairing = {
    ...newLink(pc),
    peerId,
    dc,
    ws: null,
    wsQueue: [],
    open: false,
    label: `Друг ${guestCounter}`,
    status: 'Устанавливаем соединение…'
  };
  hostPairings.set(peerId, p);
  dbg('host', `guest ${peerId} joined, creating offer`);
  const send = (c: RTCIceCandidateInit) => {
    sendSignal(hostSock, { type: 'candidate', to: peerId, data: c });
  };
  pc.onicecandidate = (e) => {
    if (!e.candidate) return;
    dbg('ice', `host ${peerId} candidate ${e.candidate.type ?? '?'} ${e.candidate.address ?? '?'}:${e.candidate.port}`);
    localCandidate(p, e.candidate.toJSON(), send);
  };
  pc.onconnectionstatechange = () => {
    dbg('host', `${peerId}: connectionState=${pc.connectionState} ice=${pc.iceConnectionState}`);
    if (pc.connectionState === 'failed') {
      if (!hasTurnConfigured()) {
        dbg('host', `${peerId}: FAILED (ICE) — no TURN configured; likely hard NAT/CGNAT, direct path impossible`);
      }
      closeHostPairing(peerId);
    } else if (pc.connectionState === 'connected' && !p.open) {
      p.status = 'Соединено, открываем канал…';
      publishHost();
    }
  };
  pc.oniceconnectionstatechange = () => {
    dbg('host', `${peerId}: iceConnectionState=${pc.iceConnectionState}`);
    noteIceState(pc, `host ${peerId}`);
  };
  dc.onopen = () => {
    dbg('host', `${peerId}: datachannel OPEN`);
    p.open = true;
    p.status = 'Подключён';
    publishHost();
    bridgeToLocalServer(p);
  };
  dc.onmessage = (e) => {
    if (typeof e.data !== 'string') return;
    const ws = p.ws;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(e.data);
    else if (!ws || ws.readyState === WebSocket.CONNECTING) p.wsQueue.push(e.data);
  };
  dc.onclose = () => {
    dbg('host', `${peerId}: datachannel closed`);
    closeHostPairing(peerId);
  };
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  const local = pc.localDescription;
  if (local) sendSignal(hostSock, { type: 'offer', to: peerId, data: local.toJSON() });
  releaseLocal(p, send);
  publishHost();
}

async function onHostMessage(m: SignalMsg): Promise<void> {
  switch (m.type) {
    case 'hosted': {
      const code = m.room ?? '';
      const cur = hostInvite.get();
      if (cur) hostInvite.set({ ...cur, code, status: 'Код действует, пока открыта эта комната' });
      dbg('host', `room registered ${code}`);
      hostWait?.resolve(code);
      hostWait = null;
      break;
    }
    case 'peer_joined':
      if (m.peer_id) await hostAddGuest(m.peer_id);
      break;
    case 'peer_left': {
      const p = m.peer_id ? hostPairings.get(m.peer_id) : undefined;
      if (p && !p.open && m.peer_id) closeHostPairing(m.peer_id);
      break;
    }
    case 'answer': {
      const p = m.from ? hostPairings.get(m.from) : undefined;
      if (p && m.data) await applyRemote(p, m.data as RTCSessionDescriptionInit);
      break;
    }
    case 'candidate': {
      const p = m.from ? hostPairings.get(m.from) : undefined;
      if (p && m.data) await remoteCandidate(p, m.data as RTCIceCandidateInit);
      break;
    }
    case 'update_available':
      noteUpdateAvailable(m);
      break;
    case 'avatar_request':
      await respondAvatarRequest(m, hostSock);
      break;
    case 'avatar_chunk':
      if (m.from_user_id && m.avatar_hash && typeof m.seq === 'number' && m.chunks) {
        await acceptAvatarChunk({
          fromUserId: m.from_user_id,
          avatarHash: m.avatar_hash,
          seq: m.seq,
          chunks: m.chunks,
          data: typeof m.data === 'string' ? m.data : ''
        });
      }
      break;
    case 'avatar_missing':
      // Owner offline: keep the initials placeholder, retry later.
      break;
    case 'error': {
      const text = humanError(m.message);
      dbg('host', `server error: ${m.message ?? '?'}`);
      if (hostWait) {
        hostWait.reject(new Error(text));
        hostWait = null;
      } else {
        publishHost(text);
      }
      break;
    }
  }
}

function onHostSocketClosed(ws: WebSocket): void {
  if (hostSock !== ws) return;
  hostSock = null;
  if (hostWait) {
    hostWait.reject(new Error('Соединение с сервером сигналинга потеряно'));
    hostWait = null;
  }
  const cur = hostInvite.get();
  if (cur) {
    hostInvite.set({ ...cur, code: null, status: 'Соединение с сервером сигналинга потеряно — создайте код заново' });
  }
}

export async function startHosting(
  localWsUrl: string,
  meta: HostPublicMeta = {}
): Promise<string> {
  const existing = hostInvite.get();
  if (hostSock && existing?.code) {
    hostLocalUrl = localWsUrl;
    return existing.code;
  }
  closeInvite();
  hostLocalUrl = localWsUrl;
  hostPeerId = newId();
  guestCounter = 0;
  lastReportedPeers = roomPeerCount();
  hostInvite.set({
    code: null,
    status: 'Подключаемся к серверу сигналинга…',
    guests: [],
    public: meta.public ?? false
  });
  const handler = serial(onHostMessage);
  let ws: WebSocket;
  try {
    ws = await openSignal(handler, onHostSocketClosed);
  } catch (e) {
    hostInvite.set(null);
    throw e;
  }
  hostSock = ws;
  try {
    return await new Promise<string>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        hostWait = null;
        reject(new Error('Сервер сигналинга не ответил'));
      }, 10000);
      hostWait = {
        resolve: (code) => {
          window.clearTimeout(timer);
          resolve(code);
        },
        reject: (err) => {
          window.clearTimeout(timer);
          reject(err);
        }
      };
      // Older signaling servers ignore the extra fields (private room,
      // as before); newer ones record the public-listing metadata and
      // may push an update notice for client_version. When logged in,
      // the account token registers presence server-side (user_id is
      // verified there, never trusted as claimed).
      const acctToken = accountToken.get();
      const acctId = acctToken ? settings.get().accountUserId : '';
      sendSignal(ws, {
        type: 'host',
        peer_id: hostPeerId,
        public: meta.public ?? false,
        name: meta.name ?? '',
        password_protected: meta.passwordProtected ?? false,
        peers: lastReportedPeers,
        client_version: APP_VERSION,
        ...(acctToken && acctId
          ? { account_user_id: acctId, account_token: acctToken }
          : {})
      });
    });
  } catch (e) {
    closeInvite();
    throw e;
  }
}

export function closeInvite(): void {
  const ws = hostSock;
  hostSock = null;
  lastReportedPeers = -1;
  if (hostWait) {
    hostWait.reject(new Error('Отменено'));
    hostWait = null;
  }
  if (ws) {
    sendSignal(ws, { type: 'leave' });
    safeClose(ws);
  }
  for (const [peerId, p] of [...hostPairings]) {
    if (!p.open) closeHostPairing(peerId);
  }
  hostInvite.set(null);
}

export function closeAllHosting(): void {
  closeInvite();
  for (const peerId of [...hostPairings.keys()]) closeHostPairing(peerId);
}

let guestPc: RTCPeerConnection | null = null;
let guestDc: RTCDataChannel | null = null;
let guestSock: WebSocket | null = null;
/** Normalized code of the room the guest joined ('' when none). Kept so
 * the room UI can show participants the invitation code they came by. */
let guestRoomCode = '';

export function getActiveP2pChannel(): RTCDataChannel | null {
  return guestDc;
}

/** The active guest room's code, or '' when no P2P join is live. */
export function getActiveRoomCode(): string {
  return guestDc ? guestRoomCode : '';
}

function closeGuest(): void {
  const ws = guestSock;
  guestSock = null;
  safeClose(ws);
  safeClose(guestDc);
  if (guestPc) stopPairWatch(guestPc, 'guest');
  safeClose(guestPc);
  guestDc = null;
  guestPc = null;
  guestRoomCode = '';
}

export async function joinRoom(codeRaw: string, onStatus?: (s: string) => void): Promise<void> {
  const code = normalizeRoomCode(codeRaw);
  if (!code) throw new Error('Код должен состоять из 8 символов, например K7QX-9M2P');
  closeGuest();
  guestRoomCode = code;
  const myId = newId();
  let settled = false;
  let hostId = '';
  let link: Link | null = null;
  let timer = 0;
  let resolveOpen!: () => void;
  let rejectOpen!: (e: Error) => void;
  const opened = new Promise<void>((resolve, reject) => {
    resolveOpen = resolve;
    rejectOpen = reject;
  });
  opened.catch(() => undefined);
  const fail = (msg: string) => {
    if (settled) return;
    settled = true;
    window.clearTimeout(timer);
    dbg('guest', `FAILED: ${msg}`);
    closeGuest();
    rejectOpen(new Error(msg));
  };
  const send = (c: RTCIceCandidateInit) => {
    sendSignal(guestSock, { type: 'candidate', to: hostId, data: c });
  };

  const acceptOffer = async (offer: RTCSessionDescriptionInit): Promise<void> => {
    const pc = new RTCPeerConnection({ iceServers: getIceServers() });
    guestPc = pc;
    const l = newLink(pc);
    link = l;
    pc.onicecandidate = (e) => {
      if (!e.candidate) return;
      dbg('ice', `guest candidate ${e.candidate.type ?? '?'} ${e.candidate.address ?? '?'}:${e.candidate.port}`);
      localCandidate(l, e.candidate.toJSON(), send);
    };
    pc.ondatachannel = (e) => {
      const dc = e.channel;
      guestDc = dc;
      dbg('guest', `datachannel received label=${dc.label}`);
      dc.onopen = () => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        dbg('guest', 'datachannel OPEN');
        onStatus?.('Соединение установлено');
        resolveOpen();
        window.setTimeout(() => {
          const ws = guestSock;
          guestSock = null;
          safeClose(ws);
        }, 500);
      };
      dc.onclose = () => {
        dbg('guest', 'datachannel closed');
        fail('P2P-канал закрыт');
      };
    };
    pc.onconnectionstatechange = () => {
      dbg('guest', `connectionState=${pc.connectionState} ice=${pc.iceConnectionState}`);
      if (pc.connectionState === 'failed') fail(iceFailMessage());
      else if (pc.connectionState === 'connected' && !settled) onStatus?.('Открываем канал…');
    };
    pc.oniceconnectionstatechange = () => {
      dbg('guest', `iceConnectionState=${pc.iceConnectionState}`);
      noteIceState(pc, 'guest');
    };
    await applyRemote(l, offer);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    const local = pc.localDescription;
    if (local) sendSignal(guestSock, { type: 'answer', to: hostId, data: local.toJSON() });
    releaseLocal(l, send);
    onStatus?.('Устанавливаем прямое соединение…');
  };

  const handler = serial(async (m) => {
    switch (m.type) {
      case 'joined':
        hostId = m.peers?.[0] ?? '';
        dbg('guest', `joined room ${code}, host=${hostId}`);
        onStatus?.('Ждём ответа хоста…');
        break;
      case 'offer':
        if (m.from && m.data) {
          hostId = m.from;
          await acceptOffer(m.data as RTCSessionDescriptionInit);
        }
        break;
      case 'candidate':
        if (link && m.data) await remoteCandidate(link, m.data as RTCIceCandidateInit);
        break;
      case 'peer_left':
        fail('Хост отключился');
        break;
      case 'update_available':
        noteUpdateAvailable(m);
        break;
      case 'avatar_request':
        await respondAvatarRequest(m, guestSock);
        break;
      case 'avatar_chunk':
        if (m.from_user_id && m.avatar_hash && typeof m.seq === 'number' && m.chunks) {
          await acceptAvatarChunk({
            fromUserId: m.from_user_id,
            avatarHash: m.avatar_hash,
            seq: m.seq,
            chunks: m.chunks,
            data: typeof m.data === 'string' ? m.data : ''
          });
        }
        break;
      case 'avatar_missing':
        break;
      case 'error':
        fail(humanError(m.message));
        break;
    }
  });

  onStatus?.('Подключаемся к серверу…');
  const ws = await openSignal(handler, (closed) => {
    if (guestSock === closed) {
      guestSock = null;
      fail('Соединение с сервером сигналинга потеряно');
    }
  });
  guestSock = ws;
  timer = window.setTimeout(() => fail('Время ожидания соединения истекло'), 30000);
  const acctToken = accountToken.get();
  const acctId = acctToken ? settings.get().accountUserId : '';
  sendSignal(ws, {
    type: 'join',
    room: code,
    peer_id: myId,
    client_version: APP_VERSION,
    ...(acctToken && acctId ? { account_user_id: acctId, account_token: acctToken } : {})
  });
  await opened;
}
