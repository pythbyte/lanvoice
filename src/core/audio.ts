interface Playback {
  src: MediaStreamAudioSourceNode;
  gain: GainNode;
  analyser: AnalyserNode;
  el: HTMLAudioElement;
  buf: Uint8Array<ArrayBuffer>;
  /** Decaying peak level for speaking detection (see level()). */
  level: number;
}

export interface GateConfig {
  allowed: boolean;
  voice: boolean;
  threshold: number;
  hold: number;
  gain: number;
}

export interface Meter {
  db: number;
  open: boolean;
}

type SinkContext = AudioContext & { setSinkId?: (id: string) => Promise<void> };

const GATE_SOURCE = `
class LvGate extends AudioWorkletProcessor {
  constructor() {
    super();
    this.cfg = { allowed: true, voice: false, threshold: -45, hold: 0.4, gain: 1 };
    this.lookahead = Math.max(1, Math.round(0.01 * sampleRate));
    this.ring = new Float32Array(this.lookahead);
    this.pos = 0;
    this.ms = 0;
    this.voiceOpen = false;
    this.holdLeft = 0;
    this.real = 0;
    this.mon = 0;
    this.blocks = 0;
    this.lastSpeaking = false;
    this.attack = 1 - Math.exp(-1 / (0.002 * sampleRate));
    this.release = 1 - Math.exp(-1 / (0.015 * sampleRate));
    this.port.onmessage = (e) => {
      this.cfg = e.data;
    };
  }

  process(inputs, outputs) {
    const input = inputs[0] && inputs[0][0];
    const out = outputs[0][0];
    const mon = outputs[1] && outputs[1][0];
    if (!out) return true;
    const n = out.length;
    const cfg = this.cfg;

    let sum = 0;
    if (input) {
      for (let i = 0; i < n; i++) {
        const v = input[i] * cfg.gain;
        sum += v * v;
      }
    }
    this.ms += (sum / n - this.ms) * 0.25;
    const db = this.ms > 1e-10 ? 10 * Math.log10(this.ms) : -100;

    if (cfg.voice) {
      const level = this.voiceOpen ? cfg.threshold - 3 : cfg.threshold;
      if (db >= level) {
        this.holdLeft = Math.ceil((cfg.hold * sampleRate) / n);
        this.voiceOpen = true;
      } else if (this.holdLeft > 0) {
        this.holdLeft -= 1;
      } else {
        this.voiceOpen = false;
      }
    } else {
      this.voiceOpen = false;
      this.holdLeft = 0;
    }

    const realTarget = cfg.allowed && (!cfg.voice || this.voiceOpen) ? 1 : 0;
    const monTarget = !cfg.voice || this.voiceOpen ? 1 : 0;

    for (let i = 0; i < n; i++) {
      const x = input ? input[i] * cfg.gain : 0;
      const y = this.ring[this.pos];
      this.ring[this.pos] = x;
      this.pos = (this.pos + 1) % this.lookahead;
      this.real += (realTarget - this.real) * (realTarget > this.real ? this.attack : this.release);
      this.mon += (monTarget - this.mon) * (monTarget > this.mon ? this.attack : this.release);
      out[i] = y * this.real;
      if (mon) mon[i] = y * this.mon;
    }

    const speaking = cfg.allowed && (cfg.voice ? this.voiceOpen : db > -40);
    this.blocks += 1;
    if (this.blocks >= 12 || speaking !== this.lastSpeaking) {
      this.blocks = 0;
      this.lastSpeaking = speaking;
      this.port.postMessage({ db, open: speaking });
    }
    return true;
  }
}
registerProcessor('lv-gate', LvGate);
`;

