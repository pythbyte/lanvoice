import { describe, expect, it } from 'vitest';
import {
  countryDisplayName,
  countryFlagEmoji,
  countryFlagUrl,
  extractRoomCodeInput,
  isPlausibleFileUrl,
  isPrivateLanHost,
  normalizeCountryCode,
  passwordProof,
  safeAvatar,
  safeFontFamily,
  safeSticker,
  safeStickerImage,
  MAX_STICKER_CHARS
} from './safe';

const TOKEN = 'a'.repeat(32);

describe('safeAvatar', () => {
  it('accepts raster data URIs', () => {
    expect(safeAvatar('data:image/webp;base64,AAAA')).toBe('data:image/webp;base64,AAAA');
    expect(safeAvatar('data:image/png;base64,iVBORw0KGgo=')).not.toBeNull();
    expect(safeAvatar('data:image/jpeg;base64,/9j/4AAQ')).not.toBeNull();
    // Animated GIF avatars are an SS-era feature and stay accepted.
    expect(safeAvatar('data:image/gif;base64,R0lGODlhAQABAAAAADs=')).not.toBeNull();
  });

  it('rejects remote URLs, scripts, svg and oversize values', () => {
    expect(safeAvatar('https://evil.example/track.png')).toBeNull();
    expect(safeAvatar('http://192.168.1.2/a.png')).toBeNull();
    expect(safeAvatar('javascript:alert(1)')).toBeNull();
    expect(safeAvatar('data:image/svg+xml;base64,AAAA')).toBeNull();
    expect(safeAvatar('data:image/png;base64,AA" onerror="x')).toBeNull();
    expect(safeAvatar(`data:image/png;base64,${'A'.repeat(60_000)}`)).toBeNull();
    expect(safeAvatar(null)).toBeNull();
    expect(safeAvatar(42)).toBeNull();
    expect(safeAvatar('')).toBeNull();
  });
});

describe('safeFontFamily', () => {
  it('accepts plain family names and trims whitespace', () => {
    expect(safeFontFamily('Segoe UI')).toBe('Segoe UI');
    expect(safeFontFamily('  Times New Roman  ')).toBe('Times New Roman');
    expect(safeFontFamily('Microsoft YaHei UI')).toBe('Microsoft YaHei UI');
  });

  it('returns empty (theme default) for junk', () => {
    expect(safeFontFamily('')).toBe('');
    expect(safeFontFamily(null)).toBe('');
    expect(safeFontFamily(42)).toBe('');
    expect(safeFontFamily('Arial; background: url(x)')).toBe('');
    expect(safeFontFamily('A{color:red}')).toBe('');
    expect(safeFontFamily('Bad"Quote')).toBe('');
    expect(safeFontFamily('Bad\nName')).toBe('');
    expect(safeFontFamily('A'.repeat(81))).toBe('');
  });
});

describe('safeSticker', () => {
  const good = {
    id: '123e4567-e89b-12d3-a456-426614174000',
    name: 'кот',
    image: 'data:image/webp;base64,AAAA'
  };

  it('accepts a well-formed sticker and defaults a blank name', () => {
    expect(safeSticker(good)).toEqual(good);
    expect(safeSticker({ ...good, name: '  ' })?.name).toBe('Стикер');
    expect(safeSticker({ ...good, name: 'x'.repeat(80) })?.name).toHaveLength(48);
  });

  it('rejects bad ids, non-raster images and oversize payloads', () => {
    expect(safeSticker({ ...good, id: 'short' })).toBeNull();
    expect(safeSticker({ ...good, id: 'has spaces in it' })).toBeNull();
    expect(safeSticker({ ...good, image: 'https://evil.example/x.png' })).toBeNull();
    expect(safeSticker({ ...good, image: 'data:image/svg+xml;base64,AAAA' })).toBeNull();
    expect(
      safeSticker({ ...good, image: `data:image/png;base64,${'A'.repeat(MAX_STICKER_CHARS)}` })
    ).toBeNull();
    expect(safeSticker(null)).toBeNull();
    expect(safeSticker('sticker')).toBeNull();
    expect(safeStickerImage(good.image)).toBe(good.image);
    expect(safeStickerImage('data:image/gif;base64,R0lGODlhAQABAAAAADs=')).not.toBeNull();
  });
});

