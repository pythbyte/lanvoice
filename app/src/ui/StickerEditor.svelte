<script lang="ts">
  import { onMount } from 'svelte';
  import { cubicIn } from 'svelte/easing';
  import { fade, scale } from 'svelte/transition';
  import type { StickerInfo } from '../core/bindings';
  import { publishStickerPack, unpublishStickerPack } from '../core/controller';
  import { session as sessionStore } from '../core/state';
  import {
    addCaptionToSticker,
    addStickersToPack,
    createLocalPack,
    deleteLocalPack,
    fileToSticker,
    isPackPublished,
    localStickerPacks,
    loadLocalStickerPacks,
    markPackPublished,
    markPackUnpublished,
    moveStickerInPack,
    packSignature,
    removeStickerFromPack,
    renameLocalPack,
    renameStickerInPack,
    replaceStickerInPack,
    MAX_LOCAL_STICKERS,
    type LocalStickerPack
  } from '../core/stickers';
  import Icon from './Icon.svelte';
  import DialogCloseButton from './DialogCloseButton.svelte';
  import { ms } from './motion';
  import { tr } from '../core/i18n';

  let { onClose }: { onClose: () => void } = $props();

  let selectedId = $state<string | null>(null);
  let newPackName = $state('');
  let square = $state(false);
  let busy = $state(false);
  let note = $state('');
  let dragOver = $state(false);
  let fileInput = $state<HTMLInputElement>();
  let confirmDelete = $state(false);
  let captionFor = $state<string | null>(null);
  let captionText = $state('');
  let captionPos = $state<'top' | 'bottom'>('bottom');
  let captionColor = $state('#ffffff');

  const online = $derived($sessionStore.status === 'online');
  const selectedPack = $derived<LocalStickerPack | null>(
    $localStickerPacks.find((p) => p.id === selectedId) ?? $localStickerPacks[0] ?? null
  );
  const published = $derived(selectedPack ? isPackPublished(selectedPack) : false);
  const everPublished = $derived(!!selectedPack?.publishedSignature);

  onMount(() => {
    void loadLocalStickerPacks().then(() => {
      selectedId = $localStickerPacks[0]?.id ?? null;
    });
  });

  function selectPack(id: string): void {
    selectedId = id;
    confirmDelete = false;
    captionFor = null;
    note = '';
  }

  function createPack(): void {
    const pack = createLocalPack(newPackName);
    newPackName = '';
    selectedId = pack.id;
    confirmDelete = false;
    captionFor = null;
    note = $tr('Пак создан. Добавляйте картинки — они сожмутся до размера стикера автоматически.');
  }

  async function removePack(): Promise<void> {
    const pack = selectedPack;
    if (!pack || busy) return;
    busy = true;
    // A published copy lives on the server too; take it down with the pack
    // (when online — offline, it stays visible to the room until removed).
    if (pack.publishedSignature && online) {
      await unpublishStickerPack(pack.id);
    }
    deleteLocalPack(pack.id);
    selectedId = null;
    confirmDelete = false;
    captionFor = null;
    note = $tr('Пак удалён.');
    busy = false;
  }

  async function addFiles(files: File[] | FileList): Promise<void> {
    const pack = selectedPack;
    if (!pack || busy) return;
    const images = [...files].filter((f) => f.type.startsWith('image/'));
    if (!images.length) return;
    const room = MAX_LOCAL_STICKERS - pack.stickers.length;
    if (room <= 0) {
      note = $tr('В паке уже максимум {MAX_LOCAL_STICKERS} стикеров.', { MAX_LOCAL_STICKERS });
      return;
    }
    busy = true;
    note = '';
    const stickers: StickerInfo[] = [];
    let skipped = 0;
    let flattened = 0;
    for (const file of images.slice(0, room)) {
      const st = await fileToSticker(file, { square });
      if (st) {
        stickers.push(st);
        if (file.type === 'image/gif' && !st.image.startsWith('data:image/gif')) flattened += 1;
      } else skipped += 1;
    }
    if (stickers.length) addStickersToPack(pack.id, stickers);
    const flatNote = flattened > 0 ? $tr(' Гифок сохранено без анимации (слишком тяжёлые, лимит около 4,5 МБ): {flattened}.', { flattened }) : '';
    note =
      stickers.length === 0
        ? $tr('Не удалось добавить ни одной картинки: слишком большие или неподдерживаемый формат.')
        : skipped > 0
          ? $tr('Добавлено стикеров: {stickersCount}. Пропущено (не влезли в размер): {skipped}.{flatNote}', { stickersCount: stickers.length, skipped, flatNote })
          : $tr('Добавлено стикеров: {stickersCount}.{flatNote}', { stickersCount: stickers.length, flatNote });
    busy = false;
  }

  async function applyCaption(): Promise<void> {
    const pack = selectedPack;
    const sticker = pack?.stickers.find((s) => s.id === captionFor);
    if (!pack || !sticker || busy) return;
    busy = true;
    const out = await addCaptionToSticker(sticker, {
      text: captionText,
      position: captionPos,
      color: captionColor
    });
    busy = false;
    if (out) {
      replaceStickerInPack(pack.id, out);
      captionFor = null;
      captionText = '';
      note = $tr('Подпись добавлена.');
    } else {
      note = $tr('Подпись не помещается в размер стикера.');
    }
  }

  async function publish(): Promise<void> {
    const pack = selectedPack;
    if (!pack || busy) return;
    if (!pack.stickers.length) {
      note = $tr('Нельзя опубликовать пустой пак — добавьте хотя бы один стикер.');
      return;
    }
    if (!online) {
      note = $tr('Публикация доступна, когда вы подключены к комнате.');
      return;
    }
    busy = true;
    note = '';
    const ok = await publishStickerPack(pack);
    busy = false;
    if (ok) {
      markPackPublished(pack.id, packSignature(pack));
      note = $tr('Пак опубликован — теперь каждый участник комнаты видит его в своём пикере.');
    } else {
      note = $tr('Не удалось опубликовать пак. Проверьте соединение и попробуйте ещё раз.');
    }
  }

  async function unpublish(): Promise<void> {
    const pack = selectedPack;
    if (!pack || busy) return;
    if (!online) {
      note = $tr('Снятие публикации доступно, когда вы подключены к комнате.');
      return;
    }
    busy = true;
    const ok = await unpublishStickerPack(pack.id);
    busy = false;
    if (ok) {
      markPackUnpublished(pack.id);
      note = $tr('Публикация снята: пак больше не виден другим участникам.');
    }
  }

  function onDrop(e: DragEvent): void {
    e.preventDefault();
    dragOver = false;
    if (e.dataTransfer?.files.length) void addFiles(e.dataTransfer.files);
  }

  function onPaste(e: ClipboardEvent): void {
    const files = [...(e.clipboardData?.files ?? [])].filter((f) =>
      f.type.startsWith('image/')
    );
    if (files.length) {
      e.preventDefault();
      void addFiles(files);
    }
  }
