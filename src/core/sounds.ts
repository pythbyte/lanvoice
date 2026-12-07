import { settings } from './settings';

export type SoundKind =
  | 'connect'
  | 'disconnect'
  | 'join'
  | 'leave'
  | 'message'
  | 'direct'
  | 'file'
  | 'streamStart'
  | 'streamStop'
  | 'cameraStart'
  | 'cameraStop'
  | 'channelSwitch';

// Synthesized UI sounds (no audio assets): short oscillator motifs through
// a dedicated AudioContext, independent of the mic processing engine.
let ctx: AudioContext | null = null;
const lastPlayed = new Map<SoundKind, number>();

function ensureCtx(): AudioContext | null {
  try {
    if (!ctx) ctx = new AudioContext();
    if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
    return ctx;
  } catch {
    return null;
  }
}

/** Create/resume the context during a user gesture (connect click), so
 * later event sounds are not stuck suspended by autoplay policies. */
export function unlockSounds(): void {
  ensureCtx();
}

if (typeof window !== 'undefined') {
  window.addEventListener('pointerdown', () => {
    if (ctx?.state === 'suspended') void ctx.resume().catch(() => undefined);
  });
}

interface Note {
  freq: number;
  delay: number;
  dur: number;
  type?: OscillatorType;
  slide?: number;
}

const MOTIFS: Record<SoundKind, Note[]> = {
  connect: [
    { freq: 523.25, delay: 0, dur: 0.16, type: 'triangle' },
    { freq: 659.25, delay: 0.09, dur: 0.16, type: 'triangle' },
    { freq: 783.99, delay: 0.18, dur: 0.24, type: 'triangle' }
  ],
  disconnect: [
    { freq: 783.99, delay: 0, dur: 0.16, type: 'triangle' },
    { freq: 659.25, delay: 0.1, dur: 0.16, type: 'triangle' },
    { freq: 523.25, delay: 0.2, dur: 0.26, type: 'triangle' }
  ],
  join: [
    { freq: 739.99, delay: 0, dur: 0.12 },
    { freq: 987.77, delay: 0.07, dur: 0.16 }
  ],
  leave: [
    { freq: 987.77, delay: 0, dur: 0.12 },
    { freq: 739.99, delay: 0.07, dur: 0.16 }
  ],
  message: [
    { freq: 880, delay: 0, dur: 0.1 },
    { freq: 1174.66, delay: 0.07, dur: 0.14 }
  ],
  direct: [
    { freq: 1046.5, delay: 0, dur: 0.1 },
    { freq: 1318.51, delay: 0.07, dur: 0.16 }
  ],
  file: [
    { freq: 1318.51, delay: 0, dur: 0.1 },
    { freq: 1046.5, delay: 0.08, dur: 0.1 },
    { freq: 1567.98, delay: 0.16, dur: 0.18 }
  ],
  streamStart: [{ freq: 440, delay: 0, dur: 0.3, type: 'sine', slide: 880 }],
  streamStop: [{ freq: 880, delay: 0, dur: 0.3, type: 'sine', slide: 440 }],
  cameraStart: [{ freq: 659.25, delay: 0, dur: 0.18, type: 'sine', slide: 987.77 }],
  cameraStop: [{ freq: 987.77, delay: 0, dur: 0.18, type: 'sine', slide: 659.25 }],
  // We ourselves moved to another channel: short low two-note blip,
  // distinct from the (higher, sine) join/leave motifs of other peers.
  channelSwitch: [
    { freq: 392, delay: 0, dur: 0.09, type: 'triangle' },
    { freq: 523.25, delay: 0.06, dur: 0.12, type: 'triangle' }
  ]
};

// While the local user shares their screen WITH system audio, the
// loopback capture would transmit these UI blips to every viewer. The
// controller suppresses them for the duration of such a share (the app's
// own playback mix is still subtracted from the share by the audio
// engine; UI sounds play through a separate context and cannot be
// referenced sample-accurately, so they are simply not played).
let suppressed = false;

export function setLocalSoundsSuppressed(on: boolean): void {
  suppressed = on;
}

export function playSound(kind: SoundKind): void {
  if (suppressed) return;
  const s = settings.get();
  if (!s.soundsEnabled || s.soundVolume <= 0) return;
  const now = performance.now();
  const last = lastPlayed.get(kind) ?? 0;
  if (now - last < 300) return;
  lastPlayed.set(kind, now);
  const ac = ensureCtx();
  if (!ac) return;
  const master = ac.createGain();
  master.gain.value = s.soundVolume * 0.5;
  master.connect(ac.destination);
  for (const note of MOTIFS[kind]) {
    const t0 = ac.currentTime + note.delay;
    const osc = ac.createOscillator();
    osc.type = note.type ?? 'sine';
    osc.frequency.setValueAtTime(note.freq, t0);
    if (note.slide) osc.frequency.exponentialRampToValueAtTime(note.slide, t0 + note.dur);
    const gain = ac.createGain();
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(0.9, t0 + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + note.dur);
    osc.connect(gain);
    gain.connect(master);
    osc.start(t0);
    osc.stop(t0 + note.dur + 0.05);
  }
}
