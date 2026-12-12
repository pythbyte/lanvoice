<script lang="ts">
  import { fade } from 'svelte/transition';
  import { ms } from './motion';
  import { untrack } from 'svelte';
  import {
    closeTile,
    ensureWindowPlacements,
    formatTileMeta,
    minimizeTile,
    normalizeAspectLockedWindows,
    setFocusKey,
    setWindowMinimized,
    stageLayout,
    stageTiles,
    stopWatchingTile,
    streamOffers,
    tileVolumeKey,
    watchOffer,
    type StageTile
  } from '../core/stage';
  import Icon from './Icon.svelte';
  import OfferCard from './OfferCard.svelte';
  import StageWindow from './StageWindow.svelte';
  import VideoTile from './VideoTile.svelte';

  // Tiles and offers come from core/stage (single source shared with the
  // chat strip); this component only lays them out: grid | free | focus.
  // Fullscreen (grid/focus only — free windows have no fullscreen entry)
  // reuses the focus layout.

  const layout = $derived($stageLayout);
  const mode = $derived(layout.mode);
  const snap = $derived(layout.snap);
  const tiles = $derived($stageTiles);
  const offers = $derived($streamOffers);

  // Rectangles of everything currently on the stage (tiles + offer cards),
  // for snap-mode collision avoidance between free windows.
  const visibleWindows = $derived.by(() => {
    const seen = new Set<string>();
    const out: { stableKey: string; win: (typeof layout.windows)[string] }[] = [];
    for (const k of [
      ...tiles.map((t) => t.stableKey),
      ...offers.map((o) => o.stableKey)
    ]) {
      if (seen.has(k)) continue;
      seen.add(k);
      const win = layout.windows[k];
      if (win) out.push({ stableKey: k, win });
    }
    return out;
  });

  let root = $state<HTMLDivElement>();
  let rootW = $state(0);
  let rootH = $state(0);
  let canvasW = $state(0);
  let canvasH = $state(0);
  let stageFull = $state(false);
  let idle = $state(false);
  let timer: number | undefined;

  // Give every visible key (live tile or offer card — same stable key) a
  // persisted rectangle. Runs in an effect, never during render; the
  // missing-check keeps it from looping on its own layout updates.
  $effect(() => {
    const inputs = [
      ...tiles.map((t) => ({ stableKey: t.stableKey, kind: t.kind })),
      ...offers.map((o) => ({ stableKey: o.stableKey, kind: o.kind }))
    ];
    const w = canvasW > 50 ? canvasW : Math.max(0, rootW - 32);
    const h = canvasH > 50 ? canvasH : Math.max(0, rootH - 32);
    if (w < 50 || h < 50) return;
    if (!inputs.some((i) => !(i.stableKey in layout.windows))) return;
    untrack(() => ensureWindowPlacements(inputs, w, h));
  });

  // Keep aspect-locked free windows at 16:9 when the canvas aspect changes
  // (OS window resize, cinema mode): their rects are canvas fractions, so
  // without this the stored heights silently stretch/compress. The store
  // read happens inside untrack so our own layout writes don't retrigger.
  $effect(() => {
    if (mode !== 'free' || canvasW <= 50 || canvasH <= 50) return;
    untrack(() => normalizeAspectLockedWindows(canvasW, canvasH));
  });

  function preferredTile(): StageTile | null {
    if (tiles.length === 0) return null;
    const byKey = layout.focusKey ? tiles.find((t) => t.stableKey === layout.focusKey) : undefined;
    if (byKey && !byKey.isLocal) return byKey;
    return (
      tiles.find((t) => !t.isLocal && t.kind === 'screen') ??
      tiles.find((t) => !t.isLocal) ??
      tiles[0] ??
      null
    );
  }

  const mainTile = $derived.by<StageTile | null>(() => {
    const p = preferredTile();
    if (stageFull) return p && !p.isLocal ? p : null;
    return p;
  });
  const restTiles = $derived(tiles.filter((t) => t.key !== mainTile?.key));

  function wake(): void {
    idle = false;
    window.clearTimeout(timer);
    if (stageFull) timer = window.setTimeout(() => (idle = true), 2500);
  }

  function enterFullscreen(tile: StageTile): void {
    // Own tiles (local screen/camera) never go fullscreen.
    if (tile.isLocal) return;
    setFocusKey(tile.stableKey);
    if (document.fullscreenElement !== root) void root?.requestFullscreen?.();
  }

  function exitFullscreen(): void {
    if (document.fullscreenElement) void document.exitFullscreen();
  }

  // Header minimize button: a collapsed live window (own tile, or a remote
  // tile subscribed elsewhere) expands again instead of re-minimizing.
  function onTileMinimizeButton(t: StageTile, minimized: boolean): void {
    if (minimized) setWindowMinimized(t.stableKey, false);
    else minimizeTile(t);
  }

  function onFullscreenChange(): void {
    stageFull = document.fullscreenElement === root && !!root;
    wake();
  }

  $effect(() => {
    if (!stageFull) return;
    if (tiles.length === 0 || !mainTile) exitFullscreen();
  });

