export type Role = 'mic' | 'cam' | 'screen';

export type SignalData = {
  description?: RTCSessionDescriptionInit;
  candidate?: RTCIceCandidateInit;
};

export interface RtcEvents {
  signal(to: string, data: SignalData): void;
  track(peerId: string, role: Role, track: MediaStreamTrack): void;
  state(peerId: string, state: RTCPeerConnectionState): void;
}

const CAM_BITRATE = 2_500_000;
const SCREEN_BITRATE = 6_000_000;
const AUDIO_BITRATE = 64_000;

async function cap(sender: RTCRtpSender, bitrate: number): Promise<void> {
  try {
    const params = sender.getParameters();
    if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
    params.encodings[0].maxBitrate = bitrate;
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

  constructor(
    private manager: RtcManager,
    readonly id: string,
    private events: RtcEvents
  ) {
    this.polite = manager.selfId > id;
    this.pc = new RTCPeerConnection({ iceServers: [] });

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
    }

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
      if (state === 'connected' && !this.tuned) {
        this.tuned = true;
        void this.tune();
      }
      if (state === 'failed') this.pc.restartIce();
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
    if (this.cam) await cap(this.cam.sender, CAM_BITRATE);
    if (this.screenV) await cap(this.screenV.sender, SCREEN_BITRATE);
  }

  applyAll(): void {
    if (this.mic) void this.mic.sender.replaceTrack(this.manager.micTrack);
    if (this.cam) void this.cam.sender.replaceTrack(this.manager.camTrack);
    this.applyScreen();
  }

  applyMic(): void {
    if (this.mic) void this.mic.sender.replaceTrack(this.manager.micTrack);
  }

  applyCam(): void {
    if (this.cam) void this.cam.sender.replaceTrack(this.manager.camTrack);
  }

  applyScreen(): void {
    const watching = this.manager.isViewer(this.id);
    if (this.screenV) {
      void this.screenV.sender.replaceTrack(watching ? this.manager.screenVideo : null);
    }
    if (this.screenA) {
      void this.screenA.sender.replaceTrack(watching ? this.manager.screenAudio : null);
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
        await this.pc.setRemoteDescription(description);
        this.settingRemoteAnswer = false;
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
  private links = new Map<string, PeerLink>();
  private viewers = new Set<string>();

  constructor(
    readonly selfId: string,
    private events: RtcEvents
  ) {}

  isViewer(id: string): boolean {
    return this.viewers.has(id);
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
    this.links.forEach((l) => l.applyCam());
  }

  setScreen(video: MediaStreamTrack | null, audio: MediaStreamTrack | null): void {
    this.screenVideo = video;
    this.screenAudio = audio;
    if (!video) this.viewers.clear();
    this.links.forEach((l) => l.applyScreen());
  }

  setViewer(id: string, watch: boolean): void {
    if (watch) this.viewers.add(id);
    else this.viewers.delete(id);
    this.links.get(id)?.applyScreen();
  }
}
