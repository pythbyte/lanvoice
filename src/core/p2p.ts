import { getIceServers } from './rtc';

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

// --- P2P diagnostics -------------------------------------------------------
// Timestamped ring buffer of pairing events (gathering, state changes,
// code encode/decode, failures) shown in the P2pDebug dialog so a failed
// manual handshake can be diagnosed from the text the user copies out of
// the app. The snapshot also embeds a live getStats() dump per pairing PC.

interface P2pDebugEntry {
  at: number;
  scope: string;
  msg: string;
}

const p2pDebugEntries: P2pDebugEntry[] = [];
const p2pDebugStart = Date.now();
const P2P_DEBUG_MAX = 400;

function dbg(scope: string, msg: string): void {
  p2pDebugEntries.push({ at: Date.now(), scope, msg });
  if (p2pDebugEntries.length > P2P_DEBUG_MAX) {
    p2pDebugEntries.splice(0, p2pDebugEntries.length - P2P_DEBUG_MAX);
  }
}

export function clearP2pDebugLog(): void {
  p2pDebugEntries.length = 0;
}

function candidateSummary(sdp: string | null | undefined): string {
  if (!sdp) return '(no sdp)';
  const cands = sdp
    .split(/\r?\n/)
    .filter((l) => l.startsWith('a=candidate:'))
    .map((l) => {
      const p = l.slice('a=candidate:'.length).split(/\s+/);
      const typ = p[p.indexOf('typ') + 1] ?? '?';
      return `${typ} ${p[4]}:${p[5]}`;
    });
  return cands.length ? cands.join(', ') : '(no candidates)';
}

function sdpFieldsSummary(sdp: string | null | undefined): string {
  if (!sdp) return '(no sdp)';
  const lines = sdp.split(/\r?\n/);
  const get = (prefix: string): string =>
    (lines.find((l) => l.startsWith(prefix)) ?? '').slice(prefix.length).trim();
  const ufrag = get('a=ice-ufrag:');
  const pwd = get('a=ice-pwd:');
  const fp = get('a=fingerprint:');
  const setup = get('a=setup:');
  return `ufrag=${ufrag || '?'} pwd=[${pwd.slice(0, 2)}… len ${pwd.length}] fp=${fp.slice(0, 11)}… setup=${setup || '?'} cands=[${candidateSummary(sdp)}]`;
}

function statStr(v: unknown): string {
  return v === undefined || v === null ? '-' : String(v);
}

