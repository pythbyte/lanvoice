import { getVersion } from '@tauri-apps/api/app';
import { createFrameReader, sendOverChannel } from './dcframe';
import { dropP2pTransport, P2P_CONTROL, setP2pControlHandler } from './ipc';
import { getIceServers } from './rtc';
import { DEFAULT_SIGNALING_URL, settings } from './settings';
import { extractRoomCodeInput, normalizeCountryCode } from './safe';
import { appUpdate, peers, session } from './state';
import { safeRoomIcon } from './roomIcon';
import { writable } from './store';
import { tr } from './i18n';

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
  /** ISO country code override; when omitted and the room is public,
   * the client's own country is looked up (see resolveHostCountryCode). */
  countryCode?: string;
}

/** One room from the signaling server's public listing (`GET /rooms`). */
export interface PublicRoom {
  room_icon: string;
  code: string;
  name: string;
  password_protected: boolean;
  /** Host-reported ISO country code ('' = unknown, no flag shown). */
  country_code: string;
  /** Host app version ('0.5.0'; '' = unknown from an older host/server). */
  version: string;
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
  /** True on peer_joined/peer_left for a hidden connect-screen ping
   * probe (see probeRoomPing): the host must not list or bridge it. */
  probe?: boolean;
  // update_available push fields (see crates/signaling/src/update.rs)
  latest_version?: string;
  min_supported_version?: string;
  download_url?: string;
  force?: boolean;
}

/** Bundle version reported to signaling for update notices. Resolved
 * async at module load (authoritative under Tauri, rejects in a plain
 * browser); sends before it lands omit the field, and the server sends
 * no notice to version-less clients. */
let appVersion = '';
void getVersion()
  .then((v) => {
    appVersion = v;
  })
  .catch(() => undefined);

/** Record a server `update_available` push (either socket flavour).
 * Drives the UpdateNotice popup; dismissing it clears the store, the
 * next host/join registration re-pushes. */
