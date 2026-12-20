export const themes = [
  { id: 'renew', label: 'Renew', scheme: 'dark', preview: ['#14171f', '#212632', '#afa4ff'] },
  { id: 'renew-light', label: 'Renew Light', scheme: 'light', preview: ['#f9faff', '#ffffff', '#5a49cb'] },
  { id: 'dark', label: 'Классика', scheme: 'dark', preview: ['#0f1115', '#1d222b', '#4c8dff'] },
  { id: 'light', label: 'Светлая', scheme: 'light', preview: ['#f3f5f9', '#ffffff', '#2f6fe4'] },
  { id: 'paper', label: 'Бумага', scheme: 'light', preview: ['#f6f0e4', '#fffbf2', '#b9541e'] },
  { id: 'mint', label: 'Мята', scheme: 'light', preview: ['#eef7f2', '#ffffff', '#0e7c66'] },
  { id: 'sky', label: 'Небо', scheme: 'light', preview: ['#eef5fb', '#ffffff', '#0277b4'] },
  { id: 'blush', label: 'Пудра', scheme: 'light', preview: ['#fdf1f4', '#fffafb', '#db2777'] },
  { id: 'lemon', label: 'Лимон', scheme: 'light', preview: ['#f5f5f3', '#ffffff', '#ffc800'] },
  { id: 'lavender', label: 'Лаванда', scheme: 'light', preview: ['#f2f0fb', '#fbfaff', '#7c3aed'] },
  { id: 'carbon', label: 'Карбон', scheme: 'dark', preview: ['#0a0a0a', '#1f1f1f', '#ffc800'] },
  { id: 'rose', label: 'Розовая', scheme: 'dark', preview: ['#1a0f14', '#301b26', '#ff4f9a'] },
  { id: 'forest', label: 'Тёмно-зелёная', scheme: 'dark', preview: ['#0c1410', '#1a2a21', '#3ddc84'] },
  { id: 'ocean', label: 'Океан', scheme: 'dark', preview: ['#0a1620', '#163044', '#1ec8d8'] },
  { id: 'violet', label: 'Ультрафиолет', scheme: 'dark', preview: ['#120f1d', '#251f3a', '#8b6cff'] },
  { id: 'sunset', label: 'Закат', scheme: 'dark', preview: ['#1a0f0c', '#33211a', '#ff7a3d'] },
  { id: 'ice', label: 'Лёд', scheme: 'light', preview: ['#ecf8fb', '#ffffff', '#007185'] },
  { id: 'neon', label: 'Неон', scheme: 'dark', preview: ['#07070d', '#151527', '#00f0ff'] }
] as const;

export type ThemeId = (typeof themes)[number]['id'];

const counterparts = {
  renew: 'renew-light', 'renew-light': 'renew',
  dark: 'light', light: 'dark',
  sunset: 'paper', paper: 'sunset',
  forest: 'mint', mint: 'forest',
  ocean: 'sky', sky: 'ocean',
  rose: 'blush', blush: 'rose',
  carbon: 'lemon', lemon: 'carbon',
  violet: 'lavender', lavender: 'violet',
  neon: 'ice', ice: 'neon'
} as const satisfies Record<ThemeId, ThemeId>;

export function oppositeTheme(id: ThemeId): ThemeId {
  return counterparts[id];
}

export const themePairs = themes
  .filter((theme) => theme.scheme === 'dark')
  .map((dark) => [dark, themes.find((theme) => theme.id === oppositeTheme(dark.id))!] as const);

export function isThemeId(value: unknown): value is ThemeId {
  return themes.some((t) => t.id === value);
}

export function themeScheme(id: ThemeId): 'dark' | 'light' {
  return themes.find((t) => t.id === id)?.scheme ?? 'dark';
}

/** The theme's accent color (preview[2]), used e.g. to tint the tray icon. */
export function themeAccent(id: ThemeId): string {
  return themes.find((t) => t.id === id)?.preview[2] ?? '#4c8dff';
}
