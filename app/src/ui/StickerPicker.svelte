<script lang="ts">
  import { onMount } from 'svelte';
  import type { StickerInfo, StickerPack } from '../core/bindings';
  import { localStickerPacks, loadLocalStickerPacks } from '../core/stickers';
  import { stickerPacks } from '../core/state';
  import Icon from './Icon.svelte';
  import { tr } from '../core/i18n';

  let {
    onSend,
    onEditPacks,
    disabled = false
  }: {
    onSend: (sticker: StickerInfo) => void;
    onEditPacks: () => void;
    disabled?: boolean;
  } = $props();

  onMount(() => {
    void loadLocalStickerPacks();
  });

  /** Published packs that are not also one of my local packs (those are
   * shown once, from the local list, so my own pack never appears twice). */
  const remotePacks = $derived.by(() => {
    const mine = new Set($localStickerPacks.map((p) => p.id));
    return $stickerPacks.filter((p) => !mine.has(p.id) && p.stickers.length > 0);
  });

  const hasAnyLocal = $derived($localStickerPacks.some((p) => p.stickers.length > 0));
</script>

{#snippet packGrid(pack: StickerPack | (typeof $localStickerPacks)[number])}
  <div class="sticker-grid">
    {#each pack.stickers as st (st.id)}
      <button
        class="sticker-cell"
        title={st.name}
        {disabled}
        onclick={() => onSend(st)}
      >
        <img src={st.image} alt={st.name} loading="lazy" draggable="false" />
      </button>
    {/each}
  </div>
{/snippet}

<div class="picker panel" role="dialog" aria-label={$tr('Стикеры')}>
  <div class="picker-head">
    <span class="picker-title">{$tr('Стикеры')}</span>
    <button class="btn small" onclick={onEditPacks}>
      <Icon name="pencil" size={13} />{$tr('Редактор паков')}
    </button>
  </div>

  <div class="picker-body">
    {#each $localStickerPacks as pack (pack.id)}
      {#if pack.stickers.length > 0}
        <div class="pack-name">{pack.name}</div>
        {@render packGrid(pack)}
      {/if}
    {/each}

    {#each remotePacks as pack (pack.id)}
      <div class="pack-name">
        {pack.name}<span class="dim owner"> · {pack.owner_name || $tr('участник')}</span>
      </div>
      {@render packGrid(pack)}
    {/each}

    {#if !hasAnyLocal && remotePacks.length === 0}
      <div class="empty dim">
        <div class="empty-title">{$tr('Стикерпаков пока нет')}</div>
        <div>{$tr('Создайте свой пак из картинок — после публикации его увидят все участники комнаты.')}</div>
        <button class="btn small primary" onclick={onEditPacks}>
          <Icon name="plus" size={13} />{$tr('Создать стикерпак')}
        </button>
      </div>
    {/if}
  </div>
</div>

<style>
  .picker {
    position: absolute;
    left: 8px;
    right: 8px;
    bottom: 66px;
    z-index: 35;
    display: flex;
    flex-direction: column;
    max-height: 340px;
    background: var(--bg-elev);
    border: 1px solid var(--border);
    border-radius: calc(var(--radius) + 2px);
    box-shadow: 0 14px 36px rgba(0, 0, 0, 0.45);
    overflow: hidden;
  }
  .picker-head {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 10px;
    border-bottom: 1px solid var(--border);
  }
  .picker-title {
    font-size: 13px;
    font-weight: 700;
  }
  .picker-body {
    overflow-y: auto;
    /* No stable gutter (see .win-scroll in theme.css): it would keep a
       phantom scrollbar strip on the right even when everything fits. */
    padding: 8px 10px 10px;
  }
  .pack-name {
    font-size: 12px;
    font-weight: 700;
    color: var(--text-dim);
    margin: 6px 0 4px;
  }
  .pack-name .owner {
    font-weight: 400;
  }
  .sticker-grid {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }
  .sticker-cell {
    width: 64px;
    height: 64px;
    padding: 4px;
    border: 0;
    border-radius: 8px;
    background: transparent;
    cursor: pointer;
    display: grid;
    place-items: center;
  }
  .sticker-cell img {
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
    pointer-events: none;
  }
  .sticker-cell:hover:not(:disabled) {
    background: var(--bg-hover);
  }
  .sticker-cell:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .empty {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 8px;
    font-size: 13px;
    padding: 6px 2px;
  }
  .empty-title {
    font-weight: 700;
    color: var(--text);
  }
</style>
