// lanvoice-signaling host bridge for the headless lanvoice-server.
//
// The desktop client publishes a hosted room by registering as a
// signaling host and bridging each guest's WebRTC DataChannel to the
// embedded room server over a local WebSocket (src/core/signaling.ts:
// startHosting/hostAddGuest/bridgeToLocalServer). This bridge performs
// exactly the host side of that protocol in Node (werift WebRTC), so a
// standalone lanvoice-server can be listed in the public room listing
// and joined by guests from any network without port forwarding.
//
// Environment:
//   SIGNALING_URL           wss://lanvoice-signaling.fly.dev/signal (default)
//   LOCAL_WS_URL            ws://127.0.0.1:7777/ws          (default)
//   LOCAL_HEALTH_URL        http://127.0.0.1:7777/health    (default)
//   ROOM_NAME               public listing name             (default "LanVoice")
//   ROOM_PUBLIC             "1" publish publicly (default "1"), "0" code-only
//   ROOM_PASSWORD_PROTECTED "1" if the local server has a password (default "0")
//   ROOM_COUNTRY_CODE       ISO country code for the listing flag (e.g. "KZ");
//                           when unset, looked up once from ipapi.co

import { RTCPeerConnection } from 'werift';
import WebSocket from 'ws';
import { randomUUID } from 'node:crypto';
import http from 'node:http';

const SIGNALING_URL = process.env.SIGNALING_URL || 'wss://lanvoice-signaling.fly.dev/signal';
const LOCAL_WS_URL = process.env.LOCAL_WS_URL || 'ws://127.0.0.1:7777/ws';
const LOCAL_HEALTH_URL = process.env.LOCAL_HEALTH_URL || 'http://127.0.0.1:7777/health';
const ROOM_NAME = process.env.ROOM_NAME || 'LanVoice';
const ROOM_PUBLIC = process.env.ROOM_PUBLIC !== '0';
const PASSWORD_PROTECTED = process.env.ROOM_PASSWORD_PROTECTED === '1';

// ISO alpha-2 country code for the public listing flag, validated the
// same way as the signaling server ('XX'/junk = no flag).
function cleanCountryCode(v) {
  const code = String(v ?? '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(code) && code !== 'XX' ? code : '';
}
const ENV_COUNTRY = cleanCountryCode(process.env.ROOM_COUNTRY_CODE);
let countryPromise = null;
function resolveCountry() {
  if (ENV_COUNTRY) return Promise.resolve(ENV_COUNTRY);
  countryPromise ??= (async () => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2500);
    try {
      const res = await fetch('https://ipapi.co/country/', { signal: ctrl.signal });
      return res.ok ? cleanCountryCode(await res.text()) : '';
    } catch {
      return '';
    } finally {
      clearTimeout(timer);
    }
  })();
  return countryPromise;
}

// Same STUN-only set as the desktop client (src/core/rtc.ts getIceServers
// without a user-configured TURN).
const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.qq.com:3478' },
  { urls: 'stun:stun.miwifi.com:3478' }
];

const hostPeerId = randomUUID();
let sock = null;
let roomCode = null;
let reconnectTimer = null;
let updateTimer = null;
let lastReportedPeers = -1;
const pairings = new Map();

function log(scope, msg) {
  console.log(`[${new Date().toISOString()}] [${scope}] ${msg}`);
}

function sendSignal(obj) {
  if (sock && sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify(obj));
}

function safeClose(x) {
  try { x?.close(); } catch { /* ignore */ }
}

// --- candidate queueing, mirroring signaling.ts Link helpers ---
function localCandidate(p, c, send) {
  if (p.sent) send(c); else p.localQueue.push(c);
}
function releaseLocal(p, send) {
  p.sent = true;
  for (const c of p.localQueue.splice(0)) send(c);
}
async function applyRemote(p, desc) {
  await p.pc.setRemoteDescription(desc);
  p.hasRemote = true;
  for (const c of p.remoteQueue.splice(0)) {
    try { await p.pc.addIceCandidate(c); }
    catch (e) { log('ice', `addIceCandidate failed: ${e}`); }
  }
}
async function remoteCandidate(p, c) {
  if (!p.hasRemote) { p.remoteQueue.push(c); return; }
  try { await p.pc.addIceCandidate(c); }
  catch (e) { log('ice', `addIceCandidate failed: ${e}`); }
}