async function statsSnapshot(pc: RTCPeerConnection): Promise<string> {
  const head = `iceGathering=${pc.iceGatheringState} ice=${pc.iceConnectionState} conn=${pc.connectionState} sig=${pc.signalingState}`;
  try {
    const report = await pc.getStats();
    const byId = new Map<string, Record<string, unknown>>();
    report.forEach((entry) => {
      byId.set(entry.id, entry as unknown as Record<string, unknown>);
    });
    const addrOf = (id: unknown): string => {
      const e = typeof id === 'string' ? byId.get(id) : undefined;
      return e ? `${statStr(e.candidateType)} ${statStr(e.address)}:${statStr(e.port)}` : statStr(id);
    };
    const lines = [head];
    report.forEach((entry) => {
      const s = entry as unknown as Record<string, unknown>;
      switch (s.type) {
        case 'candidate-pair':
          lines.push(
            `pair state=${statStr(s.state)} nominated=${statStr(s.nominated)} local=[${addrOf(s.localCandidateId)}] remote=[${addrOf(s.remoteCandidateId)}] sent=${statStr(s.bytesSent)} recv=${statStr(s.bytesReceived)} checks=${statStr(s.requestsSent)}/${statStr(s.responsesReceived)} reqRecv=${statStr(s.requestsReceived)} respSent=${statStr(s.responsesSent)} consent=${statStr(s.consentRequestsSent)}/${statStr(s.consentResponsesReceived)}`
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
    });
    return lines.join('\n');
  } catch (e) {
    return `${head}\ngetStats failed: ${String(e)}`;
  }
}

/** While a pairing PC is in ICE `checking`, periodically append compact
 * candidate-pair stats to the debug log. Chromium drops pair stats after
 * the agent fails, so a snapshot taken afterwards cannot show whether
 * connectivity checks were sent/answered — this rolling log can. */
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
    const report = await pc.getStats();
    const byId = new Map<string, Record<string, unknown>>();
    report.forEach((entry) => {
      byId.set(entry.id, entry as unknown as Record<string, unknown>);
    });
    const endpoint = (id: unknown): string => {
      const e = typeof id === 'string' ? byId.get(id) : undefined;
      return e ? `${statStr(e.candidateType)} ${statStr(e.address)}:${statStr(e.port)}` : '?';
    };
    const pairs: Array<Record<string, unknown>> = [];
    report.forEach((entry) => {
      const s = entry as unknown as Record<string, unknown>;
      if (s.type === 'candidate-pair') pairs.push(s);
    });
    pairs.sort(
      (a, b) =>
        Number(b.requestsSent ?? 0) - Number(a.requestsSent ?? 0) ||
        Number(b.responsesReceived ?? 0) - Number(a.responsesReceived ?? 0)
    );
    const shown = pairs.slice(0, 8).map(
      (s) =>
        `${statStr(s.state)}${s.nominated ? ' NOM' : ''} [${endpoint(s.localCandidateId)} -> ${endpoint(s.remoteCandidateId)}] req=${statStr(s.requestsSent)}/${statStr(s.responsesReceived)} reqRecv=${statStr(s.requestsReceived)} respSent=${statStr(s.responsesSent)} consent=${statStr(s.consentRequestsSent)}/${statStr(s.consentResponsesReceived)} bytes=${statStr(s.bytesSent)}/${statStr(s.bytesReceived)}`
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

/** Full diagnostic text for the P2pDebug dialog: event log plus a live
 * getStats() dump for the guest PC and every host pairing. */
export async function getP2pDebugSnapshot(): Promise<string> {
  const sections: string[] = [
    'LanVoice P2P diagnostics',
    `time: ${new Date().toISOString()}`,
    `log base: ${new Date(p2pDebugStart).toISOString()} (event offsets are ms since this moment; add it to align logs from two machines)`,
    `ua: ${typeof navigator !== 'undefined' ? navigator.userAgent : 'n/a'}`,
    `ice servers: ${getIceServers()
      .map((s) => (Array.isArray(s.urls) ? s.urls.join('|') : s.urls))
      .join(', ')}`,
    '',
    '--- events (oldest first) ---'
  ];
  if (p2pDebugEntries.length === 0) sections.push('(empty)');
  for (const e of p2pDebugEntries) {
    sections.push(`[+${e.at - p2pDebugStart}ms] ${e.scope}: ${e.msg}`);
  }
  sections.push('', '--- guest pc stats ---');
  sections.push(guestPc ? await statsSnapshot(guestPc) : '(no guest pairing created)');
  sections.push('', '--- host pairings stats ---');
  if (hostPairings.size === 0) sections.push('(no host pairings)');
  for (const [pairId, pairing] of hostPairings) {
    sections.push(`pair ${pairId}:`);
    sections.push(await statsSnapshot(pairing.pc));
  }
  return sections.join('\n');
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

// --- L2 binary code format -------------------------------------------------
// `O.`/`A.` + base64url(binary payload) instead of the few-hundred-char
// L1 text codes above; typically ~110-160 chars (credentials + 2-5
// candidates). Layout (all integers big-endian):
//   flags:u8 (bit0 = pair number present)
//   pair:u16 (optional; small sequential invitation number, echoed back)
//   ufrag:u8len + ascii, pwd:u8len + ascii
//   fingerprint:32 raw bytes (SHA-256 of the DTLS certificate)
//   candidateCount:u8, per candidate: kind:u8, address (4/16 bytes or
//     u8len+ascii hostname), port:u16
//   crc16:u16 over everything before it (CRC-16/CCITT-FALSE)
// Up to five candidates go into the code — the best srflx, up to two LAN
// host candidates, a global IPv6 one and a TURN relay — mirroring the
// proven raw-UDP pairing analog (external + LAN addresses): trickle is
// impossible after the manual exchange, and a single srflx candidate
// leaves same-LAN peers (routers without hairpinning), IPv6-only peers,
// multi-interface machines and CGNAT/symmetric-NAT peers (mobile hotspot
// double NAT, where the srflx mapping exists only toward the STUN
// server) with no reachable path. The rest of the SDP is a fixed template both sides
// already know (one data channel, mid 0, sctp-port 5000 in WebView2), and
// candidate priority/foundation are synthesised when the SDP is rebuilt on
// decode. The fingerprint and the ICE credentials are incompressible
// randomness (32 + ~26 bytes of entropy before candidates).

type CandidateType = 'host' | 'srflx' | 'relay' | 'prflx';

interface ParsedCandidate {
  typ: CandidateType;
  /** IP literal (canonical) or hostname (e.g. mDNS `.local`). */
  address: string;
  ipBytes: Uint8Array | null;
  family: 4 | 6 | 'name';
  port: number;
}

interface CodeCandidate {
  typ: CandidateType;
  address: string;
  port: number;
}

const CANDIDATE_KINDS: Array<{ typ: CandidateType; family: 4 | 6 | 'name' }> = [
  { typ: 'host', family: 4 },
  { typ: 'srflx', family: 4 },
  { typ: 'relay', family: 4 },
  { typ: 'host', family: 6 },
  { typ: 'srflx', family: 6 },
  { typ: 'relay', family: 6 },
  { typ: 'prflx', family: 4 },
  { typ: 'prflx', family: 6 },
  { typ: 'host', family: 'name' },
  { typ: 'srflx', family: 'name' },
  { typ: 'relay', family: 'name' },
  { typ: 'prflx', family: 'name' }
];

function parseIPv4(addr: string): Uint8Array | null {
  const parts = addr.split('.');
  if (parts.length !== 4) return null;
  const bytes = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    if (!/^\d{1,3}$/.test(parts[i]) || Number(parts[i]) > 255) return null;
    bytes[i] = Number(parts[i]);
  }
  return bytes;
}

function parseIPv6(addr: string): Uint8Array | null {
  let text = addr.trim().toLowerCase();
  if (!text.includes(':')) return null;
  if (text.includes('.')) {
    const idx = text.lastIndexOf(':');
    const v4 = parseIPv4(text.slice(idx + 1));
    if (idx < 0 || !v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    text = `${text.slice(0, idx + 1)}${hi}:${lo}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (part === '') return [];
    const vals: number[] = [];
    for (const g of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      vals.push(parseInt(g, 16));
    }
    return vals;
  };
  const left = parsePart(halves[0]);
  if (!left) return null;
  let groups: number[];
  if (halves.length === 1) {
    if (left.length !== 8) return null;
    groups = left;
  } else {
    const right = parsePart(halves[1]);
    if (!right) return null;
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...Array<number>(missing).fill(0), ...right];
  }
  const bytes = new Uint8Array(16);
  groups.forEach((g, i) => {
    bytes[i * 2] = g >> 8;
    bytes[i * 2 + 1] = g & 0xff;
  });
  return bytes;
}

function formatIp(bytes: Uint8Array): string {
  if (bytes.length === 4) return [...bytes].join('.');
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) groups.push(((bytes[i] << 8) | bytes[i + 1]).toString(16));
  return groups.join(':');
}

function isGlobalIPv6(bytes: Uint8Array): boolean {
  if (bytes.every((b) => b === 0)) return false;
  if (bytes.slice(0, 15).every((b) => b === 0) && bytes[15] === 1) return false; // ::1
  if (bytes[0] === 0xff) return false; // multicast
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return false; // fe80::/10 link-local
  if ((bytes[0] & 0xfe) === 0xfc) return false; // fc00::/7 unique-local
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0 && bytes[3] === 0) return false; // 2001::/32 Teredo tunnel, not native global
  return true;
}

/** Preference order over candidates: publicly reachable srflx mappings
 * first (that's what makes outside-LAN pairing work), then a global IPv6
 * host, then LAN host candidates, relays last. `selectCodeCandidates`
 * picks one per family/role from this ordering. */
function candidateRank(c: ParsedCandidate): number {
  if (c.typ === 'srflx') return c.family === 4 ? 0 : c.family === 6 ? 1 : 9;
  if (c.typ === 'prflx') return c.family === 4 ? 2 : 4;
  if (c.typ === 'host') {
    if (c.family === 6) return c.ipBytes && isGlobalIPv6(c.ipBytes) ? 3 : 6;
    return 5;
  }
  return c.family === 4 ? 7 : 8; // relay
}

function parseCodeCandidates(sdp: string): ParsedCandidate[] {
  const seen = new Set<string>();
  const parsed: Array<ParsedCandidate & { rank: number; index: number }> = [];
  sdp.split(/\r?\n/).forEach((line, index) => {
    if (!line.startsWith('a=candidate:')) return;
    const parts = line.slice('a=candidate:'.length).split(/\s+/);
    if (parts.length < 8 || parts[2].toLowerCase() !== 'udp') return;
    const typRaw = parts[parts.indexOf('typ') + 1]?.toLowerCase() ?? '';
    if (typRaw !== 'host' && typRaw !== 'srflx' && typRaw !== 'relay' && typRaw !== 'prflx') return;
    const port = Number(parts[5]);
    if (!Number.isInteger(port) || port < 0 || port > 65535) return;
    const rawAddress = parts[4];
    const ipBytes = rawAddress.includes(':') ? parseIPv6(rawAddress) : parseIPv4(rawAddress);
    const family: ParsedCandidate['family'] = ipBytes ? (ipBytes.length === 16 ? 6 : 4) : 'name';
    if (family === 'name' && !/^[A-Za-z0-9._-]+$/.test(rawAddress)) return;
    const address = ipBytes ? formatIp(ipBytes) : rawAddress;
    const key = `${typRaw}:${address.toLowerCase()}:${port}`;
    if (seen.has(key)) return;
    seen.add(key);
    const candidate: ParsedCandidate = { typ: typRaw, address, ipBytes, family, port };
    parsed.push({ ...candidate, rank: candidateRank(candidate), index });
  });
  parsed.sort((a, b) => a.rank - b.rank || a.index - b.index);
  if (parsed.length === 0) throw new Error('Не удалось найти ICE-кандидат для кода подключения');
  return parsed.map((c) => ({
    typ: c.typ,
    address: c.address,
    ipBytes: c.ipBytes,
    family: c.family,
    port: c.port
  }));
}

/** LAN host candidate quality: a routable RFC1918 address first (the
 * same-LAN path), then an mDNS name (resolvable on the same link), then a
 * public-IP interface address, then link-local 169.254 (only useful to a
 * peer on that very autoconfigured segment), loopback last. Gathering
 * order must NOT decide this: link-local addresses often appear first. */
function hostLanScore(c: ParsedCandidate): number {
  if (c.family === 'name') return 1;
  if (!c.ipBytes || c.ipBytes.length !== 4) return 4;
  const a = c.ipBytes[0];
  const b = c.ipBytes[1];
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 0;
  if (a === 127) return 4;
  if (a === 169 && b === 254) return 3;
  return 2;
}

/** The candidate set carried in a code (see the L2 format note above):
 * best IPv4 srflx (internet path), up to two LAN host candidates (same-LAN
 * pairs where the srflx address is unreachable without hairpinning; two
 * slots cover machines on several subnets/interfaces), the best global
 * IPv6 candidate (IPv6-only peers) and a TURN relay (CGNAT/symmetric-NAT
 * peers where no direct path exists). */
function selectCodeCandidates(all: ParsedCandidate[]): ParsedCandidate[] {
  const selected: ParsedCandidate[] = [];
  const push = (c: ParsedCandidate | undefined) => {
    if (!c) return;
    if (selected.some((s) => s.address.toLowerCase() === c.address.toLowerCase() && s.port === c.port)) return;
    selected.push(c);
  };
  push(all.find((c) => c.typ === 'srflx' && c.family === 4));
  const hostLans = all
    .filter((c) => c.typ === 'host' && (c.family === 4 || c.family === 'name'))
    .map((c, index) => ({ c, index, score: hostLanScore(c) }))
    .sort((x, y) => x.score - y.score || x.index - y.index);
  push(hostLans[0]?.c);
  push(hostLans[1]?.c);
  push(
    all.find(
      (c) =>
        c.family === 6 &&
        (c.typ === 'srflx' || (c.typ === 'host' && c.ipBytes !== null && isGlobalIPv6(c.ipBytes)))
    )
  );
  // Relay last: only reachable when direct paths fail (CGNAT/symmetric
  // NAT), but then it is the only path that works at all.
  push(all.find((c) => c.typ === 'relay' && c.family === 4) ?? all.find((c) => c.typ === 'relay'));
  if (selected.length === 0) push(all[0]);
  return selected.slice(0, 5);
}

interface SdpCodeFields {
  ufrag: string;
  pwd: string;
  fingerprint: Uint8Array;
  candidates: ParsedCandidate[];
}

function parseSdpCodeFields(sdp: string): SdpCodeFields {
  const lines = sdp.split(/\r?\n/).filter(Boolean);
  const valueOf = (prefix: string): string | undefined =>
    lines.find((l) => l.startsWith(prefix))?.slice(prefix.length).trim();
  const ufrag = valueOf('a=ice-ufrag:');
  const pwd = valueOf('a=ice-pwd:');
  if (!ufrag || !pwd) throw new Error('Не удалось найти ICE-учётные данные для кода подключения');
  const fpParts = valueOf('a=fingerprint:')?.split(/\s+/) ?? [];
  const hex = (fpParts[1] ?? '').replaceAll(':', '');
  if (fpParts[0]?.toLowerCase() !== 'sha-256' || !/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error('Не удалось прочитать отпечаток сертификата для кода подключения');
  }
  const fingerprint = new Uint8Array(32);
  for (let i = 0; i < 32; i++) fingerprint[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return { ufrag, pwd, fingerprint, candidates: selectCodeCandidates(parseCodeCandidates(sdp)) };
}

function crc16ccitt(bytes: Uint8Array): number {
  let crc = 0xffff;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

function u16be(v: number): Uint8Array {
  return Uint8Array.of((v >> 8) & 0xff, v & 0xff);
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function encodeBinaryCode(payload: CodePayload): string {
  const sdp = payload.sdp.sdp;
  if (typeof sdp !== 'string') throw new Error('Не удалось сформировать код подключения');
  const fields = parseSdpCodeFields(sdp);
  const enc = new TextEncoder();
  const ufragBytes = enc.encode(fields.ufrag);
  const pwdBytes = enc.encode(fields.pwd);
  if (ufragBytes.length > 255 || pwdBytes.length > 255) {
    throw new Error('Не удалось сформировать код подключения');
  }
  const pairSeq = payload.pair === undefined ? null : Number(payload.pair);
  const candidateParts: Uint8Array[] = [];
  for (const candidate of fields.candidates) {
    const kindIndex = CANDIDATE_KINDS.findIndex(
      (k) => k.typ === candidate.typ && k.family === candidate.family
    );
    if (kindIndex < 0) throw new Error('Не удалось сформировать код подключения');
    candidateParts.push(Uint8Array.of(kindIndex));
    if (candidate.family === 'name') {
      const nameBytes = enc.encode(candidate.address);
      if (nameBytes.length > 255) throw new Error('Не удалось сформировать код подключения');
      candidateParts.push(Uint8Array.of(nameBytes.length), nameBytes);
    } else {
      candidateParts.push(candidate.ipBytes as Uint8Array);
    }
    candidateParts.push(u16be(candidate.port));
  }

  const body = concatBytes([
    Uint8Array.of(pairSeq === null ? 0 : 1),
    ...(pairSeq === null ? [] : [u16be(pairSeq)]),
    Uint8Array.of(ufragBytes.length),
    ufragBytes,
    Uint8Array.of(pwdBytes.length),
    pwdBytes,
    fields.fingerprint,
    Uint8Array.of(fields.candidates.length),
    ...candidateParts
  ]);
  const full = concatBytes([body, u16be(crc16ccitt(body))]);
  return `${payload.kind === 'offer' ? 'O.' : 'A.'}${bytesToB64Url(full)}`;
}

function synthesizedPriority(typ: CandidateType): string {
  const typePref: Record<CandidateType, number> = { host: 126, srflx: 100, prflx: 110, relay: 0 };
  return String(((typePref[typ] << 24) + (65535 << 8) + 255) >>> 0);
}

/** Rebuild the SDP exactly in the shape Chromium generates: the m-line
 * format token is the literal `webrtc-datachannel` (not the port number).
 * With a numeric port there, Chromium's parser synthesises a legacy
 * sctpmap entry and then rejects `a=sctp-port:` as conflicting with it
 * ("sctp-port attribute can't be used with sctpmap"); verified against
 * a live Chromium build, whose native SDP also carries
 * `a=max-message-size:262144`. */
function buildSdpFromCode(
  kind: CodePayload['kind'],
  fields: { ufrag: string; pwd: string; fingerprint: Uint8Array; candidates: CodeCandidate[] }
): string {
  const fingerprint = [...fields.fingerprint]
    .map((b) => b.toString(16).toUpperCase().padStart(2, '0'))
    .join(':');
  const lines = [
    'v=0',
    'o=- 0 0 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    `a=ice-ufrag:${fields.ufrag}`,
    `a=ice-pwd:${fields.pwd}`,
    `a=fingerprint:sha-256 ${fingerprint}`,
    `a=setup:${kind === 'offer' ? 'actpass' : 'active'}`,
    'a=mid:0',
    'a=sctp-port:5000',
    'a=max-message-size:262144',
    ...fields.candidates.map(
      (c, i) => `a=candidate:${i + 1} 1 udp ${synthesizedPriority(c.typ)} ${c.address} ${c.port} typ ${c.typ}`
    ),
    'a=end-of-candidates'
  ];
  return lines.join('\r\n') + '\r\n';
}

function decodeBinaryCode(bytes: Uint8Array, kind: CodePayload['kind']): CodePayload {
  const truncated = () => new Error('Код подключения обрезан — скопируйте его целиком');
  if (bytes.length < 2) throw truncated();
  const body = bytes.slice(0, -2);
  const storedCrc = (bytes[bytes.length - 2] << 8) | bytes[bytes.length - 1];
  if (crc16ccitt(body) !== storedCrc) {
    throw new Error('Код подключения повреждён (не совпала контрольная сумма) — скопируйте его целиком');
  }
  let pos = 0;
  const need = (n: number) => {
    if (pos + n > body.length) throw truncated();
  };
  const readU8 = (): number => {
    need(1);
    return body[pos++];
  };
  const readU16 = (): number => {
    need(2);
    const v = (body[pos] << 8) | body[pos + 1];
    pos += 2;
    return v;
  };
  const readBytes = (n: number): Uint8Array => {
    need(n);
    const v = body.slice(pos, pos + n);
    pos += n;
    return v;
  };
  const readText = (): string => new TextDecoder().decode(readBytes(readU8()));

  const flags = readU8();
  const pair = flags & 1 ? String(readU16()) : undefined;
  const ufrag = readText();
  const pwd = readText();
  const fingerprint = readBytes(32);
  const count = readU8();
  if (!ufrag || !pwd || count === 0) throw new Error('Некорректный код подключения');
  const candidates: CodeCandidate[] = [];
  for (let i = 0; i < count; i++) {
    const kindIndex = readU8();
    const spec = CANDIDATE_KINDS[kindIndex];
    if (!spec) throw new Error('Некорректный код подключения');
    const address =
      spec.family === 'name'
        ? readText()
        : formatIp(readBytes(spec.family === 6 ? 16 : 4));
    candidates.push({ typ: spec.typ, address, port: readU16() });
  }
  if (pos !== body.length) throw new Error('Некорректный код подключения');
  return {
    kind,
    pair,
    sdp: { type: kind, sdp: buildSdpFromCode(kind, { ufrag, pwd, fingerprint, candidates }) }
  };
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

/** Legacy L1 code format: `L1.` + base64url(gzip("<kind>\n<pair|->\n<minified SDP>")),
 * typically a few hundred characters instead of several KB. Kept as a
 * fallback for pairings started by an older build (their pair id is a UUID,
 * which does not fit the L2 numeric field) and for decoding old codes. */
async function encodeLegacyCode(payload: CodePayload): Promise<string> {
  const sdp = typeof payload.sdp.sdp === 'string' ? minifySdp(payload.sdp.sdp) : '';
  const text = `${payload.kind}\n${payload.pair ?? '-'}\n${sdp}`;
  const compressed = await compressBytes(new TextEncoder().encode(text));
  return 'L1.' + bytesToB64Url(compressed);
}

/** L2 binary codes are the default (~100 chars); pairings inherited from an
 * old build carry a UUID pair id, so their answers stay L1 and the old
 * host can still read them. */
async function encodeCode(payload: CodePayload): Promise<string> {
  if (payload.pair !== undefined) {
    const seq = /^\d+$/.test(payload.pair) ? Number(payload.pair) : NaN;
    if (!Number.isSafeInteger(seq) || seq > 0xffff) return encodeLegacyCode(payload);
  }
  return encodeBinaryCode(payload);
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
  // Codes pasted from a messenger may be wrapped with newlines/spaces inside;
  // base64url payloads never legitimately contain whitespace.
  const compact = trimmed.replaceAll(/\s/g, '');
  try {
    if (compact.startsWith('O.') || compact.startsWith('A.')) {
      const kind: CodePayload['kind'] = compact.startsWith('O.') ? 'offer' : 'answer';
      if (kind !== expected) throw wrongKindError(expected);
      return decodeBinaryCode(b64UrlToBytes(compact.slice(2)), kind);
    }
    if (compact.startsWith('L1.')) {
      const plain = await decompressBytes(b64UrlToBytes(compact.slice(3)));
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
    const parsed = JSON.parse(new TextDecoder().decode(b64UrlToBytes(compact))) as Partial<CodePayload>;
    if (!parsed || parsed.kind !== expected || !parsed.sdp || typeof parsed.sdp !== 'object') {
      throw wrongKindError(expected);
    }
    return parsed as CodePayload;
  } catch (e) {
    dbg('decode', `failed (expected ${expected}): ${e instanceof Error ? e.message : String(e)}`);
    if (e instanceof Error && (e.message.includes('Не похоже') || e.message.includes('Код подключения'))) {
      throw e;
    }
    throw new Error('Некорректный код подключения');
  }
}

/** Wait until ICE gathering finishes (or a timeout), so the code carries
 * srflx candidates already and no trickle phase is needed afterwards. */
function waitIceGathered(pc: RTCPeerConnection, timeoutMs = 10000): Promise<void> {
  if (pc.iceGatheringState === 'complete') {
    dbg('ice', 'gathering already complete');
    return Promise.resolve();
  }
  const started = Date.now();
  return new Promise((resolve) => {
    let done = false;
    let graceTimer: number | undefined;
    const timer = window.setTimeout(() => finish('TIMEOUT'), timeoutMs);
    const finish = (why: string) => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      if (graceTimer !== undefined) window.clearTimeout(graceTimer);
      dbg(
        'ice',
        `gathering ${why} in ${Date.now() - started}ms state=${pc.iceGatheringState} cands=[${candidateSummary(pc.localDescription?.sdp)}]`
      );
      resolve();
    };
    const armGrace = (ms: number, why: string) => {
      if (graceTimer !== undefined) window.clearTimeout(graceTimer);
      graceTimer = window.setTimeout(() => finish(why), ms);
      dbg('ice', `${why} arrived; grace ${ms}ms for remaining candidates`);
    };
    pc.onicecandidate = (e) => {
      if (e.candidate) {
        const c = e.candidate;
        dbg('ice', `candidate ${c.type ?? '?'} ${c.address ?? '?'}:${c.port} ${c.protocol}`);
        // With manual code exchange the peer's ICE clock starts ticking as
        // soon as the remote description is applied (~15s to failure in
        // Chromium), so every second spent waiting for gathering eats the
        // window the other side has to relay the answer code back. Once an
        // srflx candidate is in, remaining host candidates are normally
        // already gathered; a short grace covers the rest. A relay
        // candidate (TURN allocation) usually lands a bit later, so it
        // re-arms a shorter grace to make sure it is included in the code.
        // (Full gathering can otherwise drag on for tens of seconds when
        // one configured STUN/TURN server is unreachable.)
        if (c.type === 'srflx' && graceTimer === undefined) {
          armGrace(2500, 'srflx+grace');
        } else if (c.type === 'relay') {
          armGrace(1200, 'relay+grace');
        }
      } else {
        finish('complete');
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
  const payload = await decodeCode(code, 'offer');
  dbg('guest', `offer code decoded pair=${payload.pair ?? '-'} ${sdpFieldsSummary(payload.sdp.sdp)}`);
  closeGuest();
  const pc = new RTCPeerConnection({ iceServers: getIceServers() });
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
    dbg('guest', `datachannel received label=${e.channel.label}`);
    guestDc.onopen = () => {
      dbg('guest', 'datachannel OPEN');
      resolveOpen();
    };
    guestDc.onclose = () => {
      dbg('guest', 'datachannel closed');
      rejectOpen(new Error('P2P-канал закрыт'));
    };
  };
  pc.onconnectionstatechange = () => {
    dbg('guest', `connectionState=${pc.connectionState} ice=${pc.iceConnectionState}`);
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
      rejectOpen(new Error('Не удалось установить P2P-соединение (ICE)'));
    }
  };
  pc.oniceconnectionstatechange = () => {
    dbg('guest', `iceConnectionState=${pc.iceConnectionState} conn=${pc.connectionState}`);
    noteIceState(pc, 'guest');
  };
  try {
    await pc.setRemoteDescription(payload.sdp);
    dbg('guest', 'setRemoteDescription(offer) OK');
  } catch (e) {
    dbg('guest', `setRemoteDescription(offer) FAILED: ${String(e)}`);
    throw e;
  }
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  await waitIceGathered(pc);
  const local = pc.localDescription;
  if (!local) throw new Error('Не удалось сформировать ответный код');
  dbg('guest', `local description gathered: ${sdpFieldsSummary(local.sdp)}`);
  let answerCode: string;
  try {
    answerCode = await encodeCode({ kind: 'answer', sdp: local.toJSON(), pair: payload.pair });
    dbg('guest', `answer code created len=${answerCode.length} prefix=${answerCode.slice(0, 2)} pair=${payload.pair ?? '-'}`);
  } catch (e) {
    dbg('guest', `answer code encode FAILED: ${String(e)}`);
    closeGuest();
    throw e;
  }
  return { answerCode, opened };
}

// --- Host side: bridge the DataChannel to the embedded room server ---

interface HostPairing {
  pc: RTCPeerConnection;
  ws: WebSocket | null;
}

const hostPairings = new Map<string, HostPairing>();

/** Invitation numbers in L2 codes are a small sequential counter instead of
 * a UUID: the answer just echoes it back so the host can route it to the
 * right pairing. Predictability is harmless — the number alone proves
 * nothing without the fingerprint/credentials, and a stale number simply
 * finds no live pairing. Keyed as a decimal string for the map/UI. */
let nextPairSeq = 1;

function allocatePairId(): string {
  for (let i = 0; i < 0x10000; i++) {
    const seq = nextPairSeq;
    nextPairSeq = nextPairSeq >= 0xffff ? 1 : nextPairSeq + 1;
    const id = String(seq);
    if (!hostPairings.has(id)) return id;
  }
  throw new Error('Не хватает свободных номеров приглашений');
}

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
  const pairId = allocatePairId();
  const pc = new RTCPeerConnection({ iceServers: getIceServers() });
  const pairing: HostPairing = { pc, ws: null };
  hostPairings.set(pairId, pairing);
  dbg('host', `creating invitation pair=${pairId}`);
  const dc = pc.createDataChannel('lanvoice-signaling', { ordered: true });
  dc.onopen = () => {
    dbg('host', `pair ${pairId}: datachannel OPEN`);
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
    dbg('host', `pair ${pairId}: datachannel closed`);
    try {
      pairing.ws?.close();
    } catch {
      // already closed
    }
    pairing.ws = null;
    onState?.('Отключён');
  };
  pc.onconnectionstatechange = () => {
    dbg('host', `pair ${pairId}: connectionState=${pc.connectionState} ice=${pc.iceConnectionState}`);
    if (pc.connectionState === 'failed') onState?.('ICE-подключение не удалось');
    else if (pc.connectionState === 'connected') onState?.('ICE соединён, ждём канал…');
  };
  pc.oniceconnectionstatechange = () => {
    dbg('host', `pair ${pairId}: iceConnectionState=${pc.iceConnectionState} conn=${pc.connectionState}`);
    noteIceState(pc, `host pair ${pairId}`);
  };
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await waitIceGathered(pc);
  const local = pc.localDescription;
  if (!local) throw new Error('Не удалось сформировать код приглашения');
  dbg('host', `pair ${pairId}: local description gathered: ${sdpFieldsSummary(local.sdp)}`);
  let code: string;
  try {
    code = await encodeCode({ kind: 'offer', sdp: local.toJSON(), pair: pairId });
    dbg('host', `pair ${pairId}: offer code created len=${code.length} prefix=${code.slice(0, 2)}`);
  } catch (e) {
    dbg('host', `pair ${pairId}: offer code encode FAILED: ${String(e)}`);
    closeHostPairing(pairId);
    throw e;
  }
  onState?.('Код готов — отправьте его другу');
  return { code, pairId };
}

export async function acceptAnswerCode(code: string): Promise<void> {
  if (hostPairings.size === 0) throw new Error('Сначала создайте код приглашения');
  const payload = await decodeCode(code, 'answer');
  dbg('host', `answer code decoded pair=${payload.pair ?? '-'} ${sdpFieldsSummary(payload.sdp.sdp)}`);
  let pairing: HostPairing | undefined;
  if (payload.pair) {
    pairing = hostPairings.get(payload.pair);
    if (!pairing) {
      dbg('host', `answer pair=${payload.pair} matches no active invitation (active: ${[...hostPairings.keys()].join(', ') || 'none'})`);
      throw new Error('Ответный код не соответствует ни одному активному приглашению');
    }
  } else if (hostPairings.size === 1) {
    pairing = hostPairings.values().next().value as HostPairing;
  } else {
    throw new Error('Неопределённость: код без метки приглашения, а приглашений несколько');
  }
  // Applying an answer twice (e.g. the connect button clicked again
  // after a successful apply) lands here with signalingState 'stable' and throws
  // InvalidStateError. Treat an already-applied answer as success.
  if (pairing.pc.signalingState === 'stable') {
    if (pairing.pc.remoteDescription) return;
    throw new Error('Приглашение больше не активно: локальное предложение не установлено');
  }
  try {
    await pairing.pc.setRemoteDescription(payload.sdp);
    dbg('host', `setRemoteDescription(answer) OK sig=${pairing.pc.signalingState}`);
  } catch (e) {
    dbg('host', `setRemoteDescription(answer) FAILED: ${String(e)}`);
    throw e;
  }
}
