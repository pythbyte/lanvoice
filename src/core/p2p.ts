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
}

function encodeCode(payload: CodePayload): string {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

function decodeCode(code: string, expected: CodePayload['kind']): CodePayload {
  const normalized = code.trim().replaceAll('-', '+').replaceAll('_', '/');
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
  let parsed: unknown;
  try {
    const bin = atob(padded);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error('Некорректный код подключения');
  }
  const p = parsed as Partial<CodePayload>;
  if (!p || p.kind !== expected || !p.sdp || typeof p.sdp !== 'object') {
    throw new Error(
      expected === 'offer'
        ? 'Не похоже на код приглашения (нужен код от хоста)'
        : 'Не похоже на ответный код (нужен код от друга)'
    );
  }
  return p as CodePayload;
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
): Promise<{ answerCode: string; opened: Promise<void> }> {
  const payload = decodeCode(code, 'offer');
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
  return { answerCode: encodeCode({ kind: 'answer', sdp: local.toJSON() }), opened };
}

// --- Host side: bridge the DataChannel to the embedded room server ---

let hostPc: RTCPeerConnection | null = null;
let hostWs: WebSocket | null = null;

function closeHostPairing(): void {
  try {
    hostWs?.close();
  } catch {
    // already closed
  }
  try {
    hostPc?.close();
  } catch {
    // already closed
  }
  hostWs = null;
  hostPc = null;
}

export async function createHostOfferCode(
  localWsUrl: string,
  onState?: (status: string) => void
): Promise<string> {
  closeHostPairing();
  const pc = new RTCPeerConnection({ iceServers: STUN_SERVERS });
  hostPc = pc;
  const dc = pc.createDataChannel('lanvoice-signaling', { ordered: true });
  dc.onopen = () => {
    onState?.('Друг подключился, канал открыт');
    const ws = new WebSocket(localWsUrl);
    hostWs = ws;
    ws.onmessage = (e) => {
      if (dc.readyState === 'open' && typeof e.data === 'string') dc.send(e.data);
    };
    ws.onerror = () => onState?.('Ошибка соединения с локальным сервером комнаты');
  };
  dc.onmessage = (e) => {
    if (hostWs?.readyState === WebSocket.OPEN && typeof e.data === 'string') {
      hostWs.send(e.data);
    }
  };
  dc.onclose = () => {
    try {
      hostWs?.close();
    } catch {
      // already closed
    }
    hostWs = null;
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
  return encodeCode({ kind: 'offer', sdp: local.toJSON() });
}

export async function acceptAnswerCode(code: string): Promise<void> {
  if (!hostPc) throw new Error('Сначала создайте код приглашения');
  const payload = decodeCode(code, 'answer');
  await hostPc.setRemoteDescription(payload.sdp);
}