function closePairing(peerId) {
  const p = pairings.get(peerId);
  if (!p) return;
  pairings.delete(peerId);
  if (p.openTimer) clearTimeout(p.openTimer);
  safeClose(p.ws);
  p.ws = null;
  safeClose(p.dc);
  safeClose(p.pc);
  log('host', `guest ${peerId} pairing closed`);
}

function bridgeToLocalServer(p) {
  const ws = new WebSocket(LOCAL_WS_URL);
  p.ws = ws;
  ws.on('open', () => {
    log('bridge', `guest ${p.peerId}: local ws open`);
    for (const t of p.wsQueue.splice(0)) ws.send(t);
  });
  ws.on('message', (data) => {
    const text = data.toString();
    if (p.dc && p.dc.readyState === 'open') {
      try { p.dc.send(text); } catch (e) { log('bridge', `dc send failed: ${e}`); }
    }
  });
  ws.on('error', (e) => log('bridge', `guest ${p.peerId}: local ws error: ${e.message}`));
  ws.on('close', () => {
    if (p.ws !== ws) return;
    p.ws = null;
    if (p.dc && p.dc.readyState === 'open') safeClose(p.dc);
  });
}

async function hostAddGuest(peerId, probe = false) {
  if (pairings.has(peerId)) closePairing(peerId);
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  const dc = pc.createDataChannel('lanvoice-signaling', { ordered: true });
  const p = {
    peerId, pc, dc, ws: null, wsQueue: [],
    hasRemote: false, remoteQueue: [], localQueue: [], sent: false,
    open: false, openTimer: null, candTypesSeen: new Set(), probe
  };
  pairings.set(peerId, p);
  log('host', `guest ${peerId} joined, creating offer`);

  const sendCand = (c) => sendSignal({ type: 'candidate', to: peerId, data: c });
  pc.onicecandidate = (e) => {
    if (!e.candidate) return;
    const c = typeof e.candidate.toJSON === 'function' ? e.candidate.toJSON() : e.candidate;
    const m = /typ (\w+)/.exec(c.candidate || '');
    const type = m?.[1];
    if (type && !p.candTypesSeen.has(type)) {
      p.candTypesSeen.add(type);
      log('ice', `guest ${peerId}: local candidate type ${type}`);
    }
    localCandidate(p, c, sendCand);
  };
  pc.onconnectionstatechange = () => {
    log('host', `guest ${peerId}: connectionState=${pc.connectionState} ice=${pc.iceConnectionState}`);
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') closePairing(peerId);
  };
  pc.oniceconnectionstatechange = () => {
    if (pc.iceConnectionState === 'failed') closePairing(peerId);
  };
  dc.onopen = () => {
    log('host', `guest ${peerId}: datachannel OPEN`);
    p.open = true;
    if (p.openTimer) clearTimeout(p.openTimer);
    // Hidden ping probe (connect screen): connectivity is what was
    // measured; never bridge it to the local room server.
    if (probe) return;
    bridgeToLocalServer(p);
  };
  dc.onmessage = (e) => {
    const data = typeof e.data === 'string' ? e.data : e.data?.toString?.();
    if (typeof data !== 'string') return;
    const ws = p.ws;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(data);
    else if (!ws || ws.readyState === WebSocket.CONNECTING) p.wsQueue.push(data);
  };
  dc.onclose = () => { log('host', `guest ${peerId}: datachannel closed`); closePairing(peerId); };
  dc.onerror = (e) => log('host', `guest ${peerId}: datachannel error ${e?.error?.message || e}`);

  p.openTimer = setTimeout(() => {
    if (!p.open) { log('host', `guest ${peerId}: open timeout, closing`); closePairing(peerId); }
  }, 30000);

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  const local = pc.localDescription;
  if (local) sendSignal({ type: 'offer', to: peerId, data: local.toJSON() });
  releaseLocal(p, sendCand);
}

