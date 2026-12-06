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

// Screen-share loopback cleanup: the captured system-audio track contains
// everything this app plays through the speakers — remote voices via the
// master bus and the mic monitor — echoed back to the viewers. The path
// from our mix to the WASAPI loopback capture is purely digital (no
// acoustics), so the contamination is our own reference signal delayed by
// pipeline buffering: estimate that delay by correlation, fit a per
// channel gain, and subtract. Falls back to passthrough until the first
// confident estimate lands.
const CLEAN_SOURCE = `
class LvLoopbackClean extends AudioWorkletProcessor {
  constructor() {
    super();
    this.histLen = sampleRate; // 1s of mono/stereo history
    this.refHist = new Float32Array(this.histLen);
    this.sigHistL = new Float32Array(this.histLen);
    this.sigHistR = new Float32Array(this.histLen);
    this.writePos = 0;
    this.lag = 0;
    this.gains = [0, 0];
    this.targetGains = [0, 0];
    this.maxLag = Math.floor(sampleRate * 0.25);
    this.blocksSinceEstimate = 0;
    this.estimateEvery = Math.max(1, Math.round((sampleRate / 128) * 2));
  }

  at(buf, idx) {
    const n = this.histLen;
    return buf[((idx % n) + n) % n];
  }

  estimate() {
    const end = this.writePos;
    const WIN = Math.min(16384, this.histLen - this.maxLag - 64);
    if (end < WIN + this.maxLag + 16) return;
    // Extract linear (non-wrapping) windows once: sig over the last WIN
    // samples, ref over WIN + maxLag samples ending with the sig window.
    const sig = new Float32Array(WIN);
    const sigL = new Float32Array(WIN);
    const sigR = new Float32Array(WIN);
    const ref = new Float32Array(WIN + this.maxLag);
    for (let k = 0; k < WIN; k++) {
      const idx = end - WIN + k;
      const l = this.at(this.sigHistL, idx);
      const r = this.at(this.sigHistR, idx);
      sigL[k] = l;
      sigR[k] = r;
      sig[k] = 0.5 * (l + r);
    }
    for (let k = 0; k < ref.length; k++) {
      ref[k] = this.at(this.refHist, end - WIN - this.maxLag + k);
    }
    // Coarse search on decimated signals (ref index for sig sample k at
    // lag L is ref[maxLag + k - L]), then sample-level refinement.
    const STEP = 16;
    let esig = 0;
    for (let k = 0; k < WIN; k += STEP) esig += sig[k] * sig[k];
    if (esig < 1e-9) return;
    let bestLag = this.lag;
    let bestCorr = -1;
    for (let lag = 0; lag <= this.maxLag; lag += STEP) {
      let num = 0;
      let eref = 0;
      const base = this.maxLag - lag;
      for (let k = 0; k < WIN; k += STEP) {
        const r = ref[base + k];
        num += sig[k] * r;
        eref += r * r;
      }
      const c = eref > 1e-9 ? num / Math.sqrt(esig * eref) : -1;
      if (c > bestCorr) { bestCorr = c; bestLag = lag; }
    }
    let esig1 = 0;
    for (let k = 0; k < WIN; k++) esig1 += sig[k] * sig[k];
    if (esig1 < 1e-9) return;
    const lo = Math.max(0, bestLag - STEP);
    const hi = Math.min(this.maxLag, bestLag + STEP);
    bestCorr = -1;
    for (let lag = lo; lag <= hi; lag++) {
      let num = 0;
      let eref = 0;
      const base = this.maxLag - lag;
      for (let k = 0; k < WIN; k++) {
        const r = ref[base + k];
        num += sig[k] * r;
        eref += r * r;
      }
      const c = eref > 1e-9 ? num / Math.sqrt(esig1 * eref) : -1;
      if (c > bestCorr) { bestCorr = c; bestLag = lag; }
    }
    if (bestCorr < 0.12) return; // no confident echo: keep previous estimate
    this.lag = bestLag;
    // Per-channel least-squares gain for the chosen lag.
    const base = this.maxLag - bestLag;
    const chans = [sigL, sigR];
    for (let ch = 0; ch < 2; ch++) {
      let num = 0;
      let den = 0;
      for (let k = 0; k < WIN; k++) {
        const r = ref[base + k];
        num += chans[ch][k] * r;
        den += r * r;
      }
      const g = den > 1e-9 ? num / den : 0;
      this.targetGains[ch] = Math.max(0, Math.min(1.5, g));
    }
  }

  process(inputs, outputs) {
    const sig = inputs[0];
    const ref = inputs[1];
    const out = outputs[0];
    const outL = out[0];
    const outR = out[1] || out[0];
    const n = outL.length;
    const sigL = sig && sig[0];
    const sigR = sig && sig[1] ? sig[1] : sigL;
    const refL = ref && ref[0];
    const refR = ref && ref[1] ? ref[1] : refL;
    for (let i = 0; i < n; i++) {
      const r = refL ? (refR ? 0.5 * (refL[i] + refR[i]) : refL[i]) : 0;
      this.refHist[this.writePos % this.histLen] = r;
      this.sigHistL[this.writePos % this.histLen] = sigL ? sigL[i] : 0;
      this.sigHistR[this.writePos % this.histLen] = sigR ? sigR[i] : 0;
      const delayed = this.at(this.refHist, this.writePos - this.lag);
      this.gains[0] += (this.targetGains[0] - this.gains[0]) * 0.002;
      this.gains[1] += (this.targetGains[1] - this.gains[1]) * 0.002;
      outL[i] = (sigL ? sigL[i] : 0) - this.gains[0] * delayed;
      outR[i] = (sigR ? sigR[i] : 0) - this.gains[1] * delayed;
      this.writePos++;
    }
    this.blocksSinceEstimate++;
    if (this.blocksSinceEstimate >= this.estimateEvery) {
      this.blocksSinceEstimate = 0;
      this.estimate();
    }
    return true;
  }
}
registerProcessor('lv-loopback-clean', LvLoopbackClean);
`;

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

  private cleanReady: Promise<void> | null = null;
  private cleanGraph: {
    src: MediaStreamAudioSourceNode;
    node: AudioWorkletNode;
    refGain: GainNode;
    dest: MediaStreamAudioDestinationNode;
  } | null = null;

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

  private loadCleanModule(): Promise<void> {
    if (this.cleanReady) return this.cleanReady;
    this.cleanReady = (async () => {
      const url = URL.createObjectURL(new Blob([CLEAN_SOURCE], { type: 'application/javascript' }));
      try {
        await this.ctx.audioWorklet.addModule(url);
      } finally {
        URL.revokeObjectURL(url);
      }
    })().catch((e) => {
      this.cleanReady = null;
      throw e;
    });
    return this.cleanReady;
  }

  /** Route a captured system-audio (loopback) track through the cleanup
   * worklet: the worklet subtracts this app's own playback mix (voices
   * via the master bus plus the mic monitor, tapped as reference) at the
   * estimated pipeline delay, so viewers stop hearing themselves echoed
   * back through the share. Returns the processed track to send instead.
   * Throws on setup failure — callers fall back to the raw track. */
  async processScreenAudio(track: MediaStreamTrack): Promise<MediaStreamTrack> {
    await this.resume();
    await this.loadCleanModule();
    this.stopProcessedScreenAudio();
    const src = this.ctx.createMediaStreamSource(new MediaStream([track]));
    const node = new AudioWorkletNode(this.ctx, 'lv-loopback-clean', {
      numberOfInputs: 2,
      numberOfOutputs: 1,
      channelCount: 2,
      channelCountMode: 'explicit',
      outputChannelCount: [2]
    });
    const refGain = this.ctx.createGain();
    this.master.connect(refGain);
    this.monitorGain.connect(refGain);
    refGain.connect(node, 0, 1);
    src.connect(node, 0, 0);
    const dest = this.ctx.createMediaStreamDestination();
    node.connect(dest);
    this.cleanGraph = { src, node, refGain, dest };
    return dest.stream.getAudioTracks()[0];
  }

  stopProcessedScreenAudio(): void {
    const g = this.cleanGraph;
    if (!g) return;
    this.cleanGraph = null;
    try { this.master.disconnect(g.refGain); } catch { /* already gone */ }
    try { this.monitorGain.disconnect(g.refGain); } catch { /* already gone */ }
    try { g.refGain.disconnect(); } catch { /* already gone */ }
    try { g.src.disconnect(); } catch { /* already gone */ }
    try { g.node.disconnect(); } catch { /* already gone */ }
    for (const t of g.dest.stream.getTracks()) t.stop();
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
    this.stopProcessedScreenAudio();
    for (const key of [...this.playbacks.keys()]) this.detach(key);
    this.volumes.clear();
    this.localMuted.clear();
    this.forcedMuted.clear();
    this.setMic(null);
    this.setMonitor(false);
    this.setDeafened(false);
  }
}
