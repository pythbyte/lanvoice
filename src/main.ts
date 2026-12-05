import './theme/theme.css';
import { mount } from 'svelte';
import App from './ui/App.svelte';
import { settings } from './core/settings';
import { init } from './core/controller';

settings.subscribe((s) => {
  document.documentElement.dataset.theme = s.theme;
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
