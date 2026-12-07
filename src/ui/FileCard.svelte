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
  import ImageMessage from './ImageMessage.svelte';
  import { formatSize, formatTime } from './format';

  let { transfer }: { transfer: Transfer } = $props();

  const percent = $derived(
    transfer.size > 0 ? Math.min(100, Math.round((transfer.received / transfer.size) * 100)) : 0
  );
  // No bytes yet on this attempt (connecting to the peer, or waiting out
  // unreachable candidate addresses before the P2P fallback kicks in) —
  // show that instead of a frozen 0%.
  const connecting = $derived(transfer.status === 'downloading' && transfer.received === 0);

  // Inline preview for images we actually have on disk: our own shared
  // file (temp pastes, Pictures, Desktop) or a finished download. Paths
  // outside the asset-protocol scope fail to load and hide themselves.
  const previewSrc = $derived.by(() => {
    if (!isTauri() || !transfer.path) return null;
    if (!/\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(transfer.name)) return null;
    if (transfer.direction === 'in' && transfer.status !== 'done') return null;
    return convertFileSrc(transfer.path);
  });
  // Images render as photo messages, not file cards.
  const isImage = $derived(/\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(transfer.name));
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

{#if isImage}
  <div class="image-msg">
    {#if previewSrc}
      <ImageMessage path={transfer.path} name={transfer.name} />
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
          <span>{connecting ? 'Подключение…' : `Загрузка · ${percent}%`}</span>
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
      {#if transfer.status === 'downloading'}{connecting ? 'Подключение…' : `Скачивание · ${percent}%`}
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
      <span class="dim sub">{transfer.url.startsWith('p2p:') ? 'Доступен участникам канала ≈30 мин' : 'Доступен по защищённой ссылке ≈30 мин'}</span>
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
  .actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  /* Combined HTTPS+P2P failure text arrives as two lines. */
  .error {
    white-space: pre-wrap;
    word-break: break-word;
  }
</style>
