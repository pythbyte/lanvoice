import './theme/theme.css';
import { mount } from 'svelte';
import App from './ui/App.svelte';
import { settings } from './core/settings';
import { init } from './core/controller';

settings.subscribe((s) => {
  document.documentElement.dataset.theme = s.theme;
});

void init();

export default mount(App, { target: document.getElementById('app')! });
