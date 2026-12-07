import './theme/theme.css';
import { mount } from 'svelte';
import { isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import App from './ui/App.svelte';
import { settings } from './core/settings';
import { init } from './core/controller';
import { ipc } from './core/ipc';
import { themeAccent, themeScheme, type ThemeId } from './theme/themes';
import { chatPatternOpacity, chatPatternUrl } from './theme/chatPatterns';

const appWindow = isTauri() ? getCurrentWindow() : null;
let appliedTheme: ThemeId | null = null;

settings.subscribe((s) => {
  document.documentElement.dataset.theme = s.theme;
  // Whole-interface scaling via CSS zoom: every px size (fonts, paddings,
  // icon attributes) scales proportionally, nothing reflows squeezed.
  document.documentElement.style.zoom = String(s.uiScale);
  if (s.theme === appliedTheme) return;
  appliedTheme = s.theme;
  document.documentElement.style.setProperty('--chat-pattern', chatPatternUrl(s.theme));
  document.documentElement.style.setProperty('--chat-pattern-opacity', chatPatternOpacity(s.theme));
  const scheme = themeScheme(s.theme);
  // Keep the WebView2 color scheme in sync with the app theme so that
  // native UI (like the screen-share picker) matches light/dark mode.
  void appWindow?.setTheme(scheme).catch(() => undefined);
  // Tint the tray icon with the theme accent.
  void ipc.setTrayIconColor(themeAccent(s.theme)).catch(() => undefined);
});

// Suppress the WebView's built-in menu (video controls, reload, etc.),
// but keep it in editable fields so copy/paste still works there.
window.addEventListener(
  'contextmenu',
  (event) => {
    const target = event.target;
    if (
      target instanceof Element &&
      target.closest('input, textarea, [contenteditable]:not([contenteditable="false"])')
    ) {
      return;
    }
    event.preventDefault();
  },
  { capture: true }
);

void init();

export default mount(App, { target: document.getElementById('app')! });
