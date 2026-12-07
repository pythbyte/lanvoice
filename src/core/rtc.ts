import { settings } from './settings';

export type Role = 'mic' | 'cam' | 'screen';

export type SignalData = {
  description?: RTCSessionDescriptionInit;
  candidate?: RTCIceCandidateInit;
};

export interface RtcEvents {
  signal(to: string, data: SignalData): void;
  track(peerId: string, role: Role, track: MediaStreamTrack): void;
  state(peerId: string, state: RTCPeerConnectionState): void;
  fileChannel(peerId: string, channel: RTCDataChannel): void;
}

export const CAMERA_BITRATE = 2_500_000;
const AUDIO_BITRATE = 64_000;

/** Public STUN servers: let ICE discover srflx candidates so media can
 * go direct peer-to-peer outside the LAN (UDP hole punching). On a LAN
 * these are simply unused extra candidates. The Chinese servers matter:
 * Google STUN is unreachable from mainland China, so a peer there can
 * only learn its public mapping via a reachable local STUN (Tencent /
 * Xiaomi). ICE tries every configured server; unreachable ones just
 * time out and are skipped.
 *
 * TURN is optional and off by default: it is a last-resort relay for NAT
 * topologies where hole punching cannot work at all — carrier CGNAT
 * behind a mobile hotspot (double NAT with endpoint-dependent mapping):
 * the srflx candidate then exists only as a mapping toward the STUN
 * server, and the peer's checks to it are dropped. Relay candidates have
 * the lowest ICE priority, so direct paths are always tried first; media
 * is still DTLS-encrypted end-to-end (the relay only forwards
 * ciphertext). A TURN server is used only when the user configured their
 * own in settings (e.g. a self-hosted coturn). */
const STUN_ONLY_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.qq.com:3478' },
  { urls: 'stun:stun.miwifi.com:3478' }
];

/** ICE servers for a new PeerConnection: STUN, plus the user's TURN
 * server if one is configured in settings. Read at connection creation
 * time, so changing the setting applies to the next connection. */
export function getIceServers(): RTCIceServer[] {
  const s = settings.get();
  const url = s.turnUrl.trim();
  if (!url) return [...STUN_ONLY_SERVERS];
  const server: RTCIceServer = { urls: url };
  const username = s.turnUsername.trim();
  if (username) server.username = username;
  if (s.turnPassword) server.credential = s.turnPassword;
  return [...STUN_ONLY_SERVERS, server];
}

/** Per-track numbers from the last `getStats()` poll. Bitrates/loss are
 * deltas since the previous poll; `sent*` mirrors are our outbound side. */
export interface TrackStats {
  fps: number | null;
  width: number | null;
  height: number | null;
  bitrateKbps: number | null;
  lossPct: number | null;
  sentFps: number | null;
  sentBitrateKbps: number | null;
}

export interface PeerStats {
  rttMs: number | null;
  /** Inbound jitter (audio), ms. */
  jitterMs: number | null;
  /** Aggregate inbound loss this interval, %. */
  lossPct: number | null;
  /** Loss of *our sent* streams as reported by the receiver, %. */
  outboundLossPct: number | null;
  mic: TrackStats;
  cam: TrackStats;
  screen: TrackStats;
}

function emptyTrackStats(): TrackStats {
  return {
    fps: null,
    width: null,
    height: null,
    bitrateKbps: null,
    lossPct: null,
    sentFps: null,
    sentBitrateKbps: null
  };
}

interface StatCounters {
  ts: number;
  bytes: number;
  packets: number;
  lost: number;
  frames: number;
}

async function cap(sender: RTCRtpSender, bitrate: number, fps?: number): Promise<void> {
  try {
    const params = sender.getParameters();
    if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
    params.encodings[0].maxBitrate = bitrate;
    if (fps) params.encodings[0].maxFramerate = fps;
    await sender.setParameters(params);
  } catch {
    return;
  }
}

class PeerLink {
  readonly pc: RTCPeerConnection;
  private mic: RTCRtpTransceiver | null = null;
  private cam: RTCRtpTransceiver | null = null;
  private screenV: RTCRtpTransceiver | null = null;
  private screenA: RTCRtpTransceiver | null = null;
  private makingOffer = false;
  private ignoreOffer = false;
  private settingRemoteAnswer = false;
  private tuned = false;
  private polite: boolean;
  private remoteReady = false;
  private pendingCandidates: RTCIceCandidateInit[] = [];
  private iceRestartCount = 0;
  private lastIceRestartAt = 0;
  private statPrev = new Map<string, StatCounters>();

