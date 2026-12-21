<script lang="ts">
  import Icon from './Icon.svelte';
  import { tr } from '../core/i18n';

  let { onclick, label = 'Закрыть', lightbox = false }: {
    onclick: () => void;
    label?: string;
    lightbox?: boolean;
  } = $props();
</script>

<button type="button" class:lightbox {onclick} title={$tr(label)} aria-label={$tr(label)}>
  <Icon name="close" size={17} />
</button>

<style>
  button {
    display: grid;
    place-items: center;
    flex: none;
    width: 32px;
    height: 32px;
    padding: 6px;
    border: 0;
    border-radius: 9px;
    background: transparent;
    color: var(--text-dim);
    cursor: pointer;
  }
  button:hover { background: var(--bg-hover); }
  .lightbox {
    position: absolute;
    top: 12px;
    right: 12px;
    background: rgb(0 0 0 / 70%);
    color: #fff;
  }
  .lightbox:hover { background: #303030; }
</style>
