<script lang="ts">
  import { convertFileSrc, isTauri } from '@tauri-apps/api/core';
  import {
    cancelDownload,
    download,
    openLocalFile,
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
</script>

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

  {#if previewSrc && !previewBroken}
    <button
      class="preview-btn"
      title="Открыть изображение"
      onclick={() => void openLocalFile(transfer.path)}
    >
      <img
        class="preview"
        src={previewSrc}
        alt={transfer.name}
        loading="lazy"
        onerror={() => (previewBroken = true)}
      />
    </button>
  {/if}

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
  .actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
</style>