describe('isPrivateLanHost', () => {
  it('accepts private, link-local and CGNAT ranges', () => {
    for (const host of ['10.0.0.5', '172.16.0.1', '172.31.255.1', '192.168.1.50', '169.254.3.4', '100.64.0.9']) {
      expect(isPrivateLanHost(host), host).toBe(true);
    }
    expect(isPrivateLanHost('[fd12:3456::1]')).toBe(true);
    expect(isPrivateLanHost('[fe80::1]')).toBe(true);
  });

  it('rejects loopback, public and malformed hosts', () => {
    for (const host of ['127.0.0.1', '8.8.8.8', '172.32.0.1', '100.128.0.1', '192.169.0.1', 'example.com', '1.2.3', '999.1.1.1']) {
      expect(isPrivateLanHost(host), host).toBe(false);
    }
    expect(isPrivateLanHost('[::1]')).toBe(false);
    expect(isPrivateLanHost('[2001:db8::1]')).toBe(false);
  });
});

describe('isPlausibleFileUrl', () => {
  it('accepts the exact share URL shape', () => {
    expect(isPlausibleFileUrl(`https://192.168.1.5:50123/f/${TOKEN}`)).toBe(true);
  });

  it('rejects loopback, low ports, odd paths and extras', () => {
    expect(isPlausibleFileUrl(`https://127.0.0.1:50123/f/${TOKEN}`)).toBe(false);
    expect(isPlausibleFileUrl(`https://192.168.1.5:443/f/${TOKEN}`)).toBe(false);
    expect(isPlausibleFileUrl(`https://192.168.1.5/f/${TOKEN}`)).toBe(false);
    expect(isPlausibleFileUrl(`http://192.168.1.5:50123/f/${TOKEN}`)).toBe(false);
    expect(isPlausibleFileUrl(`https://192.168.1.5:50123/f/${TOKEN}?x=1`)).toBe(false);
    expect(isPlausibleFileUrl(`https://u:p@192.168.1.5:50123/f/${TOKEN}`)).toBe(false);
    expect(isPlausibleFileUrl(`https://192.168.1.5:50123/f/short`)).toBe(false);
    expect(isPlausibleFileUrl(`https://8.8.8.8:50123/f/${TOKEN}`)).toBe(false);
    expect(isPlausibleFileUrl('not a url')).toBe(false);
  });
});

describe('extractRoomCodeInput', () => {
  it('pulls the code out of invite links', () => {
    expect(extractRoomCodeInput('lanvoice://join/K7QX-9M2P')).toBe('K7QX-9M2P');
    expect(extractRoomCodeInput('https://lanvoice-signaling.fly.dev/join/K7QX-9M2P')).toBe('K7QX-9M2P');
    expect(extractRoomCodeInput('  https://x.example/join/k7qx9m2p  ')).toBe('k7qx9m2p');
  });

  it('leaves plain codes untouched', () => {
    expect(extractRoomCodeInput('K7QX-9M2P')).toBe('K7QX-9M2P');
    expect(extractRoomCodeInput(' k7qx 9m2p ')).toBe('k7qx 9m2p');
  });
});

describe('country codes and flags', () => {
  it('normalizes case and rejects unusable codes', () => {
    expect(normalizeCountryCode('ru')).toBe('RU');
    expect(normalizeCountryCode(' Us ')).toBe('US');
    for (const bad of ['', 'R', 'RUS', 'R1', 'XX', 'xx', '🚩', null, undefined, 42]) {
      expect(normalizeCountryCode(bad), String(bad)).toBe('');
    }
  });

  it('builds flag image URLs', () => {
    expect(countryFlagUrl('KZ')).toBe('https://flagcdn.com/w40/kz.png');
    expect(countryFlagUrl('us')).toBe('https://flagcdn.com/w40/us.png');
    expect(countryFlagUrl('')).toBe('');
    expect(countryFlagUrl('XX')).toBe('');
    expect(countryFlagUrl('nope')).toBe('');
  });

  it('builds regional-indicator flag emoji', () => {
    expect(countryFlagEmoji('RU')).toBe('🇷🇺');
    expect(countryFlagEmoji('us')).toBe('🇺🇸');
    expect(countryFlagEmoji('DE')).toBe('🇩🇪');
    expect(countryFlagEmoji('')).toBe('');
    expect(countryFlagEmoji('XX')).toBe('');
    expect(countryFlagEmoji('RUSSIA')).toBe('');
  });

  it('resolves a localized display name with code fallback shape', () => {
    expect(countryDisplayName('RU')).toContain('Росси');
    expect(countryDisplayName('')).toBe('');
    expect(countryDisplayName('nope')).toBe('');
  });
});

describe('passwordProof', () => {
  it('matches the Rust HMAC-SHA256 test vector', async () => {
    expect(await passwordProof('key', 'The quick brown fox jumps over the lazy dog')).toBe(
      'f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8'
    );
  });

  it('depends on both password and nonce', async () => {
    const base = await passwordProof('secret', 'nonce-1');
    expect(base).toHaveLength(64);
    expect(await passwordProof('secret', 'nonce-2')).not.toBe(base);
    expect(await passwordProof('Secret', 'nonce-1')).not.toBe(base);
  });
});
