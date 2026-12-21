<script lang="ts">
  import { onMount } from 'svelte';
  import { emitTo, listen } from '@tauri-apps/api/event';
  import { getCurrentWindow } from '@tauri-apps/api/window';
  import type { OverlayParticipant, OverlaySnapshot } from '../core/overlay';
  import Avatar from './Avatar.svelte';
  import Icon from './Icon.svelte';
  import { setLocale, tr } from '../core/i18n';

  // Rendered in the separate always-on-top `overlay` window (see
  // core/overlay.ts for the sync protocol and src-tauri/src/overlay.rs for
  // window placement). Avatar/status only: a MediaStream from the main
  // window cannot be shown here. The page background must stay transparent
  // so only this card floats over the game.
  let participants = $state<OverlayParticipant[]>([]);
  let opacity = $state(0.92);
  let clickThrough = $state(true);
  let alwaysVisible = $state(false);
  // Animated visibility of the card: the main window shows/hides the
  // OS window itself (only while someone speaks, plus a hold), this
  // flag fades/slides the card in on top of that. Interactive mode
  // and the "always display" setting ignore it (always fully shown so
  // the drag handle stays usable / the user asked for a permanent
  // overlay).
  let shown = $state(false);
  const anySpeaking = $derived(participants.some((p) => p.speaking));
  $effect(() => {
    if (anySpeaking) {
      // Double rAF: the OS window may have just been shown with the
      // card already in its final state — starting the transition a
      // frame later (from the un-shown class) lets it actually play.
      let raf2 = 0;
      const raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => {
          shown = true;
        });
      });
      return () => {
        cancelAnimationFrame(raf1);
        cancelAnimationFrame(raf2);
      };
    }
    const t = window.setTimeout(() => {
      shown = false;
    }, 180);
    return () => window.clearTimeout(t);
  });

  onMount(() => {
    document.documentElement.style.background = 'transparent';
    document.body.style.background = 'transparent';
    const unlisten = listen<OverlaySnapshot>('overlay-state', (e) => {
      const s = e.payload;
      document.documentElement.dataset.theme = s.theme;
      setLocale(s.language);
      // Experimental custom UI font, resolved on the main-window side
      // (see OverlaySnapshot.font); null = theme default.
      if (s.font) {
        document.documentElement.style.setProperty(
          '--font',
          `${JSON.stringify(s.font)}, system-ui, sans-serif`
        );
      } else {
        document.documentElement.style.removeProperty('--font');
      }
      opacity = s.opacity;
      clickThrough = s.clickThrough;
      alwaysVisible = s.alwaysVisible;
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
<div
  class="overlay"
  class:shown={!clickThrough || alwaysVisible || shown}
  style={`--overlay-bg-alpha: ${Math.round(opacity * 88)}%`}
>
  {#if !clickThrough}
    <div
      class="handle"
      title={$tr('Перетащить оверлей')}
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
        <Avatar name={p.name} src={p.avatar ?? null} size={20} speaking={p.speaking} />
        <span class="name">{p.name}</span>
        <span class="badges">
          {#if p.screen}<span title={$tr('Трансляция экрана')}><Icon name="monitor" size={13} /></span>{/if}
          {#if p.camera}<span title={$tr('Камера')}><Icon name="camera" size={13} /></span>{/if}
          {#if p.localMuted}
            <span class="bad" title={$tr('Заглушён вами')}><Icon name="volume-off" size={13} /></span>
          {:else if p.deafened}
            <span class="bad" title={$tr('Без звука')}><Icon name="headphones-off" size={13} /></span>
          {:else if p.serverMuted}
            <span class="bad" title={$tr('Замучен администратором')}><Icon name="mic-off" size={13} /></span>
          {:else if p.muted}
            <span class="bad" title={$tr('Микрофон выключен')}><Icon name="mic-off" size={13} /></span>
          {/if}
        </span>
        <!-- For remote peers the ping column is always rendered (empty
             when there is no stats sample yet): reserving its width keeps
             the name from jumping wider/narrower as stats come and go.
             The self row is the exception: self pingMs is always null
             (buildParticipants in core/overlay.ts has no stats sample
             for it), so reserving the column would leave dead space
             where everyone else's ping is. Rendering nothing there
             lets the badges (camera/screen/mute) slide to the right
             edge, into the ping spot. -->
        {#if !p.isSelf}
          <span
            class="ping"
            class:ok={p.pingMs !== null && p.pingMs <= 80}
            class:warn={p.pingMs !== null && p.pingMs > 80 && p.pingMs <= 150}
            class:bad={p.pingMs !== null && p.pingMs > 150}
            title={p.pingMs !== null ? $tr('Пинг') : undefined}
          >
            {#if p.pingMs !== null}
              {p.pingMs}<small>{$tr('мс')}</small>
            {/if}
          </span>
        {/if}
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
    gap: 2px;
    padding: 4px;
    border-radius: 10px;
    border: 1px solid color-mix(in srgb, var(--border) 70%, transparent);
    background: color-mix(in srgb, var(--bg-elev) var(--overlay-bg-alpha, 81%), transparent);
    backdrop-filter: blur(12px);
    color: var(--text);
    font-family: var(--font);
    overflow: hidden;
    user-select: none;
    /* Speaking-only appearance: fade/slide in when the card gains
       .shown (someone started talking), reverse when they stop. The
       OS window is hidden by the main side shortly after, by which
       time this card is already transparent, so the hide doesn't pop.
       pointer-events:none while hidden keeps an invisible interactive
       card from being a dead spot, as far as the webview knows. */
    opacity: 0;
    transform: translateY(-6px) scale(0.98);
    pointer-events: none;
    transition:
      opacity 0.22s ease,
      transform 0.24s var(--ease-out);
  }
  .overlay.shown {
    opacity: 1;
    transform: none;
    pointer-events: auto;
  }
  @media (prefers-reduced-motion: reduce) {
    .overlay {
      transition: none;
    }
  }
  .handle {
    height: 18px;
    flex: none;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 0 6px;
    border-radius: 6px;
    background: var(--bg-input);
    color: var(--text-dim);
    font-size: 10px;
    cursor: grab;
  }
  .handle:active {
    cursor: grabbing;
  }
  .list {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-height: 0;
    gap: 2px;
    /* `safe center`: rows stay vertically centered if the OS window
       ever ends up taller than the rows need (e.g. a minimum window
       size) instead of pooling the spare height below the list —
       which made the bottom padding visibly larger than the top
       with a single participant. `safe` falls back to start when
       the rows overflow the MAX_H-capped window, keeping the first
       rows (self) visible as before. */
    justify-content: safe center;
    /* Breathing room for the speaking ring's pulse halo (8px spread
       around the avatar, only 5px of slack inside a 30px row):
       without it overflow:hidden clips the halo on the first/last row.
       The block padding is counted in PAD in core/overlay.ts. */
    padding: 4px;
    overflow: hidden;
  }
  /* Row height/gap must match ROW_H/ROW_GAP in core/overlay.ts — the Rust
     window is sized from those constants. */
  .row {
    height: 30px;
    flex: none;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 0 6px 0 4px;
    border-radius: 7px;
    background: transparent;
    /* No speaking background on the row: the whole window lighting up
       read as the overlay itself flashing. The speaking indicator is the
       ring Avatar.svelte draws around the avatar only. */
    animation: lv-rise-in 0.26s var(--ease-out) backwards;
  }
  .row.empty {
    justify-content: center;
    color: var(--text-dim);
    font-size: 12px;
  }
  .name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12px;
    font-weight: 600;
  }
  .badges {
    flex: none;
    display: flex;
    align-items: center;
    gap: 4px;
    color: var(--text-dim);
  }
  .badges .bad {
    color: var(--danger);
    display: inline-flex;
  }
  .badges > span {
    display: inline-flex;
  }
  .ping {
    flex: none;
    min-width: 30px;
    text-align: right;
    font-size: 10px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    transition: color 0.3s ease;
  }
  .ping small {
    margin-left: 2px;
    font-size: 10px;
    font-weight: 500;
    opacity: 0.7;
  }
  .ping.ok {
    color: var(--ok);
  }
  .ping.warn {
    color: #e0a400;
  }
  .ping.bad {
    color: var(--danger);
  }
</style>
