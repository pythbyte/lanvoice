<script lang="ts">
  import { watch } from '../core/controller';
  import { local, peers, session } from '../core/state';
  import Icon from './Icon.svelte';
  import VideoTile from './VideoTile.svelte';

  const here = $derived(Object.values($peers).filter((p) => p.channel === $session.channel));
  const available = $derived(here.filter((p) => p.state.screen && !p.watching));
  const hasTiles = $derived(
    $local.cam !== null ||
      $local.screen !== null ||
      here.some((p) => (p.state.camera && p.cam) || (p.state.screen && p.watching && p.screen))
  );
</script>

<div class="stage">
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
      {#if $local.screen}<VideoTile stream={$local.screen} label="Ваш экран" wide />{/if}
      {#if $local.cam}<VideoTile stream={$local.cam} label="Вы" mirror />{/if}
      {#each here as p (p.id)}
        {#if p.state.screen && p.watching && p.screen}
          <VideoTile stream={p.screen} label={`${p.name} — экран`} wide peerId={p.id} />
        {/if}
        {#if p.state.camera && p.cam}
          <VideoTile stream={p.cam} label={p.name} peerId={p.id} />
        {/if}
      {/each}
    </div>
  {:else}
    <div class="empty dim">Здесь появятся камеры и демонстрации экрана</div>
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
</style>
