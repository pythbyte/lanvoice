<script lang="ts">
  import { safeStickerImage } from '../core/safe';
  import Icon from './Icon.svelte';

  let { image, name }: { image: string; name: string } = $props();

  const src = $derived(safeStickerImage(image));
  let broken = $state(false);
  let open = $state(false);

  $effect(() => {
    void image;
    broken = false;
  });
</script>

<svelte:window onkeydown={(e) => { if (open && e.key === 'Escape') open = false; }} />

{#if src && !broken}
  <button
    class="sticker-btn"
    title={name}
    onclick={() => (open = true)}
  >
    <img class="sticker" {src} alt={name} loading="lazy" draggable="false" onerror={() => (broken = true)} />
  </button>
{:else}
  <span class="sticker-broken">
    <Icon name="sticker" size={18} />
    <span>{name || 'Стикер'}</span>
  </span>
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
    onkeydown={(e) => { if (e.key === 'Escape') open = false; }}
  >
    <img class="lightbox-img" {src} alt={name} />
    <span class="lightbox-caption">{name}</span>
    <button class="lightbox-close" title="Закрыть" onclick={() => (open = false)}>
      <Icon name="close" size={18} />
    </button>
  </div>
{/if}

<style>
  .sticker-btn {
    display: inline-block;
    padding: 0;
    border: 0;
    background: transparent;
    cursor: zoom-in;
    line-height: 0;
  }
  .sticker {
    max-width: 176px;
    max-height: 176px;
    width: auto;
    height: auto;
    object-fit: contain;
    /* Stickers are usually transparent PNG/WebP: a soft shadow keeps
     * light-on-transparent artwork readable on light themes, unlike the
     * black-box treatment photos get in ImageMessage. */
    filter: drop-shadow(0 2px 6px rgba(0, 0, 0, 0.22));
    transition: transform 0.12s;
  }
  .sticker-btn:hover .sticker {
    transform: scale(1.04);
  }
  .sticker-broken {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    border-radius: 8px;
    background: var(--bg-elev);
    border: 1px solid var(--border);
    color: var(--text-dim);
    font-size: 13px;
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
    max-width: 92vw;
    max-height: 88vh;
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
