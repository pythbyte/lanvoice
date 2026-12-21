<script lang="ts">
  import { setScreenVolume, setVolume } from '../core/controller';
  import { formatTileMeta, type StreamKind, type TileStats, type TileViewer } from '../core/stage';
  import { peers, presentedFps } from '../core/state';
  import Avatar from './Avatar.svelte';
  import Icon from './Icon.svelte';
  import TileContextMenu from './TileContextMenu.svelte';
  import { tr } from '../core/i18n';

  // Fullscreen itself is managed by Stage (one fullscreen container with a
  // main window and a strip). This component only reports intent:
  // - onFullscreen + no bar: normal grid tile, button/dblclick enter stage fullscreen
  // - bar: main window inside stage fullscreen, bottom bar with volume + exit
  // - frameless: strip thumbnail (parent button handles clicks)
  // - fill: stretch to the parent (free window / focus main), no own aspect
  export type { TileStats };

  let {
    stream,
    label,
    mirror = false,
    wide = false,
    peerId = '',
    volumeKey = '',
    bar = false,
    idle = false,
    frameless = false,
    fill = false,
    hideLabel = false,
    hideMeta = false,
    stats = null,
    preset = '',
    fpsKey = '',
    viewers = [],
    streamKind,
    onFullscreen,
    onMinimize,
    onStopWatching
  }: {
    stream: MediaStream;
    label: string;
    mirror?: boolean;
    wide?: boolean;
    peerId?: string;
    /** Engine gain key; defaults to peerId. Screen tiles pass `${peerId}:screen`. */
    volumeKey?: string;
    bar?: boolean;
    idle?: boolean;
    frameless?: boolean;
    fill?: boolean;
    hideLabel?: boolean;
    hideMeta?: boolean;
    stats?: TileStats | null;
    preset?: string;
    fpsKey?: string;
    /** Own-broadcast tile only: who is watching right now, shown as a tiny
     * overlapping avatar stack in the top-right corner. */
    viewers?: TileViewer[];
    streamKind?: StreamKind;
    onFullscreen?: () => void;
    /** Remote tiles in grid/focus: minimize = unsubscribe (see core/stage). */
    onMinimize?: () => void;
    /** Enables the right-click menu (stop watching). Not passed in free
     * mode, where StageWindow owns the menu for the whole window. */
    onStopWatching?: () => void;
  } = $props();

  let el = $state<HTMLVideoElement>();

  const volKey = $derived(volumeKey || peerId);
  const isScreenVol = $derived(!!peerId && volKey === `${peerId}:screen`);
  const volume = $derived(
    peerId ? (isScreenVol ? ($peers[peerId]?.screenVolume ?? 1) : ($peers[peerId]?.volume ?? 1)) : 1
  );

  function onVolumeInput(value: number): void {
    if (!peerId) return;
    if (isScreenVol) setScreenVolume(peerId, value);
    else setVolume(peerId, value);
  }

  function onPip(): void {
    const v = el as (HTMLVideoElement & { requestPictureInPicture?: () => Promise<void> }) | undefined;
    void v?.requestPictureInPicture?.().catch(() => undefined);
  }

  // Right-click menu (grid/focus modes; free mode is handled by StageWindow).
  let menuPos = $state<{ x: number; y: number } | null>(null);

  function onContextMenu(e: MouseEvent): void {
    if (!peerId || !onStopWatching) return;
    e.preventDefault();
    e.stopPropagation();
    const menuW = 224;
    const menuH = streamKind === 'cam' ? 52 : 116;
    menuPos = {
      x: Math.min(Math.max(8, e.clientX), Math.max(8, window.innerWidth - menuW - 8)),
      y: Math.min(Math.max(8, e.clientY), Math.max(8, window.innerHeight - menuH - 8))
    };
  }

  const meta = $derived(formatTileMeta({ stats, preset }));

  // Very small viewer thumbnails on our own broadcast: at most 5 avatars,
  // the rest collapse into a "+N" chip; names live in the tooltip.
  const VIEWER_MAX = 5;
  const shownViewers = $derived(viewers.slice(0, VIEWER_MAX));
  const extraViewers = $derived(Math.max(0, viewers.length - VIEWER_MAX));
  const viewersTitle = $derived(
    viewers.length ? $tr('Смотрят: {names}', { names: viewers.map((v) => v.name).join(', ') }) : ''
  );

  $effect(() => {
    if (el && el.srcObject !== stream) el.srcObject = stream;
  });

  // Keep the sampler stable when the stage rebuilds its tile objects.
  const sampleKey = $derived(fpsKey);

  // Frame callbacks follow the video element across srcObject changes.
  $effect(() => {
    const video = el;
    const key = sampleKey;
    if (!video || !key || !('requestVideoFrameCallback' in video)) return;
    let frames: number | null = null;
    let handle = 0;
    let last: { frames: number; at: number } | null = null;
    const onFrame = (_now: number, info: VideoFrameCallbackMetadata) => {
      frames = info.presentedFrames;
      handle = video.requestVideoFrameCallback(onFrame);
    };
    const publish = (fps: number | null) => {
      const all = presentedFps.get();
      if (fps === null) {
        if (!(key in all)) return;
        const { [key]: _gone, ...rest } = all;
        presentedFps.set(rest);
      } else if (all[key] !== fps) {
        presentedFps.set({ ...all, [key]: fps });
      }
    };
    handle = video.requestVideoFrameCallback(onFrame);
    const timer = window.setInterval(() => {
      const at = performance.now();
      if (document.hidden || video.clientHeight === 0 || frames === null) {
        last = null;
        publish(null);
        return;
      }
      if (last && frames >= last.frames) {
        publish(Math.round(((frames - last.frames) * 1000) / (at - last.at)));
      }
      last = { frames, at };
    }, 1000);
    return () => {
      window.clearInterval(timer);
      video.cancelVideoFrameCallback(handle);
      publish(null);
    };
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
  class:fill
  class:idle={bar && idle}
  role="presentation"
  ondblclick={onDblClick}
  oncontextmenu={onContextMenu}
>
  <video bind:this={el} autoplay playsinline muted class:mirror></video>
  {#if !hideLabel}
    <span class="label">{label}</span>
  {/if}
  {#if meta && !frameless && !hideMeta}
    <span class="meta" class:bar-meta={bar}>{meta}</span>
  {/if}
  {#if viewers.length > 0 && !frameless}
    <span class="viewers" title={viewersTitle} aria-label={viewersTitle} role="img">
      {#each shownViewers as v (v.id)}
        <span class="vthumb" title={v.name}>
          <Avatar name={v.name} src={v.avatar} size={18} speaking={v.speaking} />
        </span>
      {/each}
      {#if extraViewers > 0}
        <span class="vmore" title={viewersTitle}>+{extraViewers}</span>
      {/if}
    </span>
  {/if}

  {#if bar}
    <div class="fsbar" role="presentation" ondblclick={(e) => e.stopPropagation()}>
      <span class="fs-label">{label}{meta ? ` · ${meta}` : ''}</span>
      {#if peerId && streamKind !== 'cam'}
        <label class="vol">
          <Icon name={volume === 0 ? 'volume-off' : 'volume'} size={16} />
          <input
            type="range"
            min="0"
            max="2"
            step="0.05"
            value={volume}
            oninput={(e) => onVolumeInput(Number(e.currentTarget.value))}
          />
          <span>{Math.round(volume * 100)}%</span>
        </label>
      {/if}
      <button class="exit" title={$tr('Картинка в картинке')} onclick={onPip}>
        <Icon name="pip" size={16} />
      </button>
      <button class="exit" title={$tr('Выйти из полноэкранного режима')} onclick={() => onFullscreen?.()}>
        <Icon name="fullscreen-exit" size={16} />{$tr('Выйти')}
      </button>
    </div>
  {:else if onMinimize && !frameless}
    <button
      class="fs-btn min-btn"
      title={$tr('Свернуть (отписаться от потока)')}
      onclick={(e) => {
        e.stopPropagation();
        onMinimize();
      }}
      ondblclick={(e) => e.stopPropagation()}
    >
      <Icon name="eye-off" size={16} />
    </button>
    {#if onFullscreen}
      <button
        class="fs-btn"
        title={$tr('Во весь экран')}
        onclick={(e) => {
          e.stopPropagation();
          onFullscreen();
        }}
        ondblclick={(e) => e.stopPropagation()}
      >
        <Icon name="fullscreen" size={16} />
      </button>
    {/if}
  {:else if onFullscreen && !frameless}
    <button
      class="fs-btn"
      title={$tr('Во весь экран')}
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

{#if menuPos && peerId && onStopWatching}
  <TileContextMenu
    x={menuPos.x}
    y={menuPos.y}
    kind={streamKind}
    {volume}
    showVolume={streamKind !== 'cam'}
    {onVolumeInput}
    {onStopWatching}
    onClose={() => (menuPos = null)}
  />
{/if}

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
  .tile.fill {
    aspect-ratio: auto;
    height: 100%;
    width: 100%;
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
    /* Keep the video out of the DirectComposition hardware overlay plane:
     * WebView2 promotes plain <video> to a separate overlay visual, which
     * GDI-style screen captures (screenshots, BitBlt/PrintWindow tools)
     * don't composite — the shot then shows the page surface underneath
     * (in fullscreen: the last windowed frame, ControlBar button and all)
     * instead of the stream. opacity < 1 makes the layer non-opaque, so
     * Chromium renders the video into the normal compositor surface where
     * every capture path sees it. The 1% black blend is invisible. */
    opacity: 0.99;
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
  .meta {
    position: absolute;
    right: 8px;
    bottom: 8px;
    padding: 2px 6px;
    border-radius: 5px;
    background: rgba(0, 0, 0, 0.6);
    color: #fff;
    font-size: 11px;
    pointer-events: none;
  }
  .meta.bar-meta {
    display: none;
  }
  .viewers {
    position: absolute;
    top: 6px;
    right: 6px;
    display: flex;
    align-items: center;
    /* The top-right corner also hosts the hover fullscreen button on
     * remote tiles, but viewers are only passed for our own broadcast,
     * which has no such button — no overlap in practice. */
  }
  .viewers .vthumb {
    display: inline-grid;
    place-items: center;
    border-radius: 50%;
    box-shadow: 0 0 0 2px rgba(0, 0, 0, 0.55);
  }
  .viewers .vthumb:not(:first-child),
  .viewers .vmore {
    margin-left: -6px;
  }
  .vmore {
    width: 18px;
    height: 18px;
    display: grid;
    place-items: center;
    border-radius: 50%;
    background: rgba(0, 0, 0, 0.65);
    color: #fff;
    font-size: 10px;
    font-weight: 600;
    box-shadow: 0 0 0 2px rgba(0, 0, 0, 0.55);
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
  .fs-btn.min-btn {
    right: auto;
    left: 8px;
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
  .fs-btn {
    transform: scale(0.85);
    transition:
      opacity 0.16s ease,
      transform 0.22s var(--ease-spring),
      background-color 0.15s ease;
  }
  .tile:hover .fs-btn {
    transform: scale(1);
  }
  .fs-btn:hover {
    background: rgba(0, 0, 0, 0.82);
  }
  .fsbar {
    transition:
      opacity 0.25s ease,
      transform 0.3s var(--ease-out);
  }
  .tile.idle .fsbar {
    transform: translateY(12px);
  }
  .exit {
    transition:
      border-color 0.15s ease,
      background-color 0.15s ease,
      transform 0.15s var(--ease-out);
  }
  .exit:active {
    transform: scale(0.96);
  }
</style>