function noteUpdateAvailable(m: SignalMsg): void {
  if (!m.latest_version) return;
  appUpdate.set({
    latestVersion: m.latest_version,
    minVersion: m.min_supported_version ?? '',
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
  /** Hidden connect-screen ping probe: negotiated like a guest but
   * never listed in the invite dialog and never bridged to the local
   * room server (the prober only reads its own ICE round-trip). */
  probe: boolean;
  migrates: boolean;
  canHost: boolean;
}

interface ControlMsg {
  t: 'ready' | 'prepare' | 'prepared' | 'unprepared' | 'plan' | 'bye' | 'drop';
  code?: string;
  canHost?: boolean;
  me?: boolean;
  public?: boolean;
}

export interface Succession {
  me: boolean;
  code: string;
  public: boolean;
}

interface Standby {
  ws: WebSocket | null;
  peerId: string;
  code: string;
  waiting: Set<string>;
  live: boolean;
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

export const LOCAL_ONLY_MESSAGE =
  'Включён режим «только локальная сеть»: онлайн-комнаты по коду недоступны';

export function deepInviteLink(code: string): string {
  return `lanvoice://join/${code}`;
}

export function inviteLink(code: string): string {
  const base = signalingHttpBase();
  return base ? `${base}/join/${code}` : deepInviteLink(code);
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
  if (settings.get().localNetworkOnly) return [];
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
        room_icon: safeRoomIcon(r.room_icon),
        country_code: normalizeCountryCode(r.country_code),
        version: typeof r.version === 'string' ? r.version.trim().slice(0, 32) : '',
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
  const s = extractRoomCodeInput(input).replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  if (s.length !== 8) return null;
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

function newId(): string {
  return crypto.randomUUID();
}

function humanError(message: string | undefined): string {
  switch (message) {
    case 'room not found':
      return tr('Комната с таким кодом не найдена');
    case 'room full':
      return tr('Комната заполнена');
    case 'room closed':
      return tr('Хост закрыл комнату');
    case 'rate limited':
      return tr('Слишком много попыток, подождите минуту');
    case 'server full':
      return tr('Сервер сигналинга переполнен');
    default:
      return message ? tr('Ошибка сигналинга: {message}', { message }) : tr('Ошибка сигналинга');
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
    ? tr('Не удалось установить P2P-соединение (ICE)')
    : tr('Не удалось установить P2P-соединение (ICE): похоже, обе стороны за NAT/CGNAT и прямое соединение невозможно — укажите TURN-сервер в «Настройки → Сеть» на обеих машинах');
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
      reject(new Error(tr('Неверный адрес сервера сигналинга')));
      return;
    }
    dbg('signal', `connecting ${url}`);
    let opened = false;
    const timer = window.setTimeout(() => {
      if (opened) return;
      safeClose(ws);
      reject(new Error(tr('Сервер сигналинга не отвечает')));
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
      if (!opened) reject(new Error(tr('Не удалось подключиться к серверу сигналинга')));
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
let roomPublic = false;
let heirId = '';
let heirCode = '';
let heirTimer = 0;
let hostLeaving = false;
const heirFailed = new Set<string>();

function sendControl(dc: RTCDataChannel | null, msg: ControlMsg): Promise<void> {
  if (!dc || dc.readyState !== 'open') return Promise.resolve();
  return sendOverChannel(dc, P2P_CONTROL + JSON.stringify(msg)).catch((e) =>
    dbg('succession', `send ${msg.t} failed: ${String(e)}`)
  );
}

function parseControl(text: string): ControlMsg | null {
  try {
    const msg = JSON.parse(text) as ControlMsg | null;
    return msg && typeof msg.t === 'string' ? msg : null;
  } catch {
    return null;
  }
}

function openGuests(): HostPairing[] {
  return [...hostPairings.values()].filter((p) => p.open && !p.probe);
}

function announcePlan(): void {
  for (const p of openGuests()) {
    if (!p.migrates) continue;
    void sendControl(p.dc, {
      t: 'plan',
      code: heirCode,
      me: p.peerId === heirId,
      public: roomPublic
    });
  }
}

function resetHeir(): void {
  window.clearTimeout(heirTimer);
  heirId = '';
  heirCode = '';
}

function rejectHeir(peerId: string): void {
  if (heirId !== peerId) return;
  heirFailed.add(peerId);
  window.setTimeout(() => {
    heirFailed.delete(peerId);
    planSuccession();
  }, 30000);
  resetHeir();
  planSuccession();
}

function planSuccession(): void {
  if (hostLeaving || !hostInvite.get()?.code || hostSock?.readyState !== WebSocket.OPEN) return;
  if (heirId && hostPairings.get(heirId)?.open) {
    if (heirCode) announcePlan();
    return;
  }
  resetHeir();
  announcePlan();
  const next = openGuests().find((p) => p.canHost && !heirFailed.has(p.peerId));
  if (!next) return;
  heirId = next.peerId;
  void sendControl(next.dc, { t: 'prepare' });
  heirTimer = window.setTimeout(() => rejectHeir(next.peerId), 12000);
}

function onGuestControl(p: HostPairing, text: string): void {
  const msg = parseControl(text);
  if (!msg) return;
  if (msg.t === 'ready') {
    p.migrates = true;
    p.canHost = msg.canHost === true;
    if (!p.canHost && heirId === p.peerId) resetHeir();
    planSuccession();
  } else if (msg.t === 'prepared' && p.peerId === heirId) {
    const code = normalizeRoomCode(String(msg.code ?? ''));
    if (!code) return;
    window.clearTimeout(heirTimer);
    heirCode = code;
    announcePlan();
  } else if (msg.t === 'unprepared') {
    rejectHeir(p.peerId);
  }
}

export async function announceHostLeaving(): Promise<void> {
  if (hostLeaving) return;
  hostLeaving = true;
  const code = hostInvite.get()?.code && hostSock?.readyState === WebSocket.OPEN ? heirCode : '';
  const heir = heirId;
  resetHeir();
  const guests = openGuests();
  if (guests.length === 0) return;
  const wait = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));
  await Promise.race([
    Promise.all(guests.map((p) => sendControl(p.dc, {
      t: 'bye', code, me: p.peerId === heir, public: roomPublic
    }))),
    wait(1000)
  ]);
  await wait(300);
}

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

/** This host's own ISO country code, looked up once per app run from
 * ipapi.co (`GET /country/` -> plain 'RU'). Only queried when the host
 * publishes its room publicly — the flag is part of that listing, and
 * the signaling server already sees this client's IP. Any failure
 * (offline, blocked, unparseable) yields '' = no flag. */
let hostCountryPromise: Promise<string> | null = null;
function resolveHostCountryCode(): Promise<string> {
  hostCountryPromise ??= (async () => {
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => ctrl.abort(), 2500);
    try {
      const res = await fetch('https://ipapi.co/country/', {
        signal: ctrl.signal,
        headers: { Accept: 'text/plain' }
      });
      if (!res.ok) return '';
      return normalizeCountryCode(await res.text());
    } catch {
      return '';
    } finally {
      window.clearTimeout(timer);
    }
  })();
  return hostCountryPromise;
}

export function publishRoomIcon(icon: string): void {
  if (roomPublic && hostInvite.get()?.code) sendSignal(hostSock, { type: 'update', room_icon: icon });
}

let hostPublicSeq = 0;

/** Publish/unpublish the hosted room in the public listing. The
 * country lookup is async, so a generation counter keeps a slow
 * lookup from a superseded toggle overwriting the latest state. */
export function setHostPublic(isPublic: boolean): void {
  roomPublic = isPublic;
  announcePlan();
  const cur = hostInvite.get();
  if (cur) hostInvite.set({ ...cur, public: isPublic });
  lastReportedPeers = roomPeerCount();
  const seq = ++hostPublicSeq;
  if (!isPublic) {
    sendSignal(hostSock, { type: 'update', public: false, peers: lastReportedPeers });
    return;
  }
  void (async () => {
    const country_code = await resolveHostCountryCode();
    if (seq !== hostPublicSeq) return;
    sendSignal(hostSock, {
      type: 'update',
      public: true,
      room_icon: session.get().roomIcon,
      country_code: country_code || undefined,
      peers: lastReportedPeers,
      client_version: appVersion || undefined
    });
  })();
}

function publishHost(status?: string): void {
  const cur = hostInvite.get();
  if (!cur) return;
  hostInvite.set({
    ...cur,
    status: status ?? cur.status,
    guests: [...hostPairings.values()]
      .filter((p) => !p.probe)
      .map((p) => ({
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
  if (peerId === heirId) resetHeir();
  planSuccession();
}

function bridgeToLocalServer(p: HostPairing): void {
  const ws = new WebSocket(hostLocalUrl);
  p.ws = ws;
  ws.onopen = () => {
    for (const t of p.wsQueue.splice(0)) ws.send(t);
  };
  ws.onmessage = (e) => {
    if (p.dc.readyState === 'open' && typeof e.data === 'string') {
      sendOverChannel(p.dc, e.data).catch((err) => dbg('host', `${p.peerId}: send failed: ${String(err)}`));
    }
  };
  ws.onerror = () => {
    p.status = tr('Ошибка соединения с локальным сервером комнаты');
    publishHost();
  };
  ws.onclose = () => {
    if (p.ws !== ws) return;
    p.ws = null;
    if (hostLeaving || p.dc.readyState !== 'open') return;
    void sendControl(p.dc, { t: 'drop' });
    window.setTimeout(() => safeClose(p.dc), 500);
  };
}

async function hostAddGuest(peerId: string, probe = false): Promise<void> {
  if (hostPairings.has(peerId)) closeHostPairing(peerId);
  const pc = new RTCPeerConnection({ iceServers: getIceServers() });
  const dc = pc.createDataChannel('lanvoice-signaling', { ordered: true });
  if (!probe) guestCounter += 1;
  const p: HostPairing = {
    ...newLink(pc),
    peerId,
    dc,
    ws: null,
    wsQueue: [],
    open: false,
    label: probe ? tr('Проверка пинга') : tr('Друг {guestCounter}', { guestCounter }),
    status: tr('Устанавливаем соединение…'),
    probe,
    migrates: false,
    canHost: false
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
      p.status = tr('Соединено, открываем канал…');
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
    if (probe) {
      // Hidden ping probe: ICE is up (that is what the prober came
      // for); never bridge it to the room server or list it.
      return;
    }
    p.status = tr('Подключён');
    publishHost();
    bridgeToLocalServer(p);
  };
  const readGuestFrame = createFrameReader((text) => {
    if (text.startsWith(P2P_CONTROL)) {
      onGuestControl(p, text.slice(P2P_CONTROL.length));
      return;
    }
    const ws = p.ws;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(text);
    else if (!ws || ws.readyState === WebSocket.CONNECTING) p.wsQueue.push(text);
  });
  dc.onmessage = (e) => readGuestFrame(e.data);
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
      if (cur) hostInvite.set({ ...cur, code, status: tr('Код действует, пока открыта эта комната') });
      planSuccession();
      dbg('host', `room registered ${code}`);
      hostWait?.resolve(code);
      hostWait = null;
      break;
    }
    case 'peer_joined':
      if (m.peer_id) await hostAddGuest(m.peer_id, m.probe === true);
      break;
    case 'peer_left': {
      const p = m.peer_id ? hostPairings.get(m.peer_id) : undefined;
      // A probe closes its signaling socket right after measuring —
      // even with the DataChannel open its pairing must go away,
      // unlike a real guest whose bridged session outlives signaling.
      if (p && m.peer_id && (!p.open || p.probe)) closeHostPairing(m.peer_id);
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
  cancelSuccession();
  hostSock = null;
  if (hostWait) {
    hostWait.reject(new Error(tr('Соединение с сервером сигналинга потеряно')));
    hostWait = null;
  }
  const cur = hostInvite.get();
  if (cur) {
    hostInvite.set({ ...cur, code: null, status: tr('Соединение с сервером сигналинга потеряно — создайте код заново') });
  }
}

export async function startHosting(
  localWsUrl: string,
  meta: HostPublicMeta = {}
): Promise<string> {
  if (settings.get().localNetworkOnly) throw new Error(tr(LOCAL_ONLY_MESSAGE));
  const existing = hostInvite.get();
  if (hostSock && existing?.code) {
    hostLocalUrl = localWsUrl;
    return existing.code;
  }
  closeInvite();
  hostLocalUrl = localWsUrl;
  hostPeerId = newId();
  guestCounter = 0;
  roomPublic = meta.public ?? false;
  lastReportedPeers = roomPeerCount();
  hostInvite.set({
    code: null,
    status: tr('Подключаемся к серверу сигналинга…'),
    guests: [],
    public: meta.public ?? false
  });
  // Start the country lookup now so it overlaps the signaling
  // handshake; only a public room needs the flag.
  const countryPromise =
    meta.countryCode !== undefined
      ? Promise.resolve(normalizeCountryCode(meta.countryCode))
      : meta.public
        ? resolveHostCountryCode()
        : Promise.resolve('');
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
        reject(new Error(tr('Сервер сигналинга не ответил')));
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
      // as before); newer ones record the public-listing metadata.
      void (async () => {
        const countryCode = await countryPromise;
        sendSignal(ws, {
          type: 'host',
          peer_id: hostPeerId,
          public: meta.public ?? false,
          name: meta.name ?? '',
          password_protected: meta.passwordProtected ?? false,
          room_icon: meta.public ? session.get().roomIcon : undefined,
          country_code: countryCode || undefined,
          peers: lastReportedPeers,
          client_version: appVersion || undefined
        });
      })();
    });
  } catch (e) {
    closeInvite();
    throw e;
  }
}

function cancelSuccession(): void {
  ++hostPublicSeq;
  roomPublic = false;
  resetHeir();
  announcePlan();
}

export function closeInvite(): void {
  cancelSuccession();
  const ws = hostSock;
  hostSock = null;
  lastReportedPeers = -1;
  if (hostWait) {
    hostWait.reject(new Error(tr('Отменено')));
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
  hostLeaving = true;
  closeInvite();
  for (const peerId of [...hostPairings.keys()]) closeHostPairing(peerId);
  resetHeir();
  heirFailed.clear();
  roomPublic = false;
  hostLeaving = false;
}

let guestPc: RTCPeerConnection | null = null;
let guestDc: RTCDataChannel | null = null;
let guestSock: WebSocket | null = null;
/** Normalized code of the room the guest joined ('' when none). Kept so
 * the room UI can show participants the invitation code they came by. */
let guestRoomCode = '';
let succession: Succession | null = null;
let committedCode = '';
let guestReady = false;
function willingToHost(): boolean {
  // Taking over as host is not optional: every guest (outside
  // local-network-only mode) is willing by default.
  return !settings.get().localNetworkOnly;
}

let lastWilling = willingToHost();
settings.subscribe(() => {
  const willing = willingToHost();
  if (willing === lastWilling) return;
  lastWilling = willing;
  if (!guestReady) return;
  if (!willing) closeStandby();
  announceGuestReady();
});
let standby: Standby | null = null;
let abortJoin: (() => void) | null = null;

export function takeSuccession(): Succession | null {
  const plan = succession;
  succession = null;
  const code = committedCode;
  committedCode = '';
  if (!plan || !code || plan.code !== code || settings.get().localNetworkOnly) return null;
  if (plan.me && (!willingToHost() || standby?.code !== code ||
      standby.ws?.readyState !== WebSocket.OPEN)) return null;
  return plan;
}

export function announceGuestReady(): void {
  guestReady = true;
  void sendControl(guestDc, { t: 'ready', canHost: willingToHost() });
}

function closeStandby(): void {
  const s = standby;
  standby = null;
  if (!s?.ws) return;
  sendSignal(s.ws, { type: 'leave' });
  safeClose(s.ws);
}

async function openStandby(): Promise<string> {
  closeStandby();
  const state: Standby = { ws: null, peerId: newId(), code: '', waiting: new Set(), live: false };
  standby = state;
  let resolve!: (code: string) => void;
  let reject!: (e: Error) => void;
  const hosted = new Promise<string>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  hosted.catch(() => undefined);
  const handler = serial(async (m) => {
    if (state.live) return state.ws === hostSock ? onHostMessage(m) : undefined;
    if (m.type === 'hosted' && m.room) {
      state.code = normalizeRoomCode(m.room) ?? '';
      resolve(state.code);
    } else if (m.type === 'peer_joined' && m.peer_id && !m.probe) {
      state.waiting.add(m.peer_id);
    } else if (m.type === 'peer_left' && m.peer_id) {
      state.waiting.delete(m.peer_id);
    } else if (m.type === 'error') {
      reject(new Error(humanError(m.message)));
    }
  });
  const ws = await openSignal(handler, (closed) => {
    if (state.live) {
      onHostSocketClosed(closed);
    } else if (standby === state) {
      standby = null;
      reject(new Error(tr('Соединение с сервером сигналинга потеряно')));
      void sendControl(guestDc, { t: 'unprepared' });
    }
  });
  if (standby !== state) {
    safeClose(ws);
    throw new Error(tr('Отменено'));
  }
  state.ws = ws;
  sendSignal(ws, {
    type: 'host',
    peer_id: state.peerId,
    public: false,
    peers: 1,
    client_version: appVersion || undefined
  });
  const timer = window.setTimeout(() => reject(new Error(tr('Сервер сигналинга не ответил'))), 10000);
  try {
    return await hosted;
  } finally {
    window.clearTimeout(timer);
  }
}

export async function promoteStandby(
  localWsUrl: string,
  meta: { public: boolean; name: string; passwordProtected: boolean }
): Promise<boolean> {
  const s = standby;
  if (!s?.ws || s.ws.readyState !== WebSocket.OPEN) {
    closeStandby();
    return false;
  }
  standby = null;
  s.live = true;
  roomPublic = meta.public;
  hostSock = s.ws;
  hostPeerId = s.peerId;
  hostLocalUrl = localWsUrl;
  guestCounter = 0;
  lastReportedPeers = roomPeerCount();
  hostInvite.set({
    code: s.code,
    status: tr('Роль хоста передана вам — у комнаты новый код'),
    guests: [],
    public: meta.public
  });
  sendSignal(hostSock, {
    type: 'update',
    name: meta.name,
    password_protected: meta.passwordProtected,
    peers: lastReportedPeers
  });
  setHostPublic(meta.public);
  for (const peerId of s.waiting) {
    if (s.ws !== hostSock) return false;
    await hostAddGuest(peerId);
  }
  s.waiting.clear();
  return true;
}

function onHostControl(text: string): void {
  const msg = parseControl(text);
  if (!msg) return;
  if (!guestReady) return;
  if (msg.t === 'prepare') {
    if (!willingToHost()) {
      void sendControl(guestDc, { t: 'unprepared' });
      return;
    }
    const dc = guestDc;
    const opening = openStandby();
    const expected = standby;
    opening.then(
      (code) => {
        if (guestDc === dc && standby === expected && willingToHost())
          void sendControl(dc, { t: 'prepared', code });
      },
      () => {
        if (guestDc !== dc || standby !== expected) return;
        closeStandby();
        void sendControl(dc, { t: 'unprepared' });
      }
    );
  } else if (msg.t === 'plan') {
    const code = normalizeRoomCode(String(msg.code ?? ''));
    succession = code ? { me: msg.me === true, code, public: msg.public === true } : null;
    if (msg.me !== true) closeStandby();
  } else if (msg.t === 'bye') {
    // A transport failure alone cannot prove that the host left.
    const code = normalizeRoomCode(String(msg.code ?? ''));
    if (code && succession?.code === code && succession.me === (msg.me === true)) {
      committedCode = code;
      succession.public = msg.public === true;
    }
    dropP2pTransport();
  } else if (msg.t === 'drop') {
    succession = null;
    closeStandby();
    dropP2pTransport();
  }
}

setP2pControlHandler(onHostControl);

export function getActiveP2pChannel(): RTCDataChannel | null {
  return guestDc;
}

/** The active guest room's code, or '' when no P2P join is live. */
export function getActiveRoomCode(): string {
  return guestDc ? guestRoomCode : '';
}

export function releaseGuestLink(): void {
  closeGuest();
}

export function leaveP2pGuest(): void {
  succession = null;
  abortJoin?.();
  closeStandby();
  const pc = guestPc;
  if (pc) stopPairWatch(pc, 'guest');
  safeClose(guestDc);
  guestDc = null;
  guestPc = null;
  closeGuest();
  window.setTimeout(() => safeClose(pc), 500);
}

function closeGuest(): void {
  guestReady = false;
  committedCode = '';
  succession = null;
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
  if (settings.get().localNetworkOnly) throw new Error(tr(LOCAL_ONLY_MESSAGE));
  const code = normalizeRoomCode(codeRaw);
  if (!code) throw new Error(tr('Код должен состоять из 8 символов, например K7QX-9M2P'));
  abortJoin?.();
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
  const abort = () => fail(tr('Отменено'));
  abortJoin = abort;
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
      if (pc !== guestPc || settled) return safeClose(dc);
      guestDc = dc;
      dbg('guest', `datachannel received label=${dc.label}`);
      dc.onopen = () => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        dbg('guest', 'datachannel OPEN');
        onStatus?.(tr('Соединение установлено'));
        resolveOpen();
        window.setTimeout(() => {
          if (pc !== guestPc || dc !== guestDc) return;
          const ws = guestSock;
          guestSock = null;
          safeClose(ws);
        }, 500);
      };
      dc.onclose = () => {
        dbg('guest', 'datachannel closed');
        fail(tr('P2P-канал закрыт'));
      };
    };
    let lostTimer = 0;
    pc.onconnectionstatechange = () => {
      dbg('guest', `connectionState=${pc.connectionState} ice=${pc.iceConnectionState}`);
      window.clearTimeout(lostTimer);
      if (settled && pc === guestPc) {
        if (pc.connectionState === 'failed') dropP2pTransport();
        else if (pc.connectionState === 'disconnected') {
          lostTimer = window.setTimeout(() => {
            if (pc === guestPc && pc.connectionState !== 'connected') dropP2pTransport();
          }, 8000);
        }
        return;
      }
      if (pc.connectionState === 'failed') fail(iceFailMessage());
      else if (pc.connectionState === 'connected' && !settled) onStatus?.(tr('Открываем канал…'));
    };
    pc.oniceconnectionstatechange = () => {
      dbg('guest', `iceConnectionState=${pc.iceConnectionState}`);
      noteIceState(pc, 'guest');
    };
    await applyRemote(l, offer);
    if (pc !== guestPc || settled) return;
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    const local = pc.localDescription;
    if (pc !== guestPc || settled) return;
    if (local) sendSignal(guestSock, { type: 'answer', to: hostId, data: local.toJSON() });
    releaseLocal(l, send);
    onStatus?.(tr('Устанавливаем прямое соединение…'));
  };

  const handler = serial(async (m) => {
    if (settled || abortJoin !== abort) return;
    switch (m.type) {
      case 'joined':
        hostId = m.peers?.[0] ?? '';
        dbg('guest', `joined room ${code}, host=${hostId}`);
        onStatus?.(tr('Ждём ответа хоста…'));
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
        fail(tr('Хост отключился'));
        break;
      case 'update_available':
        noteUpdateAvailable(m);
        break;
      case 'error':
        fail(humanError(m.message));
        break;
    }
  });

  onStatus?.(tr('Подключаемся к серверу…'));
  const ws = await openSignal(handler, (closed) => {
    if (guestSock === closed) {
      guestSock = null;
      fail(tr('Соединение с сервером сигналинга потеряно'));
    }
  });
  if (settled || abortJoin !== abort) {
    safeClose(ws);
    throw new Error(tr('Отменено'));
  }
  guestSock = ws;
  timer = window.setTimeout(() => fail(tr('Время ожидания соединения истекло')), 30000);
  sendSignal(ws, { type: 'join', room: code, peer_id: myId, client_version: appVersion || undefined });
  await opened;
}

/** Generation counter invalidating in-flight ping probes (a rescan or
 * an actual join supersedes them). */
let probeGeneration = 0;

export function cancelRoomProbes(): void {
  probeGeneration += 1;
}

function probeRoundTripMs(entries: Array<Record<string, unknown>>): number | null {
  let succeeded: number | null = null;
  for (const s of entries) {
    if (s.type !== 'candidate-pair' || s.state !== 'succeeded') continue;
    const rtt = typeof s.currentRoundTripTime === 'number' ? s.currentRoundTripTime : null;
    if (rtt === null || !Number.isFinite(rtt) || rtt < 0) continue;
    if (s.nominated === true || s.selected === true) return rtt * 1000;
    succeeded ??= rtt * 1000;
  }
  return succeeded;
}

/**
 * Measure the round-trip to a public room's host for the connect
 * screen list. This is a hidden ICE probe (`probe: true` join): the
 * host negotiates connectivity checks exactly as for a real guest —
 * so the number is the direct (or configured-TURN) path RTT a real
 * join would get, unlike a signaling-server ping — but the host
 * neither lists nor bridges the probe, the signaling server does not
 * count it as a participant/guest, and nothing is sent over the
 * DataChannel. Resolves null on any failure (unknown room, ICE
 * failure, timeout, cancelled, older host that never opens): the
 * list simply shows no ping. Never touches the real guest globals —
 * a probe may run while the user joins a room for real.
 */
export async function probeRoomPing(codeRaw: string): Promise<number | null> {
  if (settings.get().localNetworkOnly) return null;
  const code = normalizeRoomCode(codeRaw);
  if (!code) return null;
  const generation = probeGeneration;
  const myId = newId();
  dbg('probe', `ping probe for room ${code}`);

  return await new Promise<number | null>((resolve) => {
    let settled = false;
    let ws: WebSocket | null = null;
    let pc: RTCPeerConnection | null = null;
    let dc: RTCDataChannel | null = null;
    let link: Link | null = null;
    let hostId = '';
    let overallTimer = 0;
    let pollTimer = 0;

    const finish = (ms: number | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(overallTimer);
      window.clearInterval(pollTimer);
      if (pc) stopPairWatch(pc, 'probe');
      safeClose(dc);
      safeClose(pc);
      safeClose(ws);
      pc = null;
      dc = null;
      ws = null;
      link = null;
      resolve(ms);
    };
    overallTimer = window.setTimeout(() => finish(null), 8000);

    const cancelled = () => generation !== probeGeneration;

    const startRttPoll = () => {
      if (settled || pollTimer) return;
      pollTimer = window.setInterval(() => {
        if (settled) return;
        if (cancelled() || !pc) {
          finish(null);
          return;
        }
        void (async () => {
          try {
            const ms = probeRoundTripMs(statEntries(await pc!.getStats()));
            if (ms !== null) finish(ms);
          } catch {
            // Stats not ready yet; the overall timeout bounds this.
          }
        })();
      }, 200);
    };

    const acceptOffer = async (offer: RTCSessionDescriptionInit, from: string) => {
      const connection = new RTCPeerConnection({ iceServers: getIceServers() });
      pc = connection;
      const l = newLink(connection);
      link = l;
      hostId = from;
      const send = (c: RTCIceCandidateInit) => {
        sendSignal(ws, { type: 'candidate', to: hostId, data: c });
      };
      connection.onicecandidate = (e) => {
        if (!e.candidate) return;
        localCandidate(l, e.candidate.toJSON(), send);
      };
      connection.ondatachannel = (e) => {
        dc = e.channel;
        dc.onopen = () => startRttPoll();
        dc.onclose = () => finish(null);
      };
      connection.onconnectionstatechange = () => {
        if (cancelled()) finish(null);
        else if (connection.connectionState === 'failed') finish(null);
        else if (connection.connectionState === 'connected') startRttPoll();
      };
      try {
        await applyRemote(l, offer);
        const answer = await connection.createAnswer();
        await connection.setLocalDescription(answer);
        const local = connection.localDescription;
        if (local) sendSignal(ws, { type: 'answer', to: hostId, data: local.toJSON() });
        releaseLocal(l, send);
      } catch {
        finish(null);
      }
    };

    const handler = serial(async (m) => {
      if (settled) return;
      if (cancelled()) {
        finish(null);
        return;
      }
      switch (m.type) {
        case 'offer':
          if (m.from && m.data) await acceptOffer(m.data as RTCSessionDescriptionInit, m.from);
          break;
        case 'candidate':
          if (link && m.data) await remoteCandidate(link, m.data as RTCIceCandidateInit);
          break;
        case 'peer_left':
        case 'error':
          finish(null);
          break;
        default:
          break;
      }
    });

    void (async () => {
      try {
        ws = await openSignal(handler, () => finish(null));
      } catch {
        finish(null);
        return;
      }
      if (settled) {
        safeClose(ws);
        return;
      }
      if (cancelled()) {
        finish(null);
        return;
      }
      sendSignal(ws, { type: 'join', room: code, peer_id: myId, probe: true });
    })();
  });
}