</script>

<svelte:window onkeydown={(e) => { if (e.key === 'Escape') onClose(); }} />

<div class="backdrop" role="presentation" out:fade|global={{ duration: ms(160) }}
  onclick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
  <div class="editor modal panel" role="dialog" aria-modal="true" aria-label={$tr('Редактор стикеров')}
    out:scale|global={{ start: 0.96, duration: ms(160), easing: cubicIn }}
    onpaste={onPaste}>
    <div class="editor-head">
      <span class="editor-title">{$tr('Стикерпаки')}</span>
      <DialogCloseButton onclick={onClose} />
    </div>

    <div class="editor-body">
      <aside class="packs">
        <div class="pack-list">
          {#each $localStickerPacks as pack (pack.id)}
            <button
              class="pack-item"
              class:selected={selectedPack?.id === pack.id}
              onclick={() => selectPack(pack.id)}
            >
              <span class="pack-item-name">{pack.name}</span>
              <span class="dim pack-item-count">{pack.stickers.length}</span>
              {#if isPackPublished(pack)}
                <span class="pub-dot" title={$tr('Опубликован')}></span>
              {/if}
            </button>
          {:else}
            <div class="dim small-text">{$tr('Паков пока нет')}</div>
          {/each}
        </div>
        <div class="new-pack">
          <input
            class="input"
            placeholder={$tr('Название пака')}
            maxlength="48"
            bind:value={newPackName}
            onkeydown={(e) => { if (e.key === 'Enter') createPack(); }}
          />
          <button class="btn small primary" onclick={createPack}>
            <Icon name="plus" size={13} />{$tr('Создать')}
          </button>
        </div>
      </aside>

      <main class="pack-editor">
        {#if selectedPack}
          {@const pack = selectedPack}
          <div class="pack-head">
            <input
              class="input pack-name-input"
              value={pack.name}
              maxlength="48"
              aria-label={$tr('Название пака')}
              oninput={(e) => renameLocalPack(pack.id, e.currentTarget.value)}
              onblur={(e) => renameLocalPack(pack.id, e.currentTarget.value.trim() || $tr('Пак'))}
            />
            {#if !confirmDelete}
              <button class="icon-btn small danger" title={$tr('Удалить пак')} onclick={() => (confirmDelete = true)}>
                <Icon name="trash" size={15} />
              </button>
            {:else}
              <span class="confirm-del">
                {$tr('Удалить пак?')}
                <button class="btn small danger-btn" disabled={busy} onclick={() => void removePack()}>{$tr('Да')}</button>
                <button class="btn small" onclick={() => (confirmDelete = false)}>{$tr('Нет')}</button>
              </span>
            {/if}
          </div>

          <div class="publish-row">
            {#if published}
              <span class="badge ok">{$tr('Опубликован')}</span>
            {:else if everPublished}
              <span class="badge warn">{$tr('Изменён — нужна перепубликация')}</span>
            {:else}
              <span class="badge">{$tr('Не опубликован')}</span>
            {/if}
            <span class="dim small-text">
              {online
                ? $tr('После публикации пак виден всем участникам комнаты в пикере стикеров.')
                : $tr('Вы не подключены к комнате — публикация недоступна.')}
            </span>
            <span class="publish-actions">
              <button class="btn small primary" disabled={busy || !online} onclick={() => void publish()}>
                {everPublished ? $tr('Опубликовать заново') : $tr('Опубликовать')}
              </button>
              {#if everPublished}
                <button class="btn small" disabled={busy || !online} onclick={() => void unpublish()}>
                  {$tr('Снять публикацию')}
                </button>
              {/if}
            </span>
          </div>

          <div
            class="dropzone"
            class:over={dragOver}
            role="button"
            tabindex="0"
            title={$tr('Добавить стикеры')}
            onclick={() => fileInput?.click()}
            onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput?.click(); } }}
            ondragover={(e) => { e.preventDefault(); dragOver = true; }}
            ondragleave={() => (dragOver = false)}
            ondrop={onDrop}
          >
            <Icon name="image" size={20} />
            <span>
              {$tr('Перетащите картинки сюда, вставьте из буфера обмена или нажмите, чтобы выбрать файлы')}
            </span>
          </div>
          <label class="square-toggle">
            <input type="checkbox" bind:checked={square} /> {$tr('Квадратная обрезка')}
          </label>
          <input
            bind:this={fileInput}
            type="file"
            accept="image/*"
            multiple
            hidden
            onchange={(e) => {
              if (e.currentTarget.files) void addFiles(e.currentTarget.files);
              e.currentTarget.value = '';
            }}
          />

          {#if pack.stickers.length}
            <div class="sticker-grid">
              {#each pack.stickers as st, i (st.id)}
                <div class="sticker-card">
                  <div class="sticker-preview">
                    <img src={st.image} alt={st.name} draggable="false" />
                  </div>
                  <input
                    class="input sticker-name"
                    value={st.name}
                    maxlength="48"
                    aria-label={$tr('Название стикера')}
                    oninput={(e) => renameStickerInPack(pack.id, st.id, e.currentTarget.value)}
                    onblur={(e) => renameStickerInPack(pack.id, st.id, e.currentTarget.value.trim() || $tr('Стикер'))}
                  />
                  <div class="sticker-actions">
                    <button
                      class="icon-btn small"
                      title={$tr('Подпись на стикер')}
                      onclick={() => { captionFor = captionFor === st.id ? null : st.id; captionText = ''; }}
                    >
                      <Icon name="pencil" size={12} />
                    </button>
                    <button
                      class="icon-btn small"
                      title={$tr('Раньше')}
                      disabled={i === 0}
                      onclick={() => moveStickerInPack(pack.id, st.id, -1)}
                    >‹</button>
                    <button
                      class="icon-btn small"
                      title={$tr('Позже')}
                      disabled={i === pack.stickers.length - 1}
                      onclick={() => moveStickerInPack(pack.id, st.id, 1)}
                    >›</button>
                    <button
                      class="icon-btn small danger"
                      title={$tr('Удалить стикер')}
                      onclick={() => removeStickerFromPack(pack.id, st.id)}
                    >
                      <Icon name="trash" size={12} />
                    </button>
                  </div>
                </div>
              {/each}
            </div>
          {:else}
            <div class="dim small-text">{$tr('В этом паке пока нет стикеров.')}</div>
          {/if}

          {#if captionFor}
            <div class="caption-row">
              <input
                class="input caption-text"
                placeholder={$tr('Текст подписи')}
                maxlength="120"
                bind:value={captionText}
                onkeydown={(e) => { if (e.key === 'Enter') void applyCaption(); }}
              />
              <select class="input caption-pos" bind:value={captionPos} aria-label={$tr('Позиция подписи')}>
                <option value="bottom">{$tr('Внизу')}</option>
                <option value="top">{$tr('Вверху')}</option>
              </select>
              <input type="color" class="caption-color" bind:value={captionColor} title={$tr('Цвет текста')} />
              <button class="btn small primary" disabled={busy || !captionText.trim()} onclick={() => void applyCaption()}>
                {$tr('Добавить')}
              </button>
              <button class="btn small" onclick={() => (captionFor = null)}>{$tr('Отмена')}</button>
            </div>
            <div class="dim small-text">{$tr('Анимированные GIF после добавления подписи станут статичными.')}</div>
          {/if}
        {:else}
          <div class="dim empty-pack">
            {$tr('Создайте первый стикерпак слева, добавьте в него картинки — и опубликуйте его, чтобы он появился у всех участников комнаты.')}
          </div>
        {/if}
      </main>
    </div>

    {#if busy}
      <div class="dim small-text editor-foot">{$tr('Обработка…')}</div>
    {:else if note}
      <div class="small-text editor-foot" role="status">{note}</div>
    {/if}
  </div>
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    z-index: 115;
    background: rgba(0, 0, 0, 0.55);
    display: grid;
    place-items: center;
    padding: 16px;
  }
  .editor {
    width: min(720px, 96vw);
    max-height: 92vh;
    display: flex;
    flex-direction: column;
    background: var(--bg-elev);
    border: 1px solid var(--border);
    border-radius: calc(var(--radius) + 4px);
    box-shadow: 0 24px 60px rgba(0, 0, 0, 0.5);
    overflow: hidden;
  }
  .editor-head {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 10px 14px;
    border-bottom: 1px solid var(--border);
  }
  .editor-title {
    font-weight: 700;
    font-size: 15px;
  }
  .editor-body {
    flex: 1;
    min-height: 0;
    display: flex;
  }
  .packs {
    flex: none;
    width: 196px;
    border-right: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    padding: 10px;
    gap: 10px;
    overflow-y: auto;
    /* No stable gutter (see .win-scroll in theme.css): phantom strip
       on the right even when the pack list fits without scrolling. */
  }
  .pack-list {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .pack-item {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 8px;
    border: 0;
    border-radius: 8px;
    background: transparent;
    color: var(--text);
    cursor: pointer;
    text-align: left;
  }
  .pack-item:hover {
    background: var(--bg-hover);
  }
  .pack-item.selected {
    background: color-mix(in srgb, var(--accent) 16%, transparent);
  }
  .pack-item-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 13px;
    font-weight: 600;
  }
  .pack-item-count {
    font-size: 11px;
  }
  .pub-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--accent);
    flex: none;
  }
  .new-pack {
    margin-top: auto;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .new-pack .input {
    padding: 6px 9px;
    font-size: 13px;
  }
  .pack-editor {
    flex: 1;
    min-width: 0;
    overflow-y: auto;
    /* No stable gutter (see .win-scroll in theme.css). */
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .pack-head {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .pack-name-input {
    flex: 1;
    min-width: 0;
    font-size: 14px;
    font-weight: 600;
    padding: 6px 9px;
  }
  .confirm-del {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 13px;
  }
  .danger-btn {
    color: var(--danger);
    border-color: var(--danger);
  }
  /* The global .icon-btn is a 44px circle with no .small sizing (that
   * exists only for .btn) — pin the editor's icon buttons down so flex
   * rows cannot squeeze them into ellipses. */
  .icon-btn.small {
    width: 24px;
    height: 24px;
    flex: none;
    padding: 0;
  }
  .icon-btn.small > :global(svg) {
    flex: none;
  }
  .icon-btn:disabled {
    opacity: 0.4;
    cursor: default;
  }
  /* Global .icon-btn.danger is a solid red fill; in the editor a red
   * glyph on the standard button surface reads better and matches the
   * sticker-card trash buttons. */
  .icon-btn.danger {
    background: var(--bg-hover);
    border-color: var(--border);
    color: var(--danger);
  }
  .icon-btn.danger:hover:not(:disabled) {
    border-color: var(--danger);
  }
  .publish-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
  }
  .badge {
    padding: 1px 8px;
    border-radius: 999px;
    background: var(--bg-hover);
    border: 1px solid var(--border);
    color: var(--text-dim);
    font-size: 11px;
    font-weight: 700;
    white-space: nowrap;
  }
  .badge.ok {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--accent-text);
  }
  .badge.warn {
    background: color-mix(in srgb, var(--accent) 20%, transparent);
    color: var(--accent);
    border-color: var(--accent);
  }
  .publish-actions {
    margin-left: auto;
    display: inline-flex;
    gap: 6px;
  }
  .dropzone {
    border: 2px dashed var(--border);
    border-radius: 10px;
    padding: 14px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    text-align: center;
    color: var(--text-dim);
    font-size: 13px;
    cursor: pointer;
  }
  .dropzone:hover,
  .dropzone.over {
    border-color: var(--accent);
    color: var(--accent);
    background: color-mix(in srgb, var(--accent) 8%, transparent);
  }
  .square-toggle {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    cursor: pointer;
  }
  .sticker-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(118px, 1fr));
    gap: 8px;
  }
  .sticker-card {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 6px;
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--bg-input);
  }
  /* Fixed-height preview stage: the image keeps its intrinsic aspect
   * ratio inside it (auto size + max constraints), centered, instead of
   * being forced into a width:100%/height:84px box. */
  .sticker-preview {
    height: 112px;
    display: grid;
    place-items: center;
  }
  .sticker-preview img {
    display: block;
    width: auto;
    height: auto;
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
  }
  .sticker-name {
    width: 100%;
    padding: 3px 6px;
    font-size: 12px;
  }
  .sticker-actions {
    display: flex;
    justify-content: center;
    gap: 3px;
  }
  .caption-row {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .caption-text {
    flex: 1;
    min-width: 160px;
    padding: 6px 9px;
    font-size: 13px;
  }
  .caption-pos {
    padding: 6px 8px;
    font-size: 13px;
  }
  .caption-color {
    width: 34px;
    height: 30px;
    padding: 0;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: transparent;
    cursor: pointer;
  }
  .empty-pack {
    font-size: 13px;
    line-height: 1.5;
  }
  .editor-foot {
    flex: none;
    padding: 8px 14px;
    border-top: 1px solid var(--border);
    color: var(--text-dim);
  }
  .small-text {
    font-size: 12px;
  }
</style>
