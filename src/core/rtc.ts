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
  private mic: RTCRtpTransceiver;
  private cam: RTCRtpTransceiver;
  private screenV: RTCRtpTransceiver;
  private screenA: RTCRtpTransceiver;
  private makingOffer = false;
  private ignoreOffer = false;
  private settingRemoteAnswer = false;
  private tuned = false;
  private polite: boolean;

  constructor(
    private manager: RtcManager,
    readonly id: string,
    private events: RtcEvents
  ) {
    this.polite = manager.selfId > id;
    this.pc = new RTCPeerConnection({ iceServers: [] });
    const init = { direction: 'sendrecv' as const };
    this.mic = this.pc.addTransceiver('audio', init);
    this.cam = this.pc.addTransceiver('video', init);
    this.screenV = this.pc.addTransceiver('video', init);
    this.screenA = this.pc.addTransceiver('audio', init);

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
    return null;
  }

  private emitDescription(): void {
    const description = this.pc.localDescription;
    if (description) this.events.signal(this.id, { description: description.toJSON() });
  }

  private async tune(): Promise<void> {
    await cap(this.mic.sender, AUDIO_BITRATE);
    await cap(this.cam.sender, CAM_BITRATE);
    await cap(this.screenV.sender, SCREEN_BITRATE);
  }

  applyAll(): void {
    void this.mic.sender.replaceTrack(this.manager.micTrack);
    void this.cam.sender.replaceTrack(this.manager.camTrack);
    this.applyScreen();
  }

  applyMic(): void {
    void this.mic.sender.replaceTrack(this.manager.micTrack);
  }

  applyCam(): void {
    void this.cam.sender.replaceTrack(this.manager.camTrack);
  }

  applyScreen(): void {
    const watching = this.manager.isViewer(this.id);
    void this.screenV.sender.replaceTrack(watching ? this.manager.screenVideo : null);
    void this.screenA.sender.replaceTrack(watching ? this.manager.screenAudio : null);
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
        this.settingRemoteAnswer = description.type === 'answer';
        await this.pc.setRemoteDescription(description);
        this.settingRemoteAnswer = false;
        if (description.type === 'offer') {
          await this.pc.setLocalDescription();
          this.emitDescription();
        }
      } else if (data.candidate) {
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
