<script lang="ts">
  import { cubicIn } from 'svelte/easing';
  import { scale } from 'svelte/transition';
  import { ms } from './motion';
  import type { StreamKind } from '../core/stage';
  import Icon from './Icon.svelte';
  import { tr } from '../core/i18n';

  /**
   * Right-click menu for a live remote tile, shared by every stage mode
   * (free windows via StageWindow, grid/focus tiles via VideoTile):
   * stop watching this stream, plus a volume slider for screen shares.
   * Cameras have no audio of their own, so they get no volume control —
   * the person's microphone volume lives on their person menu, not here.
   */
  let {
    x,
    y,
    kind,
    volume,
    showVolume,
    onVolumeInput,
    onStopWatching,
    onClose
  }: {
    x: number;
    y: number;
    kind?: StreamKind;
    volume: number;
    showVolume: boolean;
    onVolumeInput: (value: number) => void;
    onStopWatching: () => void;
    onClose: () => void;
  } = $props();

  function onWindowPointerDown(e: PointerEvent): void {
    if (!(e.target as Element).closest?.('.tile-menu')) onClose();
  }

  function onWindowKeyDown(e: KeyboardEvent): void {
    if (e.key === 'Escape') onClose();
  }
</script>

<svelte:window onpointerdown={onWindowPointerDown} onkeydown={onWindowKeyDown} onblur={onClose} />

<div
  class="tile-menu panel"
  out:scale|global={{ start: 0.95, duration: ms(110), easing: cubicIn }}
  role="menu"
  tabindex="-1"
  style:left={`${x}px`}
  style:top={`${y}px`}
  onpointerdown={(e) => e.stopPropagation()}
  onclick={(e) => e.stopPropagation()}
  onkeydown={(e) => {
    if (e.key !== 'Escape') e.stopPropagation();
  }}
  oncontextmenu={(e) => e.preventDefault()}
>
  <button
    class="tile-menu-item"
    role="menuitem"
    onclick={() => {
      onStopWatching();
      onClose();
    }}
  >
    <Icon name="eye-off" size={15} />{kind === 'cam'
      ? $tr('Прекратить смотреть камеру')
      : $tr('Прекратить смотреть экран')}
  </button>
  {#if showVolume}
    <div class="tile-menu-vol">
      <div class="vrow">
        <Icon name={volume === 0 ? 'volume-off' : 'volume'} size={15} />
        <span>{$tr('Громкость экрана')}</span>
        <span class="dim pct">{Math.round(volume * 100)}%</span>
      </div>
      <input
        type="range"
        min="0"
        max="2"
        step="0.05"
        value={volume}
        oninput={(e) => onVolumeInput(Number(e.currentTarget.value))}
        ondblclick={() => onVolumeInput(1)}
      />
    </div>
  {/if}
</div>

<style>
  .tile-menu {
    position: fixed;
    z-index: 100000;
    width: 224px;
    padding: 6px;
    display: flex;
    flex-direction: column;
    gap: 2px;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.5);
  }
  .tile-menu-item {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 10px;
    border: 0;
    background: transparent;
    border-radius: 8px;
    cursor: pointer;
    text-align: left;
    color: var(--text);
    font-size: 13px;
  }
  .tile-menu-item:hover {
    background: var(--bg-hover);
  }
  .tile-menu-vol {
    padding: 8px 10px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .tile-menu-vol .vrow {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 13px;
  }
  .tile-menu-vol .pct {
    margin-left: auto;
  }
  .tile-menu-vol input {
    width: 100%;
    accent-color: var(--accent);
  }
</style>
