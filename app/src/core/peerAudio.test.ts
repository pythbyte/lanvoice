import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  MAX_PEER_AUDIO_ENTRIES,
  getPeerAudioPrefs,
  rememberPeerAudioPrefs,
  sanitizePeerAudioMap,
  sanitizePeerAudioPrefs
} from './peerAudio';

const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';

describe('sanitizePeerAudioPrefs', () => {
  it('keeps valid values and clamps volumes to the slider range 0..2', () => {
    expect(
      sanitizePeerAudioPrefs({ volume: 0.5, screenVolume: 3, localMuted: true, updatedAt: 42 })
    ).toEqual({ volume: 0.5, screenVolume: 2, localMuted: true, updatedAt: 42 });
    expect(sanitizePeerAudioPrefs({ volume: -1, screenVolume: 0 })?.volume).toBe(0);
  });

  it('falls back to defaults for junk fields', () => {
    expect(sanitizePeerAudioPrefs({ volume: 'loud', localMuted: 'yes' })).toEqual({
      volume: 1,
      screenVolume: 1,
      localMuted: false,
      updatedAt: 0
    });
    expect(sanitizePeerAudioPrefs({ volume: Number.NaN })?.volume).toBe(1);
  });

  it('rejects non-objects', () => {
    expect(sanitizePeerAudioPrefs(null)).toBeNull();
    expect(sanitizePeerAudioPrefs(42)).toBeNull();
    expect(sanitizePeerAudioPrefs([1, 1, true])).toBeNull();
  });
});

describe('sanitizePeerAudioMap', () => {
  it('drops entries whose key is not a plausible client id', () => {
    const map = sanitizePeerAudioMap({
      [ID_A]: { volume: 0.3, screenVolume: 1, localMuted: false },
      short: { volume: 0.3 },
      'has spaces in it': { volume: 0.3 },
      '': { volume: 0.3 }
    });
    expect(Object.keys(map)).toEqual([ID_A]);
  });

  it('rejects non-object maps', () => {
    expect(sanitizePeerAudioMap(null)).toEqual({});
    expect(sanitizePeerAudioMap('x')).toEqual({});
    expect(sanitizePeerAudioMap([])).toEqual({});
  });

  it('caps entries, keeping the most recently updated', () => {
    const raw: Record<string, unknown> = {};
    for (let i = 0; i < MAX_PEER_AUDIO_ENTRIES + 50; i++) {
      raw[`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`] = {
        volume: 0.5,
        updatedAt: i
      };
    }
    const map = sanitizePeerAudioMap(raw);
    expect(Object.keys(map)).toHaveLength(MAX_PEER_AUDIO_ENTRIES);
    // Oldest dropped, newest kept.
    expect(map['00000000-0000-4000-8000-000000000000']).toBeUndefined();
    expect(map[`00000000-0000-4000-8000-${String(MAX_PEER_AUDIO_ENTRIES + 49).padStart(12, '0')}`])
      .toBeDefined();
  });
});

describe('remember/get round-trip', () => {
  beforeAll(() => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k)
    });
  });

  it('stores by stable client id and reads back', () => {
    rememberPeerAudioPrefs(ID_A, { volume: 0.4, screenVolume: 1.6, localMuted: true });
    const prefs = getPeerAudioPrefs(ID_A);
    expect(prefs).toMatchObject({ volume: 0.4, screenVolume: 1.6, localMuted: true });
    expect(prefs?.updatedAt).toBeGreaterThan(0);
  });

  it('unknown or legacy (empty) client ids get no entry', () => {
    expect(getPeerAudioPrefs(ID_B)).toBeUndefined();
    expect(getPeerAudioPrefs('')).toBeUndefined();
    rememberPeerAudioPrefs('', { volume: 0.1, screenVolume: 1, localMuted: false });
    expect(getPeerAudioPrefs('')).toBeUndefined();
  });

  it('returning to defaults drops the entry', () => {
    rememberPeerAudioPrefs(ID_A, { volume: 1, screenVolume: 1, localMuted: false });
    expect(getPeerAudioPrefs(ID_A)).toBeUndefined();
  });
});
