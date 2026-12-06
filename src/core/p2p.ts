import { STUN_SERVERS } from './rtc';

// Manual-signaling P2P pairing for connections outside the LAN:
// the host creates an offer code (SDP with gathered ICE/STUN candidates),
// a friend pastes it in, gets an answer code back, and the host pastes
// that. ICE (with STUN) punches the UDP hole; a DataChannel then tunnels
// the ordinary signaling protocol to the host's embedded room server, so
// chat/channels/media work exactly as over a LAN WebSocket.

interface CodePayload {
  kind: 'offer' | 'answer';
  sdp: RTCSessionDescriptionInit;
  /** Host pairing id echoed by the answer, so one host can pair with
   * several friends at once and route each answer to its offer. */
  pair?: string;
}

/** Strip a datachannel-only SDP to the lines signaling actually needs
 * and keep only the best UDP candidates (srflx first, then host, max 8):
 * the full SDP with every gathered candidate is several KB of codes. */
function minifySdp(sdp: string): string {
  const lines = sdp.split(/\r?\n/).filter(Boolean);
  const keep = [
    'v=',
    'o=',
    's=',
    't=',
    'm=application',
    'c=IN',
    'a=ice-ufrag:',
    'a=ice-pwd:',
    'a=fingerprint:',
    'a=setup:',
    'a=sctp-port:',
    'a=mid:',
    'a=end-of-candidates'
  ];
  const rank = (line: string) => {
    const parts = line.split(/\s+/);
    const typ = parts[parts.indexOf('typ') + 1] ?? '';
    const typeRank = typ === 'srflx' ? 0 : typ === 'host' ? 1 : typ === 'relay' ? 2 : 3;
    const family = (parts[4] ?? '').includes(':') ? 1 : 0;
    return typeRank * 2 + family;
  };
  // With several STUN servers configured the same srflx address gets
  // gathered repeatedly (one entry per server): dedupe by address+port+
  // type so those copies don't eat the 8 slots kept in the code.
  const seen = new Set<string>();
  const candidates = lines
    .filter((l) => l.startsWith('a=candidate:') && /\sudp\s/i.test(l))
    .map((line, i) => ({ line, i, r: rank(line) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .filter((c) => {
      const parts = c.line.split(/\s+/);
      const typ = parts[parts.indexOf('typ') + 1] ?? '';
      const key = `${parts[4]}:${parts[5]} ${typ}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 8)
    .map((c) => c.line);
  const base = lines.filter((l) => keep.some((p) => l.startsWith(p)));
  const eoc = base.findIndex((l) => l.startsWith('a=end-of-candidates'));
  const out = eoc >= 0 ? [...base.slice(0, eoc), ...candidates, ...base.slice(eoc)] : [...base, ...candidates];
  return out.join('\r\n') + '\r\n';
}

function bytesToB64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

function b64UrlToBytes(code: string): Uint8Array {
  const normalized = code.trim().replaceAll('-', '+').replaceAll('_', '/');
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
  const bin = atob(padded);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function compressBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const Ctor = (globalThis as { CompressionStream?: typeof CompressionStream }).CompressionStream;
  if (!Ctor) return bytes;
  const stream = new Blob([new Uint8Array(bytes)]).stream().pipeThrough(new Ctor('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function decompressBytes(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
  const Ctor = (globalThis as { DecompressionStream?: typeof DecompressionStream }).DecompressionStream;
  if (!Ctor) return bytes;
  const stream = new Blob([new Uint8Array(bytes)]).stream().pipeThrough(new Ctor('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Compact code format: `L1.` + base64url(gzip("<kind>\n<pair|->\n<minified SDP>")),
 * typically a few hundred characters instead of several KB. */
async function encodeCode(payload: CodePayload): Promise<string> {
  const sdp = typeof payload.sdp.sdp === 'string' ? minifySdp(payload.sdp.sdp) : '';
  const text = `${payload.kind}\n${payload.pair ?? '-'}\n${sdp}`;
  const compressed = await compressBytes(new TextEncoder().encode(text));
  return 'L1.' + bytesToB64Url(compressed);
}

function wrongKindError(expected: CodePayload['kind']): Error {
  return new Error(
    expected === 'offer'
      ? 'Не похоже на код приглашения (нужен код от хоста)'
      : 'Не похоже на ответный код (нужен код от друга)'
  );
}

async function decodeCode(code: string, expected: CodePayload['kind']): Promise<CodePayload> {
  const trimmed = code.trim();
  try {
    if (trimmed.startsWith('L1.')) {
      const plain = await decompressBytes(b64UrlToBytes(trimmed.slice(3)));
      const text = new TextDecoder().decode(plain);
      const first = text.indexOf('\n');
      const second = first >= 0 ? text.indexOf('\n', first + 1) : -1;
      const kind = text.slice(0, first) as CodePayload['kind'];
      if (first < 0 || second < 0 || kind !== expected) throw wrongKindError(expected);
      const pairRaw = text.slice(first + 1, second);
      return {
        kind,
        pair: pairRaw === '-' ? undefined : pairRaw,
        sdp: { type: kind, sdp: text.slice(second + 1) }
      };
    }
    // Legacy format: base64url(JSON payload) from the first version.
    const parsed = JSON.parse(new TextDecoder().decode(b64UrlToBytes(trimmed))) as Partial<CodePayload>;
    if (!parsed || parsed.kind !== expected || !parsed.sdp || typeof parsed.sdp !== 'object') {
      throw wrongKindError(expected);
    }
    return parsed as CodePayload;
  } catch (e) {
    if (e instanceof Error && e.message.includes('Не похоже')) throw e;
    throw new Error('Некорректный код подключения');
  }
}

/** Wait until ICE gathering finishes (or a timeout), so the code carries
 * srflx candidates already and no trickle phase is needed afterwards. */
function waitIceGathered(pc: RTCPeerConnection, timeoutMs = 5000): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const timer = window.setTimeout(resolve, timeoutMs);
    pc.onicecandidate = (e) => {
      if (!e.candidate) {
        window.clearTimeout(timer);
        resolve();
      }
    };
  });
}

let guestPc: RTCPeerConnection | null = null;
let guestDc: RTCDataChannel | null = null;

export function getActiveP2pChannel(): RTCDataChannel | null {
  return guestDc;
}

function closeGuest(): void {
  try {
    guestDc?.close();
  } catch {
    // already closed
  }
  try {
    guestPc?.close();
  } catch {
    // already closed
  }
  guestDc = null;
  guestPc = null;
}

/** Guest side: turn a host's offer code into our answer code. `opened`
 * resolves when the DataChannel is up (i.e. the host pasted our answer
 * and ICE connected), rejects if it closes beforehand. */
export async function acceptOfferCode(
  code: string
): Promise<{ answerCode: string; opened: Promise<void>; pairId?: string }> {
  const payload = await decodeCode(code, 'offer');
  closeGuest();
  const pc = new RTCPeerConnection({ iceServers: STUN_SERVERS });
  guestPc = pc;
  let resolveOpen!: () => void;
  let rejectOpen!: (e: Error) => void;
  const opened = new Promise<void>((resolve, reject) => {
    resolveOpen = resolve;
    rejectOpen = reject;
  });
  // Avoid an unhandled rejection if nobody awaits `opened` on failure.
  opened.catch(() => undefined);
  pc.ondatachannel = (e) => {
    guestDc = e.channel;
    guestDc.onopen = () => resolveOpen();
    guestDc.onclose = () => rejectOpen(new Error('P2P-канал закрыт'));
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
      rejectOpen(new Error('Не удалось установить P2P-соединение (ICE)'));
    }
  };
  await pc.setRemoteDescription(payload.sdp);
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  await waitIceGathered(pc);
  const local = pc.localDescription;
  if (!local) throw new Error('Не удалось сформировать ответный код');
  return {
    answerCode: await encodeCode({ kind: 'answer', sdp: local.toJSON(), pair: payload.pair }),
    opened,
    pairId: payload.pair
  };
}

// --- Host side: bridge the DataChannel to the embedded room server ---

interface HostPairing {
  pc: RTCPeerConnection;
  ws: WebSocket | null;
}

const hostPairings = new Map<string, HostPairing>();

export function closeHostPairing(pairId?: string): void {
  const closeOne = (p: HostPairing) => {
    try {
      p.ws?.close();
    } catch {
      // already closed
    }
    try {
      p.pc.close();
    } catch {
      // already closed
    }
  };
  if (pairId) {
    const pairing = hostPairings.get(pairId);
    if (pairing) {
      closeOne(pairing);
      hostPairings.delete(pairId);
    }
    return;
  }
  for (const pairing of hostPairings.values()) closeOne(pairing);
  hostPairings.clear();
}

/** Create one more invitation. Each call is an independent pairing: the
 * host can hand out codes to several friends and bridge them all into
 * the same embedded room simultaneously. */
export async function createHostOfferCode(
  localWsUrl: string,
  onState?: (status: string) => void
): Promise<{ code: string; pairId: string }> {
  const pairId = crypto.randomUUID().replaceAll('-', '');
  const pc = new RTCPeerConnection({ iceServers: STUN_SERVERS });
  const pairing: HostPairing = { pc, ws: null };
  hostPairings.set(pairId, pairing);
  const dc = pc.createDataChannel('lanvoice-signaling', { ordered: true });
  dc.onopen = () => {
    onState?.('Друг подключился, канал открыт');
    const ws = new WebSocket(localWsUrl);
    pairing.ws = ws;
    ws.onmessage = (e) => {
      if (dc.readyState === 'open' && typeof e.data === 'string') dc.send(e.data);
    };
    ws.onerror = () => onState?.('Ошибка соединения с локальным сервером комнаты');
  };
  dc.onmessage = (e) => {
    if (pairing.ws?.readyState === WebSocket.OPEN && typeof e.data === 'string') {
      pairing.ws.send(e.data);
    }
  };
  dc.onclose = () => {
    try {
      pairing.ws?.close();
    } catch {
      // already closed
    }
    pairing.ws = null;
    onState?.('Отключён');
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed') onState?.('ICE-подключение не удалось');
    else if (pc.connectionState === 'connected') onState?.('ICE соединён, ждём канал…');
  };
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await waitIceGathered(pc);
  const local = pc.localDescription;
  if (!local) throw new Error('Не удалось сформировать код приглашения');
  onState?.('Код готов — отправьте его другу');
  return { code: await encodeCode({ kind: 'offer', sdp: local.toJSON(), pair: pairId }), pairId };
}

export async function acceptAnswerCode(code: string): Promise<void> {
  if (hostPairings.size === 0) throw new Error('Сначала создайте код приглашения');
  const payload = await decodeCode(code, 'answer');
  let pairing: HostPairing | undefined;
  if (payload.pair) {
    pairing = hostPairings.get(payload.pair);
    if (!pairing) {
      throw new Error('Ответный код не соответствует ни одному активному приглашению');
    }
  } else if (hostPairings.size === 1) {
    pairing = hostPairings.values().next().value as HostPairing;
  } else {
    throw new Error('Неопределённость: код без метки приглашения, а приглашений несколько');
  }
  // Applying an answer twice (file opened, then the connect button
  // clicked again) lands here with signalingState 'stable' and throws
  // InvalidStateError. Treat an already-applied answer as success.
  if (pairing.pc.signalingState === 'stable') {
    if (pairing.pc.remoteDescription) return;
    throw new Error('Приглашение больше не активно: локальное предложение не установлено');
  }
  await pairing.pc.setRemoteDescription(payload.sdp);
}