  constructor(
    private manager: RtcManager,
    readonly id: string,
    private events: RtcEvents
  ) {
    this.polite = manager.selfId > id;
    this.pc = new RTCPeerConnection({ iceServers: getIceServers() });

    // Transceivers are created by one side only. If both peers add their own
    // transceivers and offer at the same time, the answerer cannot associate
    // them with the incoming m-lines: the browser creates a second set of
    // transceivers and ontrack fires on ones roleOf() does not know, so all
    // audio/video tracks are silently dropped. The impolite peer (smaller id)
    // makes the initial offer; the other peer adopts its transceivers.
    if (manager.selfId < id) {
      const init = { direction: 'sendrecv' as const };
      this.mic = this.pc.addTransceiver('audio', init);
      this.cam = this.pc.addTransceiver('video', init);
      this.screenV = this.pc.addTransceiver('video', init);
      this.screenA = this.pc.addTransceiver('audio', init);
      this.events.fileChannel(id, this.pc.createDataChannel('lv-files', { ordered: true }));
    }

    this.pc.ondatachannel = (e) => {
      if (e.channel.label === 'lv-files') this.events.fileChannel(id, e.channel);
    };

    this.pc.onnegotiationneeded = async () => {
      try {
        this.makingOffer = true;
        await this.pc.setLocalDescription();
        this.emitDescription();
      } catch (e) {
        console.error('negotiation failed', e);
      } finally {
        this.makingOffer = false;
      }
    };

    this.pc.onicecandidate = ({ candidate }) => {
      if (candidate) this.events.signal(this.id, { candidate: candidate.toJSON() });
    };

    this.pc.ontrack = (e) => {
      const role = this.roleOf(e.transceiver);
      if (role) this.events.track(this.id, role, e.track);
    };

    this.pc.onconnectionstatechange = () => {
      const state = this.pc.connectionState;
      this.events.state(this.id, state);
      if (state === 'connected') {
        this.iceRestartCount = 0;
        if (!this.tuned) {
          this.tuned = true;
          void this.tune();
        }
      }
      if (state === 'failed') this.restartIce();
    };

    this.applyAll();
  }

  private roleOf(t: RTCRtpTransceiver): Role | null {
    if (t === this.mic) return 'mic';
    if (t === this.cam) return 'cam';
    if (t === this.screenV || t === this.screenA) return 'screen';
    // The answering peer adopts the incoming transceivers only after
    // setRemoteDescription(). If ontrack fires first, use the fixed m-line
    // order established by the offerer: audio, video, video, audio.
    const index = this.pc.getTransceivers().indexOf(t);
    if (index === 0) return 'mic';
    if (index === 1) return 'cam';
    if (index === 2 || index === 3) return 'screen';
    return null;
  }

  // Take over the transceivers created by the remote offer. Their order is
  // fixed by PeerLink on the offering side.
  private adoptTransceivers(): void {
    if (this.mic || this.cam || this.screenV || this.screenA) return;
    const txs = this.pc.getTransceivers();
    if (txs[0]?.receiver.track.kind === 'audio') this.mic = txs[0];
    if (txs[1]?.receiver.track.kind === 'video') this.cam = txs[1];
    if (txs[2]?.receiver.track.kind === 'video') this.screenV = txs[2];
    if (txs[3]?.receiver.track.kind === 'audio') this.screenA = txs[3];
    for (const t of [this.mic, this.cam, this.screenV, this.screenA]) {
      if (t) t.direction = 'sendrecv';
    }
  }

  private emitDescription(): void {
    const description = this.pc.localDescription;
    if (description) this.events.signal(this.id, { description: description.toJSON() });
  }

  private async tune(): Promise<void> {
    if (this.mic) await cap(this.mic.sender, AUDIO_BITRATE);
    if (this.cam) await cap(this.cam.sender, this.manager.camBitrate);
    await this.retuneScreen();
  }

  async retuneCamera(): Promise<void> {
    if (this.cam && this.tuned) {
      await cap(this.cam.sender, this.manager.camBitrate);
    }
  }

  async retuneScreen(): Promise<void> {
    if (this.screenV && this.tuned) {
      await cap(this.screenV.sender, this.manager.screenBitrate, this.manager.screenFps);
    }
  }

