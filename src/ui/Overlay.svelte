<script lang="ts">
  import { onMount } from 'svelte';
  import { emitTo, listen } from '@tauri-apps/api/event';
  import { getCurrentWindow } from '@tauri-apps/api/window';
  import type { OverlayParticipant, OverlaySnapshot } from '../core/overlay';
  import Avatar from './Avatar.svelte';
  import Icon from './Icon.svelte';

  // Rendered in the separate always-on-top `overlay` window (see
  // core/overlay.ts for the sync protocol and src-tauri/src/overlay.rs for
  // window placement). Avatar/status only: a MediaStream from the main
  // window cannot be shown here. The page background must stay transparent
  // so only this card floats over the game.
  let participants = $state<OverlayParticipant[]>([]);
  let opacity = $state(0.92);
  let clickThrough = $state(true);

  onMount(() => {
    document.documentElement.style.background = 'transparent';
    document.body.style.background = 'transparent';
    const unlisten = listen<OverlaySnapshot>('overlay-state', (e) => {
      const s = e.payload;
      document.documentElement.dataset.theme = s.theme;
      opacity = s.opacity;
      clickThrough = s.clickThrough;
      const prev = new Map(participants.map((p) => [p.key, p]));
      participants = s.participants.map((p) => ({
        ...p,
        // Delta protocol: a missing avatar means "unchanged".
        avatar: p.avatar === undefined ? (prev.get(p.key)?.avatar ?? null) : p.avatar
      }));
    });
    // Ask the main window for a full snapshot (it also resends on a timer
    // to cover the startup race where this listener is not up yet).
    void emitTo('main', 'overlay-ready', null).catch(() => undefined);
    return () => {
      void unlisten.then((f) => f()).catch(() => undefined);
    };
  });

  function onDragHandle(e: MouseEvent): void {
    if (clickThrough || e.button !== 0) return;
    void getCurrentWindow()
      .startDragging()
      .catch(() => undefined);
  }
</script>

<!-- `opacity` from the snapshot drives the card BACKGROUND alpha only
     (scaled to the 88% the design had before the slider existed) — applying
     it as element opacity would fade the text/avatars along with the card. -->
<div class="overlay" style={`--overlay-bg-alpha: ${Math.round(opacity * 88)}%`}>
  {#if !clickThrough}
    <div
      class="handle"
      title="Перетащить оверлей"
      role="presentation"
      onmousedown={onDragHandle}
    >
      <Icon name="move" size={14} />
      <span>LanVoice</span>
    </div>
  {/if}
  <div class="list">
    {#each participants as p (p.key)}
      <div class="row">
        <Avatar name={p.name} src={p.avatar ?? null} size={40} speaking={p.speaking} />
        <span class="name">{p.name}</span>
        <span class="badges">
          {#if p.screen}<span title="Трансляция экрана"><Icon name="monitor" size={16} /></span>{/if}
          {#if p.camera}<span title="Камера"><Icon name="camera" size={16} /></span>{/if}
          {#if p.localMuted}
            <span class="bad" title="Заглушён вами"><Icon name="volume-off" size={16} /></span>
          {:else if p.deafened}
            <span class="bad" title="Без звука"><Icon name="headphones-off" size={16} /></span>
          {:else if p.serverMuted}
            <span class="bad" title="Замучен администратором"><Icon name="mic-off" size={16} /></span>
          {:else if p.muted}
            <span class="bad" title="Микрофон выключен"><Icon name="mic-off" size={16} /></span>
          {/if}
        </span>
      </div>
    {/each}
    {#if participants.length === 0}
      <div class="row empty">LanVoice</div>
    {/if}
  </div>
</div>

<style>
  /* Both windows share one CSS bundle and :global() is unscoped, so this
     rule must stay gated on the `overlay-window` class main.ts adds to
     <html> ONLY in the overlay window. Ungated, `background: transparent
     !important` also matched the main window and wiped every per-theme
     body pattern in theme.css (`:root[data-theme='…'] body`), leaving a
     flat canvas colour behind the stage / connect screen. */
  :global(html.overlay-window),
  :global(html.overlay-window body),
  :global(html.overlay-window #app) {
    background: transparent !important;
  }
  .overlay {
    height: 100%;
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 8px;
    border-radius: 14px;
    border: 1px solid var(--border);
    background: color-mix(in srgb, var(--bg-elev) var(--overlay-bg-alpha, 81%), transparent);
    backdrop-filter: blur(10px);
    color: var(--text);
    font-family: var(--font);
    overflow: hidden;
    user-select: none;
  }
  .handle {
    height: 26px;
    flex: none;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 0 6px;
    border-radius: 8px;
    background: var(--bg-input);
    color: var(--text-dim);
    font-size: 12px;
    cursor: grab;
  }
  .handle:active {
    cursor: grabbing;
  }
  .list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    overflow: hidden;
  }
  /* Row height/gap must match ROW_H/ROW_GAP in core/overlay.ts — the Rust
     window is sized from those constants. */
  .row {
    height: 52px;
    flex: none;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 0 8px;
    border-radius: 10px;
    background: color-mix(in srgb, var(--bg) 55%, transparent);
    /* No speaking background on the row: the whole window lighting up
       read as the overlay itself flashing. The speaking indicator is the
       ring Avatar.svelte draws around the avatar only. */
  }
  .row.empty {
    justify-content: center;
    color: var(--text-dim);
    font-size: 13px;
  }
  .name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 14px;
    font-weight: 600;
  }
  .badges {
    flex: none;
    display: flex;
    align-items: center;
    gap: 6px;
    color: var(--text-dim);
  }
  .badges .bad {
    color: var(--danger);
    display: inline-flex;
  }
  .badges > span {
    display: inline-flex;
  }
</style>
