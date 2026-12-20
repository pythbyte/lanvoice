import { settings } from './settings';
import connect from '../assets/ui-sounds/connect.wav?no-inline';
import disconnect from '../assets/ui-sounds/disconnect.wav?no-inline';
import join from '../assets/ui-sounds/join.wav?no-inline';
import leave from '../assets/ui-sounds/leave.wav?no-inline';
import message from '../assets/ui-sounds/message.wav?no-inline';
import direct from '../assets/ui-sounds/direct.wav?no-inline';
import file from '../assets/ui-sounds/file.wav?no-inline';
import streamStart from '../assets/ui-sounds/stream-start.wav?no-inline';
import streamStop from '../assets/ui-sounds/stream-stop.wav?no-inline';
import cameraStart from '../assets/ui-sounds/camera-start.wav?no-inline';
import cameraStop from '../assets/ui-sounds/camera-stop.wav?no-inline';
import channelSwitch from '../assets/ui-sounds/channel-switch.wav?no-inline';

const SOUND_URLS = {
  connect, disconnect, join, leave, message, direct, file,
  streamStart, streamStop, cameraStart, cameraStop, channelSwitch
};
export type SoundKind = keyof typeof SOUND_URLS;

const REPEAT_DELAY = 300;
const decoded = new Map<SoundKind, Promise<AudioBuffer | null>>();
const lastPlayed = new Map<SoundKind, number>();

// UI sounds have their own output, independent of the call audio and mic.
let audio: { context: AudioContext; input: DynamicsCompressorNode; output: GainNode } | undefined;
let suppressed = false;

function syncVolume(): void {
  if (!audio) return;
  const { soundsEnabled, soundVolume } = settings.get();
  audio.output.gain.value = soundsEnabled && !suppressed ? soundVolume : 0;
}

settings.subscribe(syncVolume);

function ensureAudio(): AudioContext | null {
  try {
    if (!audio) {
      const context = new AudioContext();
      // Leave individual cues uncompressed and tame simultaneous events.
      const compressor = context.createDynamicsCompressor();
      compressor.threshold.value = -8;
      compressor.knee.value = 4;
      compressor.ratio.value = 8;
      compressor.attack.value = 0.002;
      compressor.release.value = 0.09;
      const output = context.createGain();
      compressor.connect(output);
      output.connect(context.destination);
      audio = { context, input: compressor, output };
      syncVolume();
    }
    if (audio.context.state === 'suspended') void audio.context.resume().catch(() => undefined);
    return audio.context;
  } catch {
    return null;
  }
}


function loadSound(context: AudioContext, kind: SoundKind): Promise<AudioBuffer | null> {
  const cached = decoded.get(kind);
  if (cached) return cached;

  const pending = fetch(SOUND_URLS[kind])
    .then((response) => {
      if (!response.ok) throw new Error(`Sound request failed: ${response.status}`);
      return response.arrayBuffer();
    })
    .then((data) => context.decodeAudioData(data))
    .catch(() => {
      decoded.delete(kind);
      return null;
    });
  decoded.set(kind, pending);
  return pending;
}

/** Resume from the connect gesture and warm the sound cache before room events arrive. */
export function unlockSounds(): void {
  const context = ensureAudio();
  if (!context || !settings.get().soundsEnabled) return;
  for (const kind of Object.keys(SOUND_URLS) as SoundKind[]) void loadSound(context, kind);
}

if (typeof window !== 'undefined') {
  window.addEventListener('pointerdown', () => {
    if (audio?.context.state === 'suspended') void audio.context.resume().catch(() => undefined);
  });
}

// System audio capture would send these sounds to viewers during a screen share.
export function setLocalSoundsSuppressed(on: boolean): void {
  suppressed = on;
  syncVolume();
}

export function playSound(kind: SoundKind): void {
  const { soundsEnabled, soundVolume } = settings.get();
  if (suppressed || !soundsEnabled || soundVolume <= 0) return;
  const now = performance.now();
  const last = lastPlayed.get(kind);
  if (last !== undefined && now - last < REPEAT_DELAY) return;

  const context = ensureAudio();
  if (!context) return;
  lastPlayed.set(kind, now);
  void loadSound(context, kind).then((buffer) => {
    // A slow load or blocked autoplay should never play a stale notification.
    if (!buffer || context.state !== 'running' || performance.now() - now >= REPEAT_DELAY) return;
    if (!audio || audio.output.gain.value <= 0) return;
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(audio.input);
    source.onended = () => source.disconnect();
    source.start();
  }).catch(() => undefined);
}
