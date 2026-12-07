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
// pipeline buffering: estimate that delay by correlation (block-averaged
// decimation + full-resolution refinement over a 0.75 s range, then narrow
// tracking searches, with a fractional-delay peak), fit a per-channel gain,
// and subtract the fractionally delayed reference. Falls back to
// passthrough until the first confident estimate lands; diagnostics are
// posted to the port every ~2 s.
const CLEAN_SOURCE = `
class LvLoopbackClean extends AudioWorkletProcessor {
  constructor() {
    super();
    this.histLen = sampleRate * 2; // 2s of mono/stereo history
    this.refHist = new Float32Array(this.histLen);
    this.sigHistL = new Float32Array(this.histLen);
    this.sigHistR = new Float32Array(this.histLen);
    this.writePos = 0;
    this.lag = 0; // fractional (parabolic-refined), in samples
    this.gains = [0, 0];
    this.targetGains = [0, 0];
    this.maxLag = Math.floor((sampleRate * 0.75) / 16) * 16;
    this.blocksSinceEstimate = 0;
    this.estimateEvery = Math.max(1, Math.round((sampleRate / 128) * 0.5));
    this.locked = false;
    this.estimatesSinceFull = 0;
    this.failStreak = 0;
    this.lastCorr = 0;
    this.lastTelemetryPos = 0;
  }

  at(buf, idx) {
    const n = this.histLen;
    return buf[((idx % n) + n) % n];
  }

  corrOver(sig, ref, maxLagEff, lagInt, segStart, segLen) {
    let num = 0, es = 0, er = 0;
    for (let j = 0; j < segLen; j++) {
      const s = sig[segStart + j];
      const r = ref[maxLagEff + segStart + j - lagInt];
      num += s * r;
      es += s * s;
      er += r * r;
    }
    return es > 1e-9 && er > 1e-9 ? num / Math.sqrt(es * er) : 0;
  }

  telemetry(sigRms, refRms) {
    if (this.writePos - this.lastTelemetryPos < sampleRate * 2) return;
    this.lastTelemetryPos = this.writePos;
    try {
      this.port.postMessage({
        type: 'lv-loopback-clean-stats',
        lag: Math.round(this.lag),
        corr: this.lastCorr,
        gains: [this.gains[0], this.gains[1]],
        targetGains: [this.targetGains[0], this.targetGains[1]],
        sigRms: sigRms,
        refRms: refRms
      });
    } catch (e) { /* port closed */ }
  }

  estimate() {
    const end = this.writePos;
    if (end < 8192 + 4096) return;
    let winLen = Math.min(16384, end - 4096);
    if (winLen < 4096) return;
    let maxLagEff = Math.min(this.maxLag, end - winLen - 64);
    maxLagEff = Math.floor(maxLagEff / 16) * 16;
    if (maxLagEff < 1024) return;
    // Extract linear (non-wrapping) windows once: sig over the last winLen
    // samples, ref over winLen + maxLagEff samples ending with the sig window.
    const sig = new Float32Array(winLen);
    const sigL = new Float32Array(winLen);
    const sigR = new Float32Array(winLen);
    const ref = new Float32Array(winLen + maxLagEff);
    let eSig = 0, eRef = 0;
    for (let k = 0; k < winLen; k++) {
      const idx = end - winLen + k;
      const l = this.at(this.sigHistL, idx);
      const r = this.at(this.sigHistR, idx);
      sigL[k] = l;
      sigR[k] = r;
      sig[k] = 0.5 * (l + r);
      eSig += sig[k] * sig[k];
    }
    for (let k = 0; k < ref.length; k++) {
      ref[k] = this.at(this.refHist, end - winLen - maxLagEff + k);
    }
    const sigRms = Math.sqrt(eSig / winLen);
    eRef = 0;
    for (let k = 0; k < winLen; k++) { const rr = ref[maxLagEff + k]; eRef += rr * rr; }
    const refRms = Math.sqrt(eRef / winLen);

    const fullDue = !this.locked || this.estimatesSinceFull >= 8 || this.lastCorr < 0.12;
    const segLen = Math.min(fullDue ? 8192 : 4096, winLen);
    const segStart = winLen - segLen;
    let bestLagInt = -1;
    let bestCorr = 0;

    if (fullDue) {
      this.estimatesSinceFull = 0;
      // Coarse search on block-averaged decimation by 16 (a real lowpass,
      // unlike bare sample picking, so wideband content keeps a usable
      // correlation peak), over the last segLen samples only.
      const D = 16;
      const sigD = new Float32Array(Math.floor(segLen / D));
      for (let m = 0; m < sigD.length; m++) {
        let s = 0;
        for (let t = 0; t < D; t++) s += sig[segStart + m * D + t];
        sigD[m] = s / D;
      }
      const refSegLen = segLen + maxLagEff;
      const refD = new Float32Array(Math.floor(refSegLen / D));
      for (let m = 0; m < refD.length; m++) {
        let s = 0;
        const base = segStart + m * D;
        for (let t = 0; t < D; t++) s += ref[base + t];
        refD[m] = s / D;
      }
      let esD = 0;
      for (let m = 0; m < sigD.length; m++) esD += sigD[m] * sigD[m];
      const lagDMax = Math.floor(maxLagEff / D);
      const scores = new Float32Array(lagDMax + 1);
      if (esD > 1e-9) {
        for (let ld = 0; ld <= lagDMax; ld++) {
          const start = lagDMax - ld;
          let num = 0, er = 0;
          for (let m = 0; m < sigD.length; m++) {
            const r = refD[start + m];
            num += sigD[m] * r;
            er += r * r;
          }
          scores[ld] = er > 1e-9 ? num / Math.sqrt(esD * er) : 0;
        }
      }
      // Top-3 coarse peaks (pitch-period sidelobes suppressed), each refined
      // at full resolution; keep the overall best.
      const work = Float32Array.from(scores);
      for (let pick = 0; pick < 3; pick++) {
        let bi = -1, bv = -Infinity;
        for (let i = 0; i < work.length; i++) if (work[i] > bv) { bv = work[i]; bi = i; }
        if (bi < 0) break;
        const cand = bi * D;
        const lo = Math.max(0, cand - D);
        const hi = Math.min(maxLagEff, cand + D);
        for (let lagInt = lo; lagInt <= hi; lagInt++) {
          const c = this.corrOver(sig, ref, maxLagEff, lagInt, segStart, segLen);
          if (c > bestCorr) { bestCorr = c; bestLagInt = lagInt; }
        }
        for (let i = Math.max(0, bi - 24); i <= Math.min(work.length - 1, bi + 24); i++) work[i] = -Infinity;
      }
    } else {
      this.estimatesSinceFull++;
      const center = Math.round(this.lag);
      const lo = Math.max(0, center - 64);
      const hi = Math.min(maxLagEff, center + 64);
      for (let lagInt = lo; lagInt <= hi; lagInt++) {
        const c = this.corrOver(sig, ref, maxLagEff, lagInt, segStart, segLen);
        if (c > bestCorr) { bestCorr = c; bestLagInt = lagInt; }
      }
    }

    this.lastCorr = bestCorr;
    if (bestCorr < 0.08 || bestLagInt < 0) {
      this.failStreak++;
      // Repeated full-search failures while the reference is clearly
      // present mean there is no echo to subtract: fall back to zero
      // gains instead of injecting a stale estimate forever.
      if (fullDue && this.failStreak >= 2 && refRms > 1e-4) {
        this.targetGains = [0, 0];
        this.locked = false;
        this.lag = 0;
      }
      this.telemetry(sigRms, refRms);
      return;
    }
    this.failStreak = 0;

    // Fractional refinement by parabolic interpolation of the peak.
    let fracLag = bestLagInt;
    if (bestLagInt > 0 && bestLagInt < maxLagEff) {
      const cm = this.corrOver(sig, ref, maxLagEff, bestLagInt - 1, segStart, segLen);
      const cp = this.corrOver(sig, ref, maxLagEff, bestLagInt + 1, segStart, segLen);
      const den = cm - 2 * bestCorr + cp;
      if (den < -1e-12) {
        const delta = 0.5 * (cm - cp) / den;
        if (delta >= -1 && delta <= 1) fracLag = bestLagInt + delta;
      }
    }

    // Per-channel least-squares gain at the fractional lag.
    let den = 0, numL = 0, numR = 0;
    for (let k = 0; k < winLen; k++) {
      const y = maxLagEff + k - fracLag;
      const i0 = Math.floor(y);
      const f = y - i0;
      const r = ref[i0] * (1 - f) + (ref[i0 + 1] || 0) * f;
      den += r * r;
      numL += sigL[k] * r;
      numR += sigR[k] * r;
    }
    if (den <= 1e-9) {
      this.telemetry(sigRms, refRms);
      return;
    }
    this.lag = fracLag;
    this.locked = true;
    this.targetGains[0] = Math.max(0, Math.min(1.5, numL / den));
    this.targetGains[1] = Math.max(0, Math.min(1.5, numR / den));
    this.telemetry(sigRms, refRms);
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
      const fx = this.writePos - this.lag;
      const fi = Math.floor(fx);
      const ff = fx - fi;
      const delayed = this.at(this.refHist, fi) * (1 - ff) + this.at(this.refHist, fi + 1) * ff;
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
    node.port.onmessage = (e) => {
      console.debug('[loopback-clean]', e.data);
    };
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

  /**
   * Effective gain for one playback key (`peerId` = microphone,
   * `${peerId}:screen` = screen-share audio). The two keys have fully
   * independent volumes; local/forced mute applies to the microphone key
   * only (muting a person must not silence their stream either).
   */
  private effective(key: string): number {
    if (key === owner(key) && (this.localMuted.has(key) || this.forcedMuted.has(key))) return 0;
    return this.volumes.get(key) ?? 1;
  }

  private applyKey(key: string): void {
    const p = this.playbacks.get(key);
    if (p) p.gain.gain.value = this.effective(key);
  }

  private applyPeer(peerId: string): void {
    for (const key of this.playbacks.keys()) {
      if (owner(key) === peerId) this.applyKey(key);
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
    gain.gain.value = this.effective(key);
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

  /** Set the gain of one playback key (microphone or `${id}:screen`). */
  setVolume(key: string, value: number): void {
    this.volumes.set(key, value);
    this.applyKey(key);
  }

  getVolume(key: string): number {
    return this.volumes.get(key) ?? 1;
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