const defaultGate: GateConfig = { allowed: true, voice: false, threshold: -45, hold: 0.4, gain: 1 };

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
  private dest = this.ctx.createMediaStreamDestination();
  private monitorGain = this.ctx.createGain();
  private playbacks = new Map<string, Playback>();
  private volumes = new Map<string, number>();
  private localMuted = new Set<string>();
  private forcedMuted = new Set<string>();
  private gateNode: AudioWorkletNode | null = null;
  private gateReady: Promise<void> | null = null;
  private gateConfig: GateConfig = { ...defaultGate };
  private micSource: MediaStreamAudioSourceNode | null = null;
  private micStream: MediaStream | null = null;
  private meterCb: ((m: Meter) => void) | null = null;

  readonly micTrack: MediaStreamTrack = this.dest.stream.getAudioTracks()[0];

  constructor() {
    this.master.connect(this.ctx.destination);
    this.monitorGain.gain.value = 0;
    this.monitorGain.connect(this.ctx.destination);
  }

  async resume(): Promise<void> {
    if (this.ctx.state !== 'running') await this.ctx.resume();
  }

  initMic(): Promise<void> {
    if (this.gateReady) return this.gateReady;
    this.gateReady = (async () => {
      const url = URL.createObjectURL(new Blob([GATE_SOURCE], { type: 'application/javascript' }));
      try {
        await this.ctx.audioWorklet.addModule(url);
      } finally {
        URL.revokeObjectURL(url);
      }
      const node = new AudioWorkletNode(this.ctx, 'lv-gate', {
        numberOfInputs: 1,
        numberOfOutputs: 2,
        outputChannelCount: [1, 1],
        channelCount: 1,
        channelCountMode: 'explicit'
      });
      node.port.onmessage = (e) => this.meterCb?.(e.data as Meter);
      node.connect(this.dest, 0);
      node.connect(this.monitorGain, 1);
      node.port.postMessage(this.gateConfig);
      this.gateNode = node;
    })().catch((e) => {
      this.gateReady = null;
      throw e;
    });
    return this.gateReady;
  }

  onMeter(cb: ((m: Meter) => void) | null): void {
    this.meterCb = cb;
  }

  setMic(stream: MediaStream | null): void {
    if (this.micSource) {
      this.micSource.disconnect();
      this.micSource = null;
    }
    this.micStream = stream;
    if (!stream || stream.getAudioTracks().length === 0) return;
    const src = this.ctx.createMediaStreamSource(stream);
    src.connect(this.gateNode ?? this.dest);
    this.micSource = src;
    this.configureGate(this.gateConfig);
  }

  configureGate(cfg: GateConfig): void {
    this.gateConfig = cfg;
    if (this.gateNode) {
      this.gateNode.port.postMessage(cfg);
      return;
    }
    const track = this.micStream?.getAudioTracks()[0];
    if (track) track.enabled = cfg.allowed;
  }

  setMonitor(on: boolean): void {
    this.monitorGain.gain.value = on ? 1 : 0;
  }

  async setSink(deviceId: string): Promise<boolean> {
    const ctx = this.ctx as SinkContext;
    if (!ctx.setSinkId) return false;
    try {
      await ctx.setSinkId(deviceId);
      return true;
    } catch {
      return false;
    }
  }

  setDeafened(on: boolean): void {
    this.master.gain.value = on ? 0 : 1;
  }

  private effective(peerId: string): number {
    if (this.localMuted.has(peerId) || this.forcedMuted.has(peerId)) return 0;
    return this.volumes.get(peerId) ?? 1;
  }

  private applyPeer(peerId: string): void {
    const value = this.effective(peerId);
    for (const [key, p] of this.playbacks) {
      if (owner(key) === peerId) p.gain.gain.value = value;
    }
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
    gain.gain.value = this.effective(owner(key));
    const analyser = this.ctx.createAnalyser();
    analyser.fftSize = 512;
    // Analyser must sit IN the rendered path (src -> analyser -> gain ->
    // master): as a dead-end branch off the source it is not rendered by
    // the graph at all, and level() would only ever see silence while the
    // peer is perfectly audible through the gain. Measuring before the
    // gain also keeps detection independent of the listener's volume /
    // local-mute settings for that peer.
    src.connect(analyser);
    analyser.connect(gain);
    gain.connect(this.master);
    this.playbacks.set(key, {
      src,
      gain,
      analyser,
      el,
      buf: new Uint8Array(new ArrayBuffer(analyser.fftSize)),
      level: 0
    });
  }

  detach(key: string): void {
    const p = this.playbacks.get(key);
    if (!p) return;
    p.src.disconnect();
    p.analyser.disconnect();
    p.gain.disconnect();
    p.el.srcObject = null;
    this.playbacks.delete(key);
  }

  setVolume(peerId: string, value: number): void {
    this.volumes.set(peerId, value);
    this.applyPeer(peerId);
  }

  getVolume(peerId: string): number {
    return this.volumes.get(peerId) ?? 1;
  }

  setLocalMuted(peerId: string, on: boolean): void {
    if (on) this.localMuted.add(peerId);
    else this.localMuted.delete(peerId);
    this.applyPeer(peerId);
  }

  isLocalMuted(peerId: string): boolean {
    return this.localMuted.has(peerId);
  }

  setForcedMuted(peerId: string, on: boolean): void {
    if (on) this.forcedMuted.add(peerId);
    else this.forcedMuted.delete(peerId);
    this.applyPeer(peerId);
  }

  level(key: string): number {
    const p = this.playbacks.get(key);
    if (!p) return 0;
    // Instantaneous RMS sampled at 10 Hz flickers with syllable gaps;
    // decay the peak between polls so brief speech holds the indicator.
    p.level = Math.max(rms(p.analyser, p.buf), p.level * 0.72);
    return p.level;
  }

  reset(): void {
    for (const key of [...this.playbacks.keys()]) this.detach(key);
    this.volumes.clear();
    this.localMuted.clear();
    this.forcedMuted.clear();
    this.setMic(null);
    this.setMonitor(false);
    this.setDeafened(false);
  }
}
