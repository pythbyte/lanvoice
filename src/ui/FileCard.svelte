<script lang="ts">
  import { convertFileSrc, isTauri } from '@tauri-apps/api/core';
  import {
    cancelDownload,
    download,
    pauseDownload,
    rejectOffer,
    revealFile,
    revokeShare
  } from '../core/controller';
  import type { Transfer } from '../core/state';
  import Icon from './Icon.svelte';
  import { formatSize, formatTime } from './format';

  let { transfer }: { transfer: Transfer } = $props();

  const percent = $derived(
    transfer.size > 0 ? Math.min(100, Math.round((transfer.received / transfer.size) * 100)) : 0
  );

  // Inline preview for images we actually have on disk: our own shared
  // file (temp pastes, Pictures, Desktop) or a finished download. Paths
  // outside the asset-protocol scope fail to load and hide themselves.
  const previewSrc = $derived.by(() => {
    if (!isTauri() || !transfer.path) return null;
    if (!/\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(transfer.name)) return null;
    if (transfer.direction === 'in' && transfer.status !== 'done') return null;
    return convertFileSrc(transfer.path);
  });
  let previewBroken = $state(false);

  // Images render as photo messages, not file cards.
  const isImage = $derived(/\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(transfer.name));
  let lightboxOpen = $state(false);
  const statusText = $derived(
    transfer.status === 'cancelled'
      ? 'Отменено'
      : transfer.status === 'declined'
        ? transfer.direction === 'in'
          ? 'Отклонено'
          : 'Получатель отклонил'
        : transfer.status === 'revoked'
          ? 'Доступ отозван'
          : ''
  );
</script>

<svelte:window
  onkeydown={(e) => {
    if (lightboxOpen && e.key === 'Escape') lightboxOpen = false;
  }}
/>

