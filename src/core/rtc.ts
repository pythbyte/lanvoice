import {
  ADAPT_MAX_LEVEL,
  adaptCameraBitrate,
  adaptScreenQuality,
  settings,
  type ScreenQuality
} from './settings';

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
  if (s.localNetworkOnly) return [];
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
  sentFpsMax: number | null;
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
    sentFpsMax: null,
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

async function cap(
  sender: RTCRtpSender,
  bitrate: number,
  fps?: number,
  scale?: number
): Promise<void> {
  try {
    const params = sender.getParameters();
    if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
    params.encodings[0].maxBitrate = bitrate;
    if (fps) params.encodings[0].maxFramerate = fps;
    // Per-sender downscale: the captured source stays untouched while this
    // viewer's encoding drops to fewer pixels (see scaleForScreenBitrate).
    // Always written (1 = native) so stepping back up un-scales again.
    if (scale !== undefined) params.encodings[0].scaleResolutionDownBy = Math.max(1, scale);
    await sender.setParameters(params);
  } catch {
    return;
  }
}

/** Resolution tier for a per-viewer bitrate budget: cramming a 1080p source
 * into a small share looks worse than sending fewer pixels, so low shares
 * are taken at a reduced height. Assumes a 1080p source when the capture
 * height is "native" (0). */
