// Mock guest for bridge testing: joins via signaling, answers the host
// offer, opens the DataChannel, sends a LanVoice Hello envelope and
// expects a Welcome (then a Chat echo) back through the bridge.
// Usage: node guest.mjs <signalingUrl> <roomCode>
import { RTCPeerConnection } from 'werift';
import WebSocket from 'ws';

const url = process.argv[2] || 'ws://127.0.0.1:18080/signal';
const code = process.argv[3];
if (!code) { console.error('usage: guest.mjs <signalingUrl> <code>'); process.exit(2); }

const myId = 'guest-' + Math.random().toString(36).slice(2, 10);
const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.qq.com:3478' },
  { urls: 'stun:stun.miwifi.com:3478' }
];

const sock = new WebSocket(url);
let pc = null, dc = null, hostId = null;
let hasRemote = false, sent = false;
const remoteQueue = [], localQueue = [];
let phase = 'connect';
let done = false;
const deadline = setTimeout(() => { console.error('TIMEOUT phase=' + phase); process.exit(1); }, 30000);

function send(obj) { if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify(obj)); }
function localCand(c) { if (sent) send({ type: 'candidate', to: hostId, data: c }); else localQueue.push(c); }
function releaseLocal() { sent = true; for (const c of localQueue.splice(0)) send({ type: 'candidate', to: hostId, data: c }); }
async function applyRemote(desc) {
  await pc.setRemoteDescription(desc);
  hasRemote = true;
  for (const c of remoteQueue.splice(0)) { try { await pc.addIceCandidate(c); } catch (e) { console.error('addIceCandidate', e); } }
}
async function remoteCand(c) {
  if (!hasRemote) { remoteQueue.push(c); return; }
  try { await pc.addIceCandidate(c); } catch (e) { console.error('addIceCandidate', e); }
}

sock.on('open', () => {
  console.log('guest signaling open, joining', code);
  send({ type: 'join', room: code, peer_id: myId });
});
sock.on('error', (e) => console.error('guest ws error', e.message));
sock.on('message', async (data) => {
  let m; try { m = JSON.parse(data.toString()); } catch { return; }
  try {
    switch (m.type) {
      case 'joined': {
        hostId = m.peers?.[0];
        console.log('joined, hostId=', hostId);
        phase = 'waiting-offer';
        break;
      }
      case 'offer': {
        phase = 'offer';
        pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
        pc.onicecandidate = (e) => { if (e.candidate) localCand(e.candidate.toJSON ? e.candidate.toJSON() : e.candidate); };
        pc.onconnectionstatechange = () => console.log('guest pc', pc.connectionState, pc.iceConnectionState);
        pc.ondatachannel = (e) => {
          dc = e.channel;
          console.log('guest datachannel created:', dc.label);
          dc.onopen = () => {
            phase = 'hello';
            console.log('guest DC OPEN, sending Hello');
            // Protocol v2: the password field is gone — a password room
            // answers Hello with a Challenge and expects a second Hello
            // carrying an HMAC proof, which this mock does not implement
            // (open rooms only, as before).
            dc.send(JSON.stringify({ v: 2, type: 'hello', payload: { name: 'MockGuest', proof: null, avatar: null, about: '', color: '', client_id: 'mockguest-1' } }));
            // Mirror the real guest (signaling.ts): the signaling socket
            // is closed 500 ms after the DataChannel opens. The host
            // sees peer_left then, and must keep the bridged session.
            setTimeout(() => { try { sock.close(); } catch {} console.log('guest signaling closed (post-DC)'); }, 500);
          };
          dc.onmessage = (e) => {
            const text = typeof e.data === 'string' ? e.data : e.data?.toString?.();
            console.log('guest DC <-', text?.slice(0, 300));
            if (phase === 'hello' && text?.includes('"welcome"')) {
              phase = 'chat-wait';
              // Delay past the signaling close + peer_left: if the host
              // wrongly tears the pairing down on peer_left, the DC
              // closes before this fires and the test fails.
              setTimeout(() => {
                if (dc.readyState !== 'open') { console.error('FAIL guest DC not open for chat, state=', dc.readyState); process.exit(1); }
                phase = 'chat';
                dc.send(JSON.stringify({ v: 2, type: 'send_chat', payload: { text: 'hello via bridge', reply: null } }));
              }, 2000);
            } else if (phase === 'chat' && text?.includes('hello via bridge')) {
              done = true;
              console.log('PASS guest received chat echo through bridge (after signaling close)');
              clearTimeout(deadline);
              try { dc.close(); pc.close(); } catch {}
              sock.close();
              process.exit(0);
            }
          };
          dc.onclose = () => {
            console.log('guest DC closed');
            if (!done) { console.error('FAIL guest DC closed prematurely phase=' + phase); process.exit(1); }
          };
          dc.onerror = (e) => console.error('guest DC error', e?.error?.message || e);
        };
        await applyRemote(m.data);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        send({ type: 'answer', to: hostId, data: pc.localDescription.toJSON() });
        releaseLocal();
        console.log('guest answer sent');
        break;
      }
      case 'candidate':
        if (pc) await remoteCand(m.data);
        break;
      case 'error':
        console.error('guest signaling error', m.message);
        break;
    }
  } catch (e) {
    console.error('guest handler error', e);
  }
});
