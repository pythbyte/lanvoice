<script lang="ts">
  import { setVolume } from '../core/controller';
  import { peers } from '../core/state';
  import Icon from './Icon.svelte';

  let {
    stream,
    label,
    mirror = false,
    wide = false,
    peerId = ''
  }: {
    stream: MediaStream;
    label: string;
    mirror?: boolean;
    wide?: boolean;
    peerId?: string;
  } = $props();

  let el = $state<HTMLVideoElement>();
  let tile = $state<HTMLDivElement>();
  let full = $state(false);
  let idle = $state(false);
  let timer: number | undefined;

  const volume = $derived(peerId ? ($peers[peerId]?.volume ?? 1) : 1);

  $effect(() => {
    if (el && el.srcObject !== stream) el.srcObject = stream;
  });

  function toggleFullscreen() {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void tile?.requestFullscreen?.();
  }

  function wake() {
    idle = false;
    window.clearTimeout(timer);
    if (full) timer = window.setTimeout(() => (idle = true), 2500);
  }

  function onFullscreenChange() {
    full = document.fullscreenElement === tile && !!tile;
    wake();
  }
</script>

<svelte:document onfullscreenchange={onFullscreenChange} />

<div
  class="tile"
  class:wide
  class:full
  class:idle={full && idle}
  bind:this={tile}
  role="presentation"
  ondblclick={toggleFullscreen}
  onmousemove={wake}
>
  <video bind:this={el} autoplay playsinline muted class:mirror></video>
  <span class="label">{label}</span>

  {#if !full}
    <button class="fs-btn" title="Во весь экран" onclick={toggleFullscreen} ondblclick={(e) => e.stopPropagation()}>
      <Icon name="fullscreen" size={16} />
    </button>
  {:else}
    <div class="fsbar" role="presentation" ondblclick={(e) => e.stopPropagation()}>
      <span class="fs-label">{label}</span>
      {#if peerId}
        <label class="vol">
          <Icon name={volume === 0 ? 'volume-off' : 'volume'} size={16} />
          <input
            type="range"
            min="0"
            max="2"
            step="0.05"
            value={volume}
            oninput={(e) => setVolume(peerId, Number(e.currentTarget.value))}
          />
          <span>{Math.round(volume * 100)}%</span>
        </label>
      {/if}
      <button class="exit" title="Выйти из полноэкранного режима" onclick={toggleFullscreen}>
        <Icon name="fullscreen-exit" size={16} />Выйти
      </button>
    </div>
  {/if}
</div>

<style>
  .tile {
    position: relative;
    background: #000;
    border-radius: var(--radius);
    overflow: hidden;
    aspect-ratio: 16 / 9;
    border: 1px solid var(--border);
  }
  .tile.wide {
    grid-column: span 2;
  }
  .tile:fullscreen {
    aspect-ratio: auto;
    border: 0;
    border-radius: 0;
  }
  .tile.idle {
    cursor: none;
  }
  video {
    width: 100%;
    height: 100%;
    object-fit: contain;
    display: block;
  }
  video.mirror {
    transform: scaleX(-1);
  }
  .label {
    position: absolute;
    left: 8px;
    bottom: 8px;
    padding: 3px 8px;
    border-radius: 6px;
    background: rgba(0, 0, 0, 0.6);
    color: #fff;
    font-size: 12px;
  }
  .tile.full .label {
    display: none;
  }
  .fs-btn {
    position: absolute;
    top: 8px;
    right: 8px;
    display: grid;
    place-items: center;
    width: 30px;
    height: 30px;
    padding: 0;
    border: 0;
    border-radius: 8px;
    background: rgba(0, 0, 0, 0.6);
    color: #fff;
    cursor: pointer;
    opacity: 0;
    transition: opacity 0.12s;
  }
  .tile:hover .fs-btn {
    opacity: 1;
  }
  .fsbar {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    display: flex;
    align-items: center;
    gap: 18px;
    padding: 16px 24px;
    background: linear-gradient(transparent, rgba(0, 0, 0, 0.75));
    color: #fff;
    transition: opacity 0.2s;
  }
  .tile.idle .fsbar {
    opacity: 0;
    pointer-events: none;
  }
  .fs-label {
    font-weight: 600;
    margin-right: auto;
  }
  .vol {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .vol input {
    width: 140px;
    accent-color: var(--accent);
  }
  .exit {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 8px 14px;
    border: 1px solid rgba(255, 255, 255, 0.35);
    border-radius: var(--radius);
    background: rgba(0, 0, 0, 0.45);
    color: #fff;
    cursor: pointer;
  }
  .exit:hover {
    border-color: var(--accent);
  }
</style>