  private replace(sender: RTCRtpSender, track: MediaStreamTrack | null, label: string): void {
    try {
      void sender.replaceTrack(track).catch((e) => {
        console.error(`replaceTrack ${label} failed`, e);
      });
    } catch (e) {
      console.error(`replaceTrack ${label} failed`, e);
    }
  }

  // Restart ICE at most a few times in a row; an unguarded restart on every
  // 'failed' event can loop forever when the peer is simply gone.
  private restartIce(): void {
    const now = Date.now();
    if (this.iceRestartCount >= 3 || now - this.lastIceRestartAt < 5000) {
      console.warn(`ICE restart limit reached for peer ${this.id}`);
      return;
    }
    this.iceRestartCount += 1;
    this.lastIceRestartAt = now;
    try {
      this.pc.restartIce();
    } catch (e) {
      console.error('ICE restart failed', e);
    }
  }

  applyAll(): void {
    if (this.mic) this.replace(this.mic.sender, this.manager.micTrack, 'mic');
    if (this.cam) this.replace(this.cam.sender, this.manager.camTrack, 'cam');
    this.applyScreen();
  }

  applyMic(): void {
    if (this.mic) this.replace(this.mic.sender, this.manager.micTrack, 'mic');
  }

  applyCam(): void {
    if (this.cam) {
      const watching = this.manager.isCamViewer(this.id);
      this.replace(this.cam.sender, watching ? this.manager.camTrack : null, 'cam');
    }
  }

  applyScreen(): void {
    const watching = this.manager.isViewer(this.id);
    if (this.screenV) {
      this.replace(this.screenV.sender, watching ? this.manager.screenVideo : null, 'screenV');
    }
    if (this.screenA) {
      const audible = watching && this.manager.screenAudioEnabled;
      this.replace(this.screenA.sender, audible ? this.manager.screenAudio : null, 'screenA');
    }
  }

  private async flushCandidates(): Promise<void> {
    const pending = this.pendingCandidates;
    this.pendingCandidates = [];
    for (const candidate of pending) {
      try {
        await this.pc.addIceCandidate(candidate);
      } catch {
        continue;
      }
    }
  }

  async handle(data: SignalData): Promise<void> {
    try {
      if (data.description) {
        const description = data.description;
        const ready =
          !this.makingOffer &&
          (this.pc.signalingState === 'stable' || this.settingRemoteAnswer);
        const collision = description.type === 'offer' && !ready;
        this.ignoreOffer = !this.polite && collision;
        if (this.ignoreOffer) return;
        // Be explicit on the polite side: not every browser performs an
        // implicit rollback when an offer arrives during have-local-offer.
        if (collision && this.polite && this.pc.signalingState === 'have-local-offer') {
          await this.pc.setLocalDescription({ type: 'rollback' });
        }
        this.settingRemoteAnswer = description.type === 'answer';
        try {
          await this.pc.setRemoteDescription(description);
        } finally {
          // Must reset even when setRemoteDescription rejects, otherwise
          // every later negotiation is treated as an in-flight answer.
          this.settingRemoteAnswer = false;
        }
        this.remoteReady = true;
        await this.flushCandidates();
        if (description.type === 'offer') {
          this.adoptTransceivers();
          this.applyAll();
          await this.pc.setLocalDescription();
          this.emitDescription();
        }
      } else if (data.candidate) {
        if (this.ignoreOffer) return;
        // Candidates may arrive before the offer/answer due to racing signal
        // messages; dropping them can leave the connection without a route.
        if (!this.remoteReady) {
          this.pendingCandidates.push(data.candidate);
          return;
        }
        try {
          await this.pc.addIceCandidate(data.candidate);
        } catch (e) {
          if (!this.ignoreOffer) throw e;
        }
      }
    } catch (e) {
      console.error('signal handling failed', e);
    }
  }