</script>

<svelte:document onfullscreenchange={onFullscreenChange} />

{#snippet focusLayout()}
  <div class="fs-layout">
    {#if mainTile}
      <div class="fs-main">
        <VideoTile
          stream={mainTile.stream}
          label={mainTile.label}
          mirror={mainTile.mirror ?? false}
          peerId={mainTile.peerId}
          volumeKey={tileVolumeKey(mainTile)}
          bar={stageFull}
          fill={!stageFull}
          idle={idle}
          stats={mainTile.stats ?? null}
          preset={mainTile.preset ?? ''}
          viewers={mainTile.viewers ?? []}
          streamKind={mainTile.kind}
          onFullscreen={stageFull
            ? exitFullscreen
            : mainTile.peerId
              ? () => enterFullscreen(mainTile)
              : undefined}
          onMinimize={!stageFull && mainTile.peerId ? () => minimizeTile(mainTile) : undefined}
          onStopWatching={mainTile.peerId ? () => stopWatchingTile(mainTile) : undefined}
        />
      </div>
    {/if}
    {#if restTiles.length > 0 || offers.length > 0}
      <div class="fs-strip">
        {#each restTiles as t (t.key)}
          <button
            class="thumb"
            title={t.label}
            onclick={() => {
              if (t.isLocal) return;
              setFocusKey(t.stableKey);
              wake();
            }}
          >
            <VideoTile
              stream={t.stream}
              label={t.label}
              mirror={t.mirror ?? false}
              peerId={t.peerId}
              frameless
              streamKind={t.kind}
              stats={t.stats ?? null}
              preset={t.preset ?? ''}
              viewers={t.viewers ?? []}
              onStopWatching={t.peerId ? () => stopWatchingTile(t) : undefined}
            />
          </button>
        {/each}
        {#each offers as o (o.key)}
          <div class="thumb offer-thumb" title={o.label}>
            <OfferCard offer={o} compact />
          </div>
        {/each}
      </div>
    {/if}
  </div>
{/snippet}

<div
  class="stage"
  class:idle={stageFull && idle}
  class:mode-free={mode === 'free' && !stageFull}
  bind:this={root}
  bind:clientWidth={rootW}
  bind:clientHeight={rootH}
  role="presentation"
  onmousemove={wake}
>
  {#if stageFull}
    {@render focusLayout()}
  {:else if mode === 'focus' && mainTile}
    {@render focusLayout()}
  {:else if mode === 'free'}
    <div
      class="canvas"
      bind:clientWidth={canvasW}
      bind:clientHeight={canvasH}
      in:fade={{ duration: ms(240) }}
    >
      {#each tiles as t (t.key)}
        {@const win = layout.windows[t.stableKey]}
        {#if win}
          <StageWindow
            stableKey={t.stableKey}
            title={t.label}
            meta={formatTileMeta(t)}
            {win}
            stageW={canvasW}
            stageH={canvasH}
            {snap}
            peerId={t.peerId}
            volumeKey={tileVolumeKey(t)}
            streamKind={t.kind}
            siblings={visibleWindows.filter((w) => w.stableKey !== t.stableKey)}
            closeTitle={t.peerId ? 'Отписаться и закрыть окно' : 'Закрыть'}
            onClose={t.peerId ? () => closeTile(t) : undefined}
            onMinimize={() => onTileMinimizeButton(t, win.minimized)}
            onStopWatching={t.peerId ? () => stopWatchingTile(t) : undefined}
          >
            <VideoTile
              stream={t.stream}
              label={t.label}
              mirror={t.mirror ?? false}
              peerId={t.peerId}
              fill
              hideLabel
              hideMeta
              streamKind={t.kind}
              stats={t.stats ?? null}
              preset={t.preset ?? ''}
              viewers={t.viewers ?? []}
            />
          </StageWindow>
        {/if}
      {/each}
      {#each offers as o (o.key)}
        {@const win = layout.windows[o.stableKey]}
        {#if win}
          <StageWindow
            stableKey={o.stableKey}
            title={o.label}
            meta={o.preset ?? ''}
            {win}
            stageW={canvasW}
            stageH={canvasH}
            {snap}
            siblings={visibleWindows.filter((w) => w.stableKey !== o.stableKey)}
            closeTitle="Убрать карточку"
            onMinimize={() => setWindowMinimized(o.stableKey, !win.minimized)}
          >
            {#snippet actions()}
              <button class="btn small primary watch-btn" onclick={() => watchOffer(o)}>
                <Icon name="eye" size={14} />Смотреть
              </button>
            {/snippet}
            <OfferCard offer={o} fill />
          </StageWindow>
        {/if}
      {/each}
    </div>
  {:else}
    <div class="grid" in:fade={{ duration: ms(240) }}>
      {#each tiles as t (t.key)}
        <VideoTile
          stream={t.stream}
          label={t.label}
          mirror={t.mirror ?? false}
          wide={t.wide ?? false}
          peerId={t.peerId}
          volumeKey={tileVolumeKey(t)}
          streamKind={t.kind}
          stats={t.stats ?? null}
          preset={t.preset ?? ''}
          viewers={t.viewers ?? []}
          onFullscreen={t.peerId ? () => enterFullscreen(t) : undefined}
          onMinimize={t.peerId ? () => minimizeTile(t) : undefined}
          onStopWatching={t.peerId ? () => stopWatchingTile(t) : undefined}
        />
      {/each}
      {#each offers as o (o.key)}
        <OfferCard offer={o} />
      {/each}
    </div>
  {/if}
</div>

<style>
  .stage {
    position: relative;
    /* Own stacking context: free windows carry ever-growing z-indices
       (bring-to-front counter, pinned at 10000+) and must stay below app
       modals such as Settings (backdrop z-index 10) instead of painting
       over them. */
    z-index: 0;
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .stage.mode-free {
    overflow: hidden;
  }
  .stage:fullscreen {
    padding: 0;
    background: #000;
    overflow: hidden;
  }
  .stage.idle {
    cursor: none;
  }
  .canvas {
    position: relative;
    flex: 1;
    min-height: 0;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
    gap: 12px;
    align-content: start;
  }
  .fs-layout {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
  }
  .fs-main {
    flex: 1;
    min-height: 0;
  }
  .fs-strip {
    display: flex;
    gap: 8px;
    padding: 8px;
    overflow-x: auto;
    background: #000;
  }
  .thumb {
    flex: 0 0 auto;
    width: clamp(170px, 24vw, 280px);
    padding: 0;
    border: 2px solid var(--border);
    border-radius: 10px;
    overflow: hidden;
    background: #000;
    cursor: pointer;
  }
  .thumb:hover {
    border-color: var(--accent);
  }
  .offer-thumb {
    cursor: default;
    background: transparent;
  }
  .offer-thumb:hover {
    border-color: var(--border);
  }
  .watch-btn {
    flex: none;
    margin-right: 2px;
  }
</style>
