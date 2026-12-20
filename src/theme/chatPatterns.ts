import { themeScheme, type ThemeId } from './themes';

const icons: Record<string, string> = {
  bubble: '<path d="M4 5h16a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-8l-5 4v-4H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z"/>',
  mic: '<path d="M12 3a3 3 0 0 0-3 3v5a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3zM6 11a6 6 0 0 0 12 0M12 17v4M9 21h6"/>',
  headphones: '<path d="M4 15v-3a8 8 0 0 1 16 0v3M4 15h3v5H5a1 1 0 0 1-1-1zM20 15h-3v5h2a1 1 0 0 0 1-1z"/>',
  wave: '<path d="M2 12h3l2-6 3 12 3-9 2 5 2-2h5"/>',
  star: '<path d="M12 3l2.6 5.6 6.1.7-4.5 4.2 1.2 6L12 16.5 6.6 19.5l1.2-6L3.3 9.3l6.1-.7z"/>',
  heart: '<path d="M12 20s-8-5-8-11a4.5 4.5 0 0 1 8-2.5A4.5 4.5 0 0 1 20 9c0 6-8 11-8 11z"/>',
  moon: '<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.4 1.4M17.6 17.6L19 19M5 19l1.4-1.4M17.6 6.4L19 5"/>',
  cloud: '<path d="M7 18a4 4 0 0 1-.5-8 5.5 5.5 0 0 1 10.6 1.2A3.5 3.5 0 0 1 17 18z"/>',
  drop: '<path d="M12 3s6 6.5 6 11a6 6 0 0 1-12 0c0-4.5 6-11 6-11z"/>',
  leaf: '<path d="M5 19C5 10 10 5 20 4c0 10-5 15-14 15zM5 19l8-8"/>',
  plane: '<path d="M21 3L3 10.5l7 2.5 2.5 7zM10 13L21 3"/>',
  pencil: '<path d="M4 20l1-5L16 4l4 4L9 19zM14 6l4 4"/>',
  flower: '<circle cx="12" cy="12" r="2.5"/><circle cx="12" cy="6" r="3"/><circle cx="12" cy="18" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="12" r="3"/>',
  bolt: '<path d="M13 2L5 14h6l-1 8 8-12h-6z"/>',
  hex: '<path d="M12 3l7.8 4.5v9L12 21l-7.8-4.5v-9z"/>',
  gear: '<circle cx="12" cy="12" r="3.5"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1"/>',
  tree: '<path d="M12 3l5 7h-3l4 6H6l4-6H7zM12 16v5"/>',
  mushroom: '<path d="M4 12a8 8 0 0 1 16 0zM10 12v6a2 2 0 0 0 4 0v-6"/>',
  fish: '<path d="M3 12c3-5 9-6 13-2l5-3v10l-5-3c-4 4-10 3-13-2z"/><circle cx="8" cy="11.5" r=".6"/>',
  wave2: '<path d="M2 9c2.5-2 4.5-2 7 0s4.5 2 7 0 4.5-2 6 0M2 15c2.5-2 4.5-2 7 0s4.5 2 7 0 4.5-2 6 0"/>',
  anchor: '<circle cx="12" cy="5" r="2"/><path d="M12 7v14M7 11h10M5 15c0 3 3 6 7 6s7-3 7-6"/>',
  planet: '<circle cx="12" cy="12" r="5"/><path d="M3.5 15.5C2 13 6 7.5 14 5M20.5 8.5C22 11 18 16.5 10 19"/>',
  rocket: '<path d="M12 3c4 2 5 7 4 11l-4 3-4-3c-1-4 0-9 4-11zM8 14l-3 3 3 1M16 14l3 3-3 1"/><circle cx="12" cy="10" r="1.2"/>',
  palm: '<path d="M12 21c0-5 .5-8 0-11M12 10C9 6 5 7 3 9c3-1 6 0 9 1zM12 10c3-4 7-3 9-1-3-1-6 0-9 1zM12 10c-1-3 0-6 2-7 0 3-1 5-2 7z"/>',
  bird: '<path d="M2 10c3-1 6 0 10 5 4-5 7-6 10-5"/>',
  circle: '<circle cx="12" cy="12" r="5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  triangle: '<path d="M12 4l9 15H3z"/>',
  squiggle: '<path d="M3 12c2-4 4-4 6 0s4 4 6 0 4-4 6 0"/>',
  note: '<path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/>',
  lemon: '<ellipse cx="12" cy="13" rx="8" ry="6" transform="rotate(-20 12 13)"/><path d="M19 8l2-2M8 13h8"/>',
  envelope: '<path d="M3 6h18v12H3zM3 7l9 7 9-7"/>',
  sparkle: '<path d="M12 3c.5 5 2 7 7 9-5 2-6.5 4-7 9-.5-5-2-7-7-9 5-2 6.5-4 7-9z"/>',
  circuit: '<path d="M4 6h7v6h9M11 12v7h5"/><circle cx="4" cy="6" r="1"/><circle cx="20" cy="12" r="1"/><circle cx="16" cy="19" r="1"/>',
  bubbles: '<circle cx="9" cy="15" r="4"/><circle cx="17" cy="8" r="2.5"/><circle cx="16" cy="18" r="1.5"/>',
  shell: '<path d="M12 20c-5 0-8-4-8-8 0-4 3-8 8-8s8 4 8 8c0 4-3 8-8 8zM12 20V4M12 20L6 6M12 20l6-14"/>'
};