  /** One `getStats()` snapshot for this link, turned into displayable
   * numbers. Rate metrics are deltas against the previous poll kept per
   * mid/role, so they are null on the first poll after (re)connect. */
  async pollStats(): Promise<PeerStats | null> {
    let report: RTCStatsReport;
    try {
      report = await this.pc.getStats();
    } catch {
      return null;
    }
    const num = (v: unknown): number | null =>
      typeof v === 'number' && Number.isFinite(v) ? v : null;
    const roleByMid = new Map<string, Role>();
    const bind = (t: RTCRtpTransceiver | null, role: Role) => {
      if (t?.mid) roleByMid.set(t.mid, role);
    };
    bind(this.mic, 'mic');
    bind(this.cam, 'cam');
    bind(this.screenV, 'screen');
    bind(this.screenA, 'screen');

    const tracks: Record<Role, TrackStats> = {
      mic: emptyTrackStats(),
      cam: emptyTrackStats(),
      screen: emptyTrackStats()
    };
    let candidateRttMs: number | null = null;
    let remoteRttMs: number | null = null;
    let jitterMs: number | null = null;
    let inLost = 0;
    let inPackets = 0;
    let outLost = 0;
    let outPackets = 0;

    const delta = (key: string, cur: Omit<StatCounters, 'ts'>) => {
      const now = Date.now();
      const prev = this.statPrev.get(key);
      this.statPrev.set(key, { ts: now, ...cur });
      if (!prev || now <= prev.ts) return null;
      const dt = (now - prev.ts) / 1000;
      return {
        dt,
        bytes: Math.max(0, cur.bytes - prev.bytes),
        packets: Math.max(0, cur.packets - prev.packets),
        lost: Math.max(0, cur.lost - prev.lost),
        frames: Math.max(0, cur.frames - prev.frames)
      };
    };
    const bitrateKbps = (bytesDelta: number, dt: number) =>
      Math.round((bytesDelta * 8) / dt / 1000);
    const lossPct = (lost: number, packets: number) =>
      packets + lost > 0 ? (lost / (packets + lost)) * 100 : null;

    for (const raw of report.values()) {
      const s = raw as unknown as Record<string, unknown> & { type: string };
      const type = s.type;
      if (type === 'candidate-pair') {
        if ((s.nominated === true || s.selected === true) && s.state === 'succeeded') {
          const rtt = num(s.currentRoundTripTime);
          if (rtt !== null) candidateRttMs = rtt * 1000;
        }
        continue;
      }
      const mid = typeof s.mid === 'string' ? s.mid : null;
      const role = mid ? roleByMid.get(mid) : undefined;
      if (!role) continue;
      const track = tracks[role];

      if (type === 'inbound-rtp') {
        const d = delta(`in:${mid}`, {
          bytes: num(s.bytesReceived) ?? 0,
          packets: num(s.packetsReceived) ?? 0,
          lost: num(s.packetsLost) ?? 0,
          frames: num(s.framesReceived) ?? 0
        });
        if (d) {
          // screenA (audio) and screenV share the role: keep the larger
          // (video) bitrate rather than whichever stat came first.
          const kbps = bitrateKbps(d.bytes, d.dt);
          if (track.bitrateKbps === null || kbps > track.bitrateKbps) track.bitrateKbps = kbps;
          if (s.kind === 'video' || track.lossPct === null) {
            track.lossPct = lossPct(d.lost, d.packets);
          }
          inLost += d.lost;
          inPackets += d.packets;
        }
        const fps = num(s.framesPerSecond);
        if (fps !== null) track.fps = Math.round(fps);
        else if (d && d.frames > 0) track.fps = Math.round(d.frames / d.dt);
        track.width = num(s.frameWidth) ?? track.width;
        track.height = num(s.frameHeight) ?? track.height;
        const jitter = num(s.jitter);
        if (jitter !== null && s.kind === 'audio') jitterMs = jitter * 1000;
      } else if (type === 'outbound-rtp') {
        const d = delta(`out:${mid}`, {
          bytes: num(s.bytesSent) ?? 0,
          packets: num(s.packetsSent) ?? 0,
          lost: 0,
          frames: num(s.frameCount) ?? 0
        });
        if (d) {
          const kbps = bitrateKbps(d.bytes, d.dt);
          if (track.sentBitrateKbps === null || kbps > track.sentBitrateKbps) {
            track.sentBitrateKbps = kbps;
          }
          if (track.sentFps === null && d.frames > 0) {
            track.sentFps = Math.round(d.frames / d.dt);
          }
        }
        const fps = num(s.framesPerSecond);
        if (fps !== null) track.sentFps = Math.round(fps);
        track.width = num(s.frameWidth) ?? track.width;
        track.height = num(s.frameHeight) ?? track.height;
      } else if (type === 'remote-inbound-rtp') {
        // The receiver's view of *our* sending: RTT + loss on our streams.
        const rtt = num(s.roundTripTime);
        if (rtt !== null) remoteRttMs = Math.max(remoteRttMs ?? 0, rtt * 1000);
        const d = delta(`remote:${mid}`, {
          bytes: 0,
          packets: num(s.packetsReceived) ?? 0,
          lost: num(s.packetsLost) ?? 0,
          frames: 0
        });
        if (d) {
          outLost += d.lost;
          outPackets += d.packets;
        }
      }
    }

    return {
      rttMs: candidateRttMs ?? remoteRttMs,
      jitterMs,
      lossPct: lossPct(inLost, inPackets),
      outboundLossPct: lossPct(outLost, outPackets),
      mic: tracks.mic,
      cam: tracks.cam,
      screen: tracks.screen
    };
  }

