<script lang="ts">
  import { convertFileSrc, isTauri } from '@tauri-apps/api/core';
  import Icon from './Icon.svelte';

  let { path, name }: { path: string; name: string } = $props();

  const src = $derived(isTauri() && path ? convertFileSrc(path) : null);
  let broken = $state(false);
  let open = $state(false);

  $effect(() => {
    void path;
    broken = false;
  });
</script>

<svelte:window
  onkeydown={(e) => {
    if (open && e.key === 'Escape') open = false;
  }}
/>

{#if src && !broken}
  <button class="preview-btn" title="На весь экран" onclick={() => (open = true)}>
    <img class="preview" {src} alt={name} loading="lazy" onerror={() => (broken = true)} />
  </button>
{:else}
  <div class="image-broken">
    <Icon name="image" size={22} />
    <span>{name}</span>
  </div>
{/if}

{#if open && src && !broken}
  <div
    class="lightbox"
    role="dialog"
    aria-modal="true"
    aria-label={name}
    tabindex="-1"
    title="Закрыть"
    onclick={() => (open = false)}
    onkeydown={(e) => {
      if (e.key === 'Escape') open = false;
    }}
  >
    <img class="lightbox-img" {src} alt={name} />
    <span class="lightbox-caption">{name}</span>
    <button class="lightbox-close" title="Закрыть" onclick={() => (open = false)}>
      <Icon name="close" size={18} />
    </button>
  </div>
{/if}

<style>
  .preview-btn {
    display: block;
    width: 100%;
    max-width: 420px;
    padding: 0;
    border: 0;
    background: transparent;
    cursor: zoom-in;
  }
  .preview {
    display: block;
    width: 100%;
    max-height: 320px;
    object-fit: contain;
    border-radius: 8px;
    background: #000;
  }
  .image-broken {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    max-width: 420px;
    padding: 10px 12px;
    border-radius: 8px;
    background: var(--bg-elev);
    border: 1px solid var(--border);
    color: var(--text-dim);
    overflow-wrap: anywhere;
  }
  .lightbox {
    position: fixed;
    inset: 0;
    z-index: 120;
    background: rgba(0, 0, 0, 0.92);
    display: grid;
    place-items: center;
    cursor: zoom-out;
  }
  .lightbox-img {
    max-width: 100vw;
    max-height: 100vh;
    object-fit: contain;
  }
  .lightbox-caption {
    position: absolute;
    left: 12px;
    bottom: 12px;
    padding: 4px 10px;
    border-radius: 8px;
    background: rgba(0, 0, 0, 0.65);
    color: #fff;
    font-size: 13px;
    max-width: calc(100vw - 24px);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .lightbox-close {
    position: absolute;
    top: 12px;
    right: 12px;
    width: 36px;
    height: 36px;
    display: grid;
    place-items: center;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: rgba(255, 255, 255, 0.14);
    color: #fff;
    cursor: pointer;
  }
  .lightbox-close:hover {
    background: rgba(255, 255, 255, 0.28);
  }
</style>
