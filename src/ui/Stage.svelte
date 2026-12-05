<script lang="ts">
  import { watch } from '../core/controller';
  import { local, peers, session } from '../core/state';
  import Icon from './Icon.svelte';
  import VideoTile from './VideoTile.svelte';

  interface Tile {
    key: string;
    stream: MediaStream;
    label: string;
    mirror?: boolean;
    wide?: boolean;
    peerId?: string;
  }

  const here = $derived(Object.values($peers).filter((p) => p.channel === $session.channel));
  const available = $derived(here.filter((p) => p.state.screen && !p.watching));

  const tiles = $derived.by<Tile[]>(() => {
    const list: Tile[] = [];
    if ($local.screen) list.push({ key: 'local-screen', stream: $local.screen, label: 'Ваш экран', wide: true });
    if ($local.cam) list.push({ key: 'local-cam', stream: $local.cam, label: 'Вы', mirror: true });
    for (const p of here) {
      if (p.state.screen && p.watching && p.screen) {
        list.push({ key: `${p.id}:screen`, stream: p.screen, label: `${p.name} — экран`, wide: true, peerId: p.id });
      }
      if (p.state.camera && p.cam) {
        list.push({ key: `${p.id}:cam`, stream: p.cam, label: p.name, peerId: p.id });
      }
    }
    return list;
  });
  const hasTiles = $derived(tiles.length > 0);

  // Fullscreen is stage-level: one big "main" window plus a strip with every
  // other window (screen shares, cameras) visible at the same time. Clicking
  // a strip thumbnail promotes it to the main window.
  let root = $state<HTMLDivElement>();
  let activeKey = $state<string | null>(null);
  let stageFull = $state(false);
  let idle = $state(false);
  let timer: number | undefined;

  const activeTile = $derived(tiles.find((t) => t.key === activeKey) ?? null);
  const restTiles = $derived(tiles.filter((t) => t.key !== activeTile?.key));

  function wake(): void {
    idle = false;
    window.clearTimeout(timer);
    if (stageFull) timer = window.setTimeout(() => (idle = true), 2500);
  }

  function enterFullscreen(key: string): void {
    activeKey = key;
    if (document.fullscreenElement !== root) void root?.requestFullscreen?.();
  }

  function exitFullscreen(): void {
    if (document.fullscreenElement) void document.exitFullscreen();
  }

  function onFullscreenChange(): void {
    stageFull = document.fullscreenElement === root && !!root;
    wake();
  }

  $effect(() => {
    if (!stageFull) return;
    if (tiles.length === 0) {
      exitFullscreen();
    } else if (!activeTile) {
      const first = tiles.find((t) => t.wide) ?? tiles[0];
      if (first) activeKey = first.key;
    }
  });
</script>

<svelte:document onfullscreenchange={onFullscreenChange} />

<div class="stage" class:idle={stageFull && idle} bind:this={root} role="presentation" onmousemove={wake}>
  {#if stageFull && activeTile}
    <div class="fs-layout">
      <div class="fs-main">
        <VideoTile
          stream={activeTile.stream}
          label={activeTile.label}
          mirror={activeTile.mirror ?? false}
          peerId={activeTile.peerId ?? ''}
          bar
          idle={idle}
          onFullscreen={exitFullscreen}
        />
      </div>
      {#if restTiles.length > 0}
        <div class="fs-strip">
          {#each restTiles as t (t.key)}
            <button
              class="thumb"
              title={t.label}
              onclick={() => {
                activeKey = t.key;
                wake();
              }}
            >
              <VideoTile
                stream={t.stream}
                label={t.label}
                mirror={t.mirror ?? false}
                peerId={t.peerId ?? ''}
                frameless
              />
            </button>
          {/each}
        </div>
      {/if}
    </div>
  {:else}
    {#if available.length > 0}
      <div class="offers">
        {#each available as p (p.id)}
          <button class="btn" onclick={() => watch(p.id, true)}>
            <Icon name="eye" size={16} />{p.name} показывает экран
          </button>
        {/each}
      </div>
    {/if}

    {#if hasTiles}
      <div class="grid">
        {#each tiles as t (t.key)}
          <VideoTile
            stream={t.stream}
            label={t.label}
            mirror={t.mirror ?? false}
            wide={t.wide ?? false}
            peerId={t.peerId ?? ''}
            onFullscreen={() => enterFullscreen(t.key)}
          />
        {/each}
      </div>
    {:else}
      <div class="empty dim">Здесь появятся камеры и демонстрации экрана</div>
    {/if}
  {/if}
</div>

<style>
  .stage {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .stage:fullscreen {
    padding: 0;
    background: #000;
    overflow: hidden;
  }
  .stage.idle {
    cursor: none;
  }
  .offers {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
    gap: 12px;
    align-content: start;
  }
  .empty {
    flex: 1;
    display: grid;
    place-items: center;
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
</style>