  close(): void {
    this.pc.onnegotiationneeded = null;
    this.pc.onicecandidate = null;
    this.pc.ontrack = null;
    this.pc.onconnectionstatechange = null;
    this.pc.close();
  }
}

export class RtcManager {
  micTrack: MediaStreamTrack | null = null;
  camTrack: MediaStreamTrack | null = null;
  screenVideo: MediaStreamTrack | null = null;
  screenAudio: MediaStreamTrack | null = null;
  screenBitrate = 6_000_000;
  screenFps = 30;
  camBitrate = CAMERA_BITRATE;
  screenAudioEnabled = true;
  private links = new Map<string, PeerLink>();
  private viewers = new Set<string>();
  private camViewers = new Set<string>();

  constructor(
    readonly selfId: string,
    private events: RtcEvents
  ) {}

  isViewer(id: string): boolean {
    return this.viewers.has(id);
  }

  isCamViewer(id: string): boolean {
    return this.camViewers.has(id);
  }

  ids(): string[] {
    return [...this.links.keys()];
  }

  ensure(id: string): void {
    if (this.links.has(id)) return;
    this.links.set(id, new PeerLink(this, id, this.events));
  }

  close(id: string): void {
    this.links.get(id)?.close();
    this.links.delete(id);
    this.viewers.delete(id);
    this.camViewers.delete(id);
  }

  closeAll(): void {
    for (const id of this.ids()) this.close(id);
  }

  async signal(from: string, data: SignalData): Promise<void> {
    await this.links.get(from)?.handle(data);
  }

  setMic(track: MediaStreamTrack | null): void {
    this.micTrack = track;
    this.links.forEach((l) => l.applyMic());
  }

  setCamera(track: MediaStreamTrack | null): void {
    this.camTrack = track;
    if (!track) this.camViewers.clear();
    this.links.forEach((l) => l.applyCam());
  }

  setScreen(video: MediaStreamTrack | null, audio: MediaStreamTrack | null): void {
    this.screenVideo = video;
    this.screenAudio = audio;
    if (!video) this.viewers.clear();
    this.links.forEach((l) => l.applyScreen());
  }

  setScreenQuality(bitrate: number, fps: number): void {
    this.screenBitrate = bitrate;
    this.screenFps = fps;
    this.links.forEach((l) => void l.retuneScreen());
  }

  setCameraBitrate(bitrate: number): void {
    this.camBitrate = bitrate;
    this.links.forEach((l) => void l.retuneCamera());
  }

  /** Gate the screen-share audio sender without involving the picker:
   * the captured track stays alive, viewers just stop receiving it. */
  setScreenAudioEnabled(on: boolean): void {
    this.screenAudioEnabled = on;
    this.links.forEach((l) => l.applyScreen());
  }

  async pollStats(): Promise<Record<string, PeerStats>> {
    const entries = await Promise.all(
      [...this.links.entries()].map(async ([id, link]): Promise<[string, PeerStats | null]> => {
        try {
          return [id, await link.pollStats()];
        } catch {
          return [id, null];
        }
      })
    );
    const out: Record<string, PeerStats> = {};
    for (const [id, stats] of entries) {
      if (stats) out[id] = stats;
    }
    return out;
  }

  setViewer(id: string, watch: boolean): void {
    if (watch) this.viewers.add(id);
    else this.viewers.delete(id);
    this.links.get(id)?.applyScreen();
  }

  setCamViewer(id: string, watch: boolean): void {
    if (watch) this.camViewers.add(id);
    else this.camViewers.delete(id);
    this.links.get(id)?.applyCam();
  }
}
