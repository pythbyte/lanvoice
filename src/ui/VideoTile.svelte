<script lang="ts">
  import { setVolume } from '../core/controller';
  import { peers } from '../core/state';
  import Icon from './Icon.svelte';

  // Fullscreen itself is managed by Stage (one fullscreen container with a
  // main window and a strip). This component only reports intent:
  // - onFullscreen + no bar: normal grid tile, button/dblclick enter stage fullscreen
  // - bar: main window inside stage fullscreen, bottom bar with volume + exit
  // - frameless: strip thumbnail (parent button handles clicks)
  let {
    stream,
    label,
    mirror = false,
    wide = false,
    peerId = '',
    bar = false,
    idle = false,
    frameless = false,
    onFullscreen
  }: {
    stream: MediaStream;
    label: string;
    mirror?: boolean;
    wide?: boolean;
    peerId?: string;
    bar?: boolean;
    idle?: boolean;
    frameless?: boolean;
    onFullscreen?: () => void;
  } = $props();

  let el = $state<HTMLVideoElement>();

  const volume = $derived(peerId ? ($peers[peerId]?.volume ?? 1) : 1);

  $effect(() => {
    if (el && el.srcObject !== stream) el.srcObject = stream;
  });

  function onDblClick(): void {
    onFullscreen?.();
  }
</script>

<div
  class="tile"
  class:wide
  class:bar
  class:frameless
  class:idle={bar && idle}
  role="presentation"
  ondblclick={onDblClick}
>
  <video bind:this={el} autoplay playsinline muted class:mirror></video>
  <span class="label">{label}</span>

  {#if bar}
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
      <button class="exit" title="Выйти из полноэкранного режима" onclick={() => onFullscreen?.()}>
        <Icon name="fullscreen-exit" size={16} />Выйти
      </button>
    </div>
  {:else if onFullscreen && !frameless}
    <button
      class="fs-btn"
      title="Во весь экран"
      onclick={(e) => {
        e.stopPropagation();
        onFullscreen();
      }}
      ondblclick={(e) => e.stopPropagation()}
    >
      <Icon name="fullscreen" size={16} />
    </button>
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
  .tile.bar {
    aspect-ratio: auto;
    height: 100%;
    border: 0;
    border-radius: 0;
  }
  .tile.frameless {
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
    pointer-events: none;
  }
  .tile.bar .label {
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