async function onSignalMessage(m) {
  switch (m.type) {
    case 'hosted': {
      roomCode = m.room ?? null;
      log('host', `room registered code=${roomCode} public=${ROOM_PUBLIC} name="${ROOM_NAME}"`);
      reportPeers(true);
      break;
    }
    case 'peer_joined':
      if (m.peer_id) await hostAddGuest(m.peer_id, m.probe === true);
      break;
    case 'peer_left': {
      // Mirror the desktop host: a guest closes its signaling socket
      // ~500 ms after the DataChannel opens (signaling.ts guest side),
      // which surfaces here as peer_left. The bridged session must
      // survive that — only pairings that never opened are closed;
      // an open DataChannel ends on its own when the guest goes away.
      const p = m.peer_id ? pairings.get(m.peer_id) : undefined;
      if (p && (!p.open || p.probe)) closePairing(m.peer_id);
      else if (p) log('host', `guest ${m.peer_id} left signaling (datachannel open, keeping session)`);
      break;
    }
    case 'answer': {
      const p = m.from ? pairings.get(m.from) : undefined;
      if (p && m.data) await applyRemote(p, m.data);
      break;
    }
    case 'candidate': {
      const p = m.from ? pairings.get(m.from) : undefined;
      if (p && m.data) await remoteCandidate(p, m.data);
      break;
    }
    case 'error':
      log('signal', `server error: ${m.message ?? '?'}`);
      break;
    default:
      log('signal', `unhandled ${m.type}`);
  }
}

let chain = Promise.resolve();
function enqueue(m) {
  chain = chain.then(() => onSignalMessage(m)).catch((e) => log('signal', `handler error for ${m.type}: ${e}`));
}

function fetchLocalPeers() {
  return new Promise((resolve) => {
    const req = http.get(LOCAL_HEALTH_URL, { timeout: 3000 }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        try { resolve(JSON.parse(body).peers ?? null); } catch { resolve(null); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

async function reportPeers(force = false) {
  if (!roomCode) return;
  const peers = await fetchLocalPeers();
  if (peers === null) return;
  const count = Math.max(1, peers);
  // Always send a periodic update: the signaling server refreshes the
  // room's last_seen on update, keeping the public listing alive within
  // the 120 s room TTL even between peer-count changes.
  void force;
  sendSignal({ type: 'update', peers: count });
  lastReportedPeers = count;
}

function connect() {
  log('signal', `connecting ${SIGNALING_URL} as host ${hostPeerId}`);
  const ws = new WebSocket(SIGNALING_URL);
  sock = ws;
  ws.on('open', async () => {
    log('signal', 'socket open, registering host');
    const country = ROOM_PUBLIC ? await resolveCountry() : '';
    sendSignal({
      type: 'host',
      peer_id: hostPeerId,
      public: ROOM_PUBLIC,
      name: ROOM_NAME,
      password_protected: PASSWORD_PROTECTED,
      country_code: country || undefined,
      peers: 1
    });
  });
  ws.on('message', (data) => {
    try { enqueue(JSON.parse(data.toString())); }
    catch { log('signal', 'unparseable message dropped'); }
  });
  ws.on('error', (e) => log('signal', `socket error: ${e.message}`));
  ws.on('close', () => {
    log('signal', 'socket closed');
    if (sock === ws) sock = null;
    roomCode = null;
    lastReportedPeers = -1;
    for (const id of [...pairings.keys()]) closePairing(id);
    if (updateTimer) { clearInterval(updateTimer); updateTimer = null; }
    if (!reconnectTimer) {
      reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, 5000);
    }
  });
}

updateTimer = setInterval(() => { reportPeers(false); }, 15000);
connect();

function shutdown() {
  log('signal', 'shutting down');
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (updateTimer) clearInterval(updateTimer);
  for (const id of [...pairings.keys()]) closePairing(id);
  sendSignal({ type: 'leave' });
  safeClose(sock);
  setTimeout(() => process.exit(0), 300).unref?.();
  setTimeout(() => process.exit(0), 1000);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