{#if isImage}
  <div class="image-msg">
    {#if previewSrc && !previewBroken}
      <button
        class="preview-btn"
        title="На весь экран"
        onclick={() => (lightboxOpen = true)}
      >
        <img
          class="preview"
          src={previewSrc}
          alt={transfer.name}
          loading="lazy"
          onerror={() => (previewBroken = true)}
        />
      </button>
    {:else}
      <div class="image-placeholder">
        <Icon name="image" size={28} />
        {#if transfer.status === 'preparing'}
          <progress max="1"></progress>
          <span>Подготовка изображения…</span>
        {:else if transfer.status === 'queued'}
          <span>В очереди…</span>
          <button class="btn small" onclick={() => void cancelDownload(transfer.id)}>Отменить</button>
        {:else if transfer.status === 'downloading'}
          <progress max={transfer.size || 1} value={transfer.received}></progress>
          <span>Загрузка · {percent}%</span>
          <span class="placeholder-actions">
            <button class="btn small" onclick={() => void pauseDownload(transfer.id)}>
              <Icon name="pause" size={13} />Пауза
            </button>
            <button class="btn small" onclick={() => void cancelDownload(transfer.id)}>Отменить</button>
          </span>
        {:else if transfer.status === 'paused'}
          <span>Пауза · {percent}%</span>
          <span class="placeholder-actions">
            <button class="btn small primary" onclick={() => download(transfer.id)}>
              <Icon name="play" size={13} />Продолжить
            </button>
            <button class="btn small" onclick={() => void cancelDownload(transfer.id)}>Отменить</button>
          </span>
        {:else if transfer.status === 'error'}
          <span class="error">{transfer.error}</span>
          {#if transfer.direction === 'in'}
            <span class="placeholder-actions">
              <button class="btn small" onclick={() => download(transfer.id)}>
                <Icon name="download" size={13} />{transfer.received > 0 ? 'Продолжить' : 'Скачать'}
              </button>
              <button class="btn small" onclick={() => rejectOffer(transfer.id)}>Отклонить</button>
            </span>
          {/if}
        {:else if transfer.status === 'offered' && transfer.direction === 'in'}
          <button class="btn small primary" onclick={() => download(transfer.id)}>
            <Icon name="download" size={13} />Показать изображение
          </button>
        {:else}
          <span>{statusText}</span>
        {/if}
      </div>
    {/if}
    <div class="image-meta dim">
      {#if transfer.direction === 'out'}{transfer.to ? `Вы → ${transfer.toName}` : 'Вы'}{:else}{transfer.fromName}{transfer.to ? ' · лично вам' : ''}{/if}
      · {formatTime(transfer.ts)}{#if statusText} · {statusText}{/if}
    </div>

    {#if lightboxOpen && previewSrc && !previewBroken}
      <div
        class="lightbox"
        role="dialog"
        aria-modal="true"
        aria-label={transfer.name}
        tabindex="-1"
        title="Закрыть"
        onclick={() => (lightboxOpen = false)}
        onkeydown={(e) => {
          if (e.key === 'Escape') lightboxOpen = false;
        }}
      >
        <img class="lightbox-img" src={previewSrc} alt={transfer.name} />
        <span class="lightbox-caption">{transfer.name}</span>
        <button class="lightbox-close" title="Закрыть" onclick={() => (lightboxOpen = false)}>
          <Icon name="close" size={18} />
        </button>
      </div>
    {/if}
  </div>
{:else}
<div class="file panel">
  <div class="top">
    <span class="badge" aria-hidden="true"><Icon name="clip" size={17} /></span>
    <div class="info">
      <div class="title" title={transfer.name}>{transfer.name}</div>
      <div class="dim sub">
        {#if transfer.direction === 'out'}{transfer.to ? `Вы → ${transfer.toName}` : 'Вы раздаёте'}{:else}{transfer.fromName}{transfer.to ? ' · лично вам' : ''}{/if}
        {#if transfer.size}· {formatSize(transfer.size)} {/if}· {formatTime(transfer.ts)}
      </div>
    </div>
  </div>

  {#if transfer.status === 'preparing'}
    <progress max="1"></progress>
    <div class="dim sub">Подготовка файла… (расчёт хэша, для больших файлов может занять время)</div>
  {/if}

  {#if transfer.status === 'downloading' || transfer.status === 'paused' || transfer.status === 'queued'}
    <progress max={transfer.size || 1} value={transfer.received}></progress>
    <div class="dim sub">
      {#if transfer.status === 'downloading'}Скачивание · {percent}%
      {:else if transfer.status === 'paused'}Пауза · скачано {formatSize(transfer.received)} из {formatSize(transfer.size)}
      {:else}В очереди…{/if}
    </div>
  {/if}
  {#if transfer.status === 'error'}
    <div class="error sub">{transfer.error}</div>
  {/if}

  <div class="actions">
    {#if transfer.direction === 'in'}
      {#if transfer.status === 'offered'}
        <button class="btn small" onclick={() => download(transfer.id)}>
          <Icon name="download" size={14} />Скачать
        </button>
        <button class="btn small" onclick={() => rejectOffer(transfer.id)}>Отклонить</button>
      {:else if transfer.status === 'queued'}
        <button class="btn small" onclick={() => void cancelDownload(transfer.id)}>Отменить</button>
      {:else if transfer.status === 'downloading'}
        <button class="btn small" onclick={() => void pauseDownload(transfer.id)}>
          <Icon name="pause" size={14} />Пауза
        </button>
        <button class="btn small" onclick={() => void cancelDownload(transfer.id)}>Отменить</button>
      {:else if transfer.status === 'paused'}
        <button class="btn small" onclick={() => download(transfer.id)}>
          <Icon name="play" size={14} />Продолжить
        </button>
        <button class="btn small" onclick={() => void cancelDownload(transfer.id)}>Отменить</button>
      {:else if transfer.status === 'error'}
        <button class="btn small" onclick={() => download(transfer.id)}>
          <Icon name="download" size={14} />{transfer.received > 0 ? 'Продолжить' : 'Скачать снова'}
        </button>
        <button class="btn small" onclick={() => rejectOffer(transfer.id)}>Отклонить</button>
      {:else if transfer.status === 'cancelled'}
        <span class="dim sub">Отменено</span>
      {:else if transfer.status === 'declined'}
        <span class="dim sub">Отклонено</span>
      {:else if transfer.status === 'done'}
        <button class="btn small" onclick={() => revealFile(transfer.path)}>
          <Icon name="folder" size={14} />Показать в папке
        </button>
      {/if}
    {:else if transfer.status === 'done'}
      <span class="dim sub">Скачали</span>
    {:else if transfer.status === 'revoked'}
      <span class="dim sub">Доступ отозван</span>
    {:else if transfer.status === 'declined'}
      <span class="dim sub">Получатель отклонил</span>
    {:else if transfer.status === 'offered'}
      <span class="dim sub">Доступен по защищённой ссылке ≈30 мин</span>
      <button class="btn small" onclick={() => revokeShare(transfer.id)}>Закрыть доступ</button>
    {/if}
  </div>
</div>
{/if}

<style>
  .file {
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    gap: 9px;
  }
  .top {
    display: flex;
    align-items: flex-start;
    gap: 10px;
  }
  .badge {
    flex: none;
    display: grid;
    place-items: center;
    width: 34px;
    height: 34px;
    border-radius: 8px;
    background: var(--bg-hover);
    color: var(--accent);
  }
  .info {
    min-width: 0;
  }
  .title {
    font-size: 15px;
    font-weight: 600;
    word-break: break-all;
  }
  .sub {
    font-size: 13px;
  }
  progress {
    width: 100%;
  }
  .preview-btn {
    display: block;
    width: 100%;
    padding: 0;
    border: 0;
    background: transparent;
    cursor: zoom-in;
  }
  .preview {
    display: block;
    width: 100%;
    max-height: 320px;
    object-fit: contain;
    border-radius: 8px;
    background: #000;
  }
  .image-msg {
    display: flex;
    flex-direction: column;
    gap: 4px;
    max-width: 420px;
  }
  .image-placeholder {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    padding: 18px 14px;
    border-radius: 10px;
    background: var(--bg-elev);
    border: 1px solid var(--border);
    color: var(--text-dim);
    text-align: center;
  }
  .image-placeholder progress {
    width: 100%;
  }
  .placeholder-actions {
    display: inline-flex;
    gap: 8px;
    flex-wrap: wrap;
    justify-content: center;
  }
  .image-meta {
    font-size: 12px;
  }
  .lightbox {
    position: fixed;
    inset: 0;
    z-index: 120;
    background: rgba(0, 0, 0, 0.92);
    display: grid;
    place-items: center;
    cursor: zoom-out;
  }
  .lightbox-img {
    max-width: 100vw;
    max-height: 100vh;
    object-fit: contain;
  }
  .lightbox-caption {
    position: absolute;
    left: 12px;
    bottom: 12px;
    padding: 4px 10px;
    border-radius: 8px;
    background: rgba(0, 0, 0, 0.65);
    color: #fff;
    font-size: 13px;
    max-width: calc(100vw - 24px);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .lightbox-close {
    position: absolute;
    top: 12px;
    right: 12px;
    width: 36px;
    height: 36px;
    display: grid;
    place-items: center;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: rgba(255, 255, 255, 0.14);
    color: #fff;
    cursor: pointer;
  }
  .lightbox-close:hover {
    background: rgba(255, 255, 255, 0.28);
  }
  .actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
</style>