function scaleForScreenBitrate(bitrate: number, sourceHeight: number): number {
  const src = sourceHeight > 0 ? sourceHeight : 1080;
  const target =
    bitrate >= 2_500_000
      ? src
      : bitrate >= 1_200_000
        ? Math.min(src, 720)
        : bitrate >= 600_000
          ? Math.min(src, 480)
          : Math.min(src, 360);
  return Math.max(1, src / target);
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
    await this.retuneCamera();
    await this.retuneScreen();
  }

  async retuneCamera(): Promise<void> {
    if (this.cam && this.tuned) {
      const q = this.manager.camQualityFor(this.id);
      await cap(this.cam.sender, q.bitrate, undefined, q.scale);
    }
  }

  async retuneScreen(): Promise<void> {
    if (this.screenV && this.tuned) {
      const q = this.manager.screenQualityFor(this.id);
      await cap(this.screenV.sender, q.bitrate, q.fps, q.scale);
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
    // Any succeeded pair's RTT, kept as a fallback below: individual polls
    // (notably on relay routes / around renegotiation) can report the live
    // pair without nominated/selected flags, and dropping to null there made
    // the channel ping badge blink out on an otherwise stable link.
    let succeededRttMs: number | null = null;
    let remoteRttMs: number | null = null;
    let jitterMs: number | null = null;
    let inLost = 0;
    let inPackets = 0;
    let outLost = 0;
    let outPackets = 0;

    const delta = (key: string, ts: number, cur: Omit<StatCounters, 'ts'>) => {
      const prev = this.statPrev.get(key);
      this.statPrev.set(key, { ts, ...cur });
      if (!prev || ts <= prev.ts) return null;
      return {
        dt: (ts - prev.ts) / 1000,
        bytes: Math.max(0, cur.bytes - prev.bytes),
        packets: Math.max(0, cur.packets - prev.packets),
        lost: Math.max(0, cur.lost - prev.lost),
        frames: cur.frames >= prev.frames ? cur.frames - prev.frames : null
      };
    };
    const debugStats = settings.get().developerMode;
    const bitrateKbps = (bytesDelta: number, dt: number) =>
      Math.round((bytesDelta * 8) / dt / 1000);
    const lossPct = (lost: number, packets: number) =>
      packets + lost > 0 ? (lost / (packets + lost)) * 100 : null;

    for (const raw of report.values()) {
      const s = raw as unknown as Record<string, unknown> & { type: string };
      const type = s.type;
      if (type === 'candidate-pair') {
        if (s.state === 'succeeded') {
          const rtt = num(s.currentRoundTripTime);
          if (rtt !== null) {
            if (s.nominated === true || s.selected === true) candidateRttMs = rtt * 1000;
            else if (succeededRttMs === null) succeededRttMs = rtt * 1000;
          }
        }
        continue;
      }
      const mid = typeof s.mid === 'string' ? s.mid : null;
      const role = mid ? roleByMid.get(mid) : undefined;
      if (!role) continue;
      const track = tracks[role];

      const at = num(s.timestamp) ?? Date.now();
      if (debugStats) {
        console.debug('[rtc-stats]', this.id, type, s.kind, mid, {
          fps: s.framesPerSecond,
          received: s.framesReceived,
          decoded: s.framesDecoded,
          sent: s.framesSent,
          encoded: s.framesEncoded
        });
      }

      if (type === 'inbound-rtp') {
        const frames = num(s.framesDecoded) ?? num(s.framesReceived);
        const d = delta(`in:${String(s.id)}`, at, {
          bytes: num(s.bytesReceived) ?? 0,
          packets: num(s.packetsReceived) ?? 0,
          lost: num(s.packetsLost) ?? 0,
          frames: frames ?? 0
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
        if (s.kind === 'video') {
          const fps =
            d && frames !== null && d.frames !== null ? d.frames / d.dt : num(s.framesPerSecond);
          if (fps !== null) track.fps = Math.round(fps);
          track.width = num(s.frameWidth) ?? track.width;
          track.height = num(s.frameHeight) ?? track.height;
        }
        const jitter = num(s.jitter);
        if (jitter !== null && s.kind === 'audio') jitterMs = jitter * 1000;
      } else if (type === 'outbound-rtp') {
        const frames = num(s.framesSent) ?? num(s.framesEncoded);
        const d = delta(`out:${String(s.id)}`, at, {
          bytes: num(s.bytesSent) ?? 0,
          packets: num(s.packetsSent) ?? 0,
          lost: 0,
          frames: frames ?? 0
        });
        if (d) {
          const kbps = bitrateKbps(d.bytes, d.dt);
          if (track.sentBitrateKbps === null || kbps > track.sentBitrateKbps) {
            track.sentBitrateKbps = kbps;
          }
        }
        if (s.kind === 'video') {
          const fps =
            d && frames !== null && d.frames !== null ? d.frames / d.dt : num(s.framesPerSecond);
          if (fps !== null) track.sentFps = Math.round(fps);
          track.width = num(s.frameWidth) ?? track.width;
          track.height = num(s.frameHeight) ?? track.height;
        }
      } else if (type === 'remote-inbound-rtp') {
        // The receiver's view of *our* sending: RTT + loss on our streams.
        const rtt = num(s.roundTripTime);
        if (rtt !== null) remoteRttMs = Math.max(remoteRttMs ?? 0, rtt * 1000);
        const d = delta(`remote:${String(s.id)}`, at, {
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
      rttMs: candidateRttMs ?? succeededRttMs ?? remoteRttMs,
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
  /** Total upload budgets shared by all viewers of the respective track
   * (not per viewer): the per-viewer share is computed in
   * screenQualityFor/camQualityFor, so joining viewers split the same
   * total instead of multiplying it. */
  screenBitrate = 6_000_000;
  screenFps = 30;
  screenHeight = 0;
  camBitrate = CAMERA_BITRATE;
  screenAudioEnabled = true;
  private links = new Map<string, PeerLink>();
  private viewers = new Set<string>();
  private camViewers = new Set<string>();
  /** Per-peer adaptive-quality level (0..ADAPT_MAX_LEVEL), driven by the
   * controller from that peer's own stats; applies to whichever of our
   * tracks they watch. */
  private peerAdaptLevels = new Map<string, number>();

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
    this.peerAdaptLevels.delete(id);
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
    if (!track) {
      this.camViewers.clear();
      for (const id of this.peerAdaptLevels.keys()) {
        if (!this.viewers.has(id)) this.peerAdaptLevels.delete(id);
      }
    }
    this.links.forEach((l) => l.applyCam());
  }

  setScreen(video: MediaStreamTrack | null, audio: MediaStreamTrack | null): void {
    this.screenVideo = video;
    this.screenAudio = audio;
    if (!video) {
      this.viewers.clear();
      for (const id of this.peerAdaptLevels.keys()) {
        if (!this.camViewers.has(id)) this.peerAdaptLevels.delete(id);
      }
    }
    this.links.forEach((l) => l.applyScreen());
  }

  /** Total screen upload budget + capture shape (height 0 = native). The
   * budget is split between current viewers in screenQualityFor. */
  setScreenQuality(bitrate: number, fps: number, height?: number): void {
    this.screenBitrate = bitrate;
    this.screenFps = fps;
    if (height !== undefined) this.screenHeight = height;
    this.links.forEach((l) => void l.retuneScreen());
  }

  /** Total camera upload budget, split between camera viewers. */
  setCameraBitrate(bitrate: number): void {
    this.camBitrate = bitrate;
    this.links.forEach((l) => void l.retuneCamera());
  }

  peerAdaptLevel(id: string): number {
    return Math.min(ADAPT_MAX_LEVEL, Math.max(0, this.peerAdaptLevels.get(id) ?? 0));
  }

  setPeerAdaptLevel(id: string, level: number): void {
    const clamped = Math.min(ADAPT_MAX_LEVEL, Math.max(0, Math.round(level)));
    this.peerAdaptLevels.set(id, clamped);
    const link = this.links.get(id);
    if (link) {
      void link.retuneScreen();
      void link.retuneCamera();
    }
  }

  /** The screen sending parameters for one viewer: their equal share of
   * the total budget, stepped down by their own adaptation level, with a
   * per-sender resolution scale for low shares/levels. */
  screenQualityFor(id: string): { bitrate: number; fps: number; scale: number } {
    const share = Math.round(this.screenBitrate / Math.max(1, this.viewers.size));
    const level = this.peerAdaptLevel(id);
    const base: ScreenQuality = {
      height: this.screenHeight,
      fps: this.screenFps,
      bitrate: share,
      hint: 'motion'
    };
    const adapted = adaptScreenQuality(base, level);
    const levelScales = [1, 1, 1.5, 2.25];
    const adaptScale =
      this.screenHeight > 0 && adapted.height > 0
        ? this.screenHeight / adapted.height
        : levelScales[level];
    const scale = Math.max(adaptScale, scaleForScreenBitrate(adapted.bitrate, this.screenHeight));
    return { bitrate: adapted.bitrate, fps: adapted.fps, scale };
  }

  /** The camera sending parameters for one viewer: equal share of the
   * total camera budget, stepped down by their adaptation level. */
  camQualityFor(id: string): { bitrate: number; scale: number } {
    const share = Math.round(this.camBitrate / Math.max(1, this.camViewers.size));
    const bitrate = adaptCameraBitrate(share, this.peerAdaptLevel(id));
    const scale = bitrate >= 1_000_000 ? 1 : bitrate >= 500_000 ? 1.5 : 2;
    return { bitrate, scale };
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
    const had = this.viewers.has(id);
    if (watch) this.viewers.add(id);
    else this.viewers.delete(id);
    this.links.get(id)?.applyScreen();
    if (had === watch) return;
    // The viewer count changed everyone's share of the total budget, so
    // retune every screen sender — not just the joiner's/leaver's.
    if (!watch && !this.camViewers.has(id)) this.peerAdaptLevels.delete(id);
    this.links.forEach((l) => void l.retuneScreen());
  }

  setCamViewer(id: string, watch: boolean): void {
    const had = this.camViewers.has(id);
    if (watch) this.camViewers.add(id);
    else this.camViewers.delete(id);
    this.links.get(id)?.applyCam();
    if (had === watch) return;
    if (!watch && !this.viewers.has(id)) this.peerAdaptLevels.delete(id);
    this.links.forEach((l) => void l.retuneCamera());
  }
}