const motifs: Record<ThemeId, string[]> = {
  renew: [],
  'renew-light': [],
  dark: ['bubble', 'mic', 'headphones', 'wave', 'star', 'note', 'sparkle', 'heart'],
  light: ['circle', 'plus', 'triangle', 'squiggle', 'hex', 'star', 'bubble', 'sparkle'],
  paper: ['pencil', 'plane', 'envelope', 'leaf', 'note', 'star', 'squiggle', 'bubble'],
  mint: ['leaf', 'drop', 'flower', 'sun', 'cloud', 'heart', 'sparkle'],
  sky: ['cloud', 'plane', 'bird', 'sun', 'star', 'drop', 'sparkle'],
  blush: ['heart', 'flower', 'sparkle', 'star', 'envelope', 'note', 'moon'],
  lemon: ['lemon', 'sun', 'flower', 'sparkle', 'drop', 'leaf', 'star'],
  lavender: ['moon', 'star', 'flower', 'sparkle', 'cloud', 'heart', 'note'],
  carbon: ['gear', 'bolt', 'hex', 'circuit', 'triangle', 'plus', 'wave'],
  rose: ['heart', 'flower', 'sparkle', 'moon', 'star', 'envelope', 'note'],
  forest: ['tree', 'mushroom', 'leaf', 'drop', 'moon', 'star', 'bird'],
  ocean: ['wave2', 'fish', 'anchor', 'bubbles', 'drop', 'shell', 'star', 'cloud'],
  violet: ['planet', 'rocket', 'star', 'moon', 'sparkle', 'circle', 'wave'],
  sunset: ['sun', 'palm', 'bird', 'wave2', 'cloud', 'heart', 'star'],
  ice: ['hex', 'wave', 'triangle', 'plus'],
  neon: ['bolt', 'circuit', 'hex', 'triangle', 'wave', 'plus', 'gear']
};

const TILE = 240;
const STEP = 48;
const CELLS = 5;
const JITTER = [
  [-5, 4], [6, -3], [-3, -6], [4, 6], [-6, 2],
  [3, -5], [-4, 5], [6, 3], [-2, -4], [5, -6],
  [-6, -2], [2, 6], [5, 1], [-5, -5], [1, 5],
  [-3, 3], [6, -1], [-1, -6], [4, 4], [-6, 6],
  [2, -2], [-4, 1], [3, 5], [-5, -3], [5, -4]
];
const ANGLES = [-22, 14, -8, 28, -30, 9, -15, 24, -4, 18, -26, 6, 31, -12, 20, -18, 11, -6, 27, -24, 3, -33, 16, -10, 22];

const cache = new Map<ThemeId, string>();

function buildTile(id: ThemeId): string {
  const list = motifs[id];
  const parts: string[] = [];
  for (let i = 0; i < CELLS * CELLS; i++) {
    if (i % 3 === 2) continue;
    const row = Math.floor(i / CELLS);
    const col = i % CELLS;
    const x = STEP / 2 + col * STEP + JITTER[i][0];
    const y = STEP / 2 + row * STEP + JITTER[i][1];
    const name = list[(i * 5 + row) % list.length];
    parts.push(
      `<g transform="translate(${x} ${y}) rotate(${ANGLES[i]}) scale(0.85) translate(-12 -12)">${icons[name]}</g>`
    );
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${TILE}" height="${TILE}" viewBox="0 0 ${TILE} ${TILE}">` +
    `<g fill="none" stroke="#000" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${parts.join('')}</g></svg>`
  );
}

export function chatPatternUrl(id: ThemeId): string {
  if (!motifs[id].length) return 'none';
  let url = cache.get(id);
  if (!url) {
    url = `url("data:image/svg+xml,${encodeURIComponent(buildTile(id))}")`;
    cache.set(id, url);
  }
  return url;
}

export function chatPatternOpacity(id: ThemeId): string {
  if (!motifs[id].length) return '0';
  return themeScheme(id) === 'dark' ? '0.075' : '0.09';
}
