interface Playback {
  src: MediaStreamAudioSourceNode;
  gain: GainNode;
  analyser: AnalyserNode;
  el: HTMLAudioElement;
  buf: Uint8Array<ArrayBuffer>;
}

interface LocalTap {
  src: MediaStreamAudioSourceNode;
  analyser: AnalyserNode;
  buf: Uint8Array<ArrayBuffer>;
}

type SinkContext = AudioContext & { setSinkId?: (id: string) => Promise<void> };

function rms(analyser: AnalyserNode, buf: Uint8Array<ArrayBuffer>): number {
  analyser.getByteTimeDomainData(buf);
  let sum = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = (buf[i] - 128) / 128;
    sum += v * v;
  }
  return Math.sqrt(sum / buf.length);
}

function owner(key: string): string {
  return key.split(':')[0];
}

export class AudioEngine {
  private ctx = new AudioContext({ latencyHint: 'interactive' });
  private master = this.ctx.createGain();
  private playbacks = new Map<string, Playback>();
  private volumes = new Map<string, number>();
  private localTap: LocalTap | null = null;

  constructor() {
    this.master.connect(this.ctx.destination);
  }

  async resume(): Promise<void> {
    if (this.ctx.state !== 'running') await this.ctx.resume();
  }

  async setSink(deviceId: string): Promise<void> {
    const ctx = this.ctx as SinkContext;
    if (!ctx.setSinkId) return;
    try {
      await ctx.setSinkId(deviceId);
    } catch {
      return;
    }
  }

  setDeafened(on: boolean): void {
    this.master.gain.value = on ? 0 : 1;
  }

  attach(key: string, track: MediaStreamTrack): void {
    this.detach(key);
    const stream = new MediaStream([track]);
    const el = new Audio();
    el.muted = true;
    el.srcObject = stream;
    void el.play().catch(() => undefined);
    const src = this.ctx.createMediaStreamSource(stream);
    const gain = this.ctx.createGain();
    gain.gain.value = this.volumes.get(owner(key)) ?? 1;
    const analyser = this.ctx.createAnalyser();
    analyser.fftSize = 512;
    src.connect(gain);
    src.connect(analyser);
    gain.connect(this.master);
    this.playbacks.set(key, {
      src,
      gain,
      analyser,
      el,
      buf: new Uint8Array(new ArrayBuffer(analyser.fftSize))
    });
  }

  detach(key: string): void {
    const p = this.playbacks.get(key);
    if (!p) return;
    p.src.disconnect();
    p.gain.disconnect();
    p.el.srcObject = null;
    this.playbacks.delete(key);
  }

  setVolume(peerId: string, value: number): void {
    this.volumes.set(peerId, value);
    for (const [key, p] of this.playbacks) {
      if (owner(key) === peerId) p.gain.gain.value = value;
    }
  }

  getVolume(peerId: string): number {
    return this.volumes.get(peerId) ?? 1;
  }

  level(key: string): number {
    const p = this.playbacks.get(key);
    return p ? rms(p.analyser, p.buf) : 0;
  }

  setLocal(stream: MediaStream | null): void {
    if (this.localTap) {
      this.localTap.src.disconnect();
      this.localTap = null;
    }
    if (!stream || stream.getAudioTracks().length === 0) return;
    const src = this.ctx.createMediaStreamSource(stream);
    const analyser = this.ctx.createAnalyser();
    analyser.fftSize = 512;
    src.connect(analyser);
    this.localTap = { src, analyser, buf: new Uint8Array(new ArrayBuffer(analyser.fftSize)) };
  }

  localLevel(): number {
    return this.localTap ? rms(this.localTap.analyser, this.localTap.buf) : 0;
  }

  reset(): void {
    for (const key of [...this.playbacks.keys()]) this.detach(key);
    this.volumes.clear();
    this.setLocal(null);
    this.setDeafened(false);
  }
}
