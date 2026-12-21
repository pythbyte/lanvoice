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
  import { tr } from '../core/i18n';

  let { transfer }: { transfer: Transfer } = $props();

  const percent = $derived(
    transfer.size > 0 ? Math.min(100, Math.round((transfer.received / transfer.size) * 100)) : 0
  );
  // No bytes yet on this attempt (connecting to the peer, or waiting out
  // unreachable candidate addresses before the P2P fallback kicks in) —
  // show that instead of a frozen 0%.
  const connecting = $derived(transfer.status === 'downloading' && transfer.received === 0);

  const previewPath = $derived(
    transfer.direction === 'out' ? (transfer.preview ?? transfer.path) : transfer.path
  );
  const previewSrc = $derived.by(() => {
    if (!isTauri() || !previewPath) return null;
    if (!/\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(transfer.name)) return null;
    if (transfer.direction === 'in' && transfer.status !== 'done') return null;
    return convertFileSrc(previewPath);
  });
  // Images render as photo messages, not file cards.
  const isImage = $derived(/\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(transfer.name));
  const statusText = $derived(
    transfer.status === 'cancelled'
      ? $tr('Отменено')
      : transfer.status === 'declined'
        ? transfer.direction === 'in'
          ? $tr('Отклонено')
          : $tr('Получатель отклонил')
        : transfer.status === 'revoked'
          ? $tr('Доступ отозван')
          : ''
  );
</script>

{#if isImage}
  <div class="image-msg">
    {#if previewSrc}
      <ImageMessage path={previewPath} name={transfer.name} />
    {:else}
      <div class="image-placeholder">
        <Icon name="image" size={28} />
        {#if transfer.status === 'preparing'}
          <progress max="1"></progress>
          <span>{$tr('Подготовка изображения…')}</span>
        {:else if transfer.status === 'queued'}
          <span>{$tr('В очереди…')}</span>
          <button class="btn small" onclick={() => void cancelDownload(transfer.id)}>{$tr('Отменить')}</button>
        {:else if transfer.status === 'downloading'}
          <progress max={transfer.size || 1} value={transfer.received}></progress>
          <span>{connecting ? $tr('Подключение…') : $tr('Загрузка · {percent}%', { percent })}</span>
          <span class="placeholder-actions">
            <button class="btn small" onclick={() => void pauseDownload(transfer.id)}>
              <Icon name="pause" size={13} />{$tr('Пауза')}
            </button>
            <button class="btn small" onclick={() => void cancelDownload(transfer.id)}>{$tr('Отменить')}</button>
          </span>
        {:else if transfer.status === 'paused'}
          <span>{$tr('Пауза · {percent}%', { percent })}</span>
          <span class="placeholder-actions">
            <button class="btn small primary" onclick={() => download(transfer.id)}>
              <Icon name="play" size={13} />{$tr('Продолжить')}
            </button>
            <button class="btn small" onclick={() => void cancelDownload(transfer.id)}>{$tr('Отменить')}</button>
          </span>
        {:else if transfer.status === 'error'}
          <span class="error">{transfer.error}</span>
          {#if transfer.direction === 'in'}
            <span class="placeholder-actions">
              <button class="btn small" onclick={() => download(transfer.id)}>
                <Icon name="download" size={13} />{transfer.received > 0 ? $tr('Продолжить') : $tr('Скачать')}
              </button>
              <button class="btn small" onclick={() => rejectOffer(transfer.id)}>{$tr('Отклонить')}</button>
            </span>
          {/if}
        {:else if transfer.status === 'offered' && transfer.direction === 'in'}
          <button class="btn small primary" onclick={() => download(transfer.id)}>
            <Icon name="download" size={13} />{$tr('Показать изображение')}
          </button>
        {:else}
          <span>{statusText}</span>
        {/if}
      </div>
    {/if}
    <div class="image-meta dim">
      {#if transfer.direction === 'out'}{transfer.to ? $tr('Вы → {toName}', { toName: transfer.toName }) : $tr('Вы')}{:else}{transfer.fromName}{transfer.to ? $tr(' · лично вам') : ''}{/if}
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
        {#if transfer.direction === 'out'}{transfer.to ? $tr('Вы → {toName}', { toName: transfer.toName }) : $tr('Вы раздаёте')}{:else}{transfer.fromName}{transfer.to ? $tr(' · лично вам') : ''}{/if}
        {#if transfer.size}· {formatSize(transfer.size)} {/if}· {formatTime(transfer.ts)}
      </div>
    </div>
  </div>

  {#if transfer.status === 'preparing'}
    <progress max="1"></progress>
    <div class="dim sub">{$tr('Подготовка файла… (расчёт хэша, для больших файлов может занять время)')}</div>
  {/if}

  {#if transfer.status === 'downloading' || transfer.status === 'paused' || transfer.status === 'queued'}
    <progress max={transfer.size || 1} value={transfer.received}></progress>
    <div class="dim sub">
      {#if transfer.status === 'downloading'}{connecting ? $tr('Подключение…') : $tr('Скачивание · {percent}%', { percent })}
      {:else if transfer.status === 'paused'}{$tr('Пауза · скачано {received} из {total}', { received: formatSize(transfer.received), total: formatSize(transfer.size) })}
      {:else}{$tr('В очереди…')}{/if}
    </div>
  {/if}
  {#if transfer.status === 'error'}
    <div class="error sub">{transfer.error}</div>
  {/if}

  <div class="actions">
    {#if transfer.direction === 'in'}
      {#if transfer.status === 'offered'}
        <button class="btn small" onclick={() => download(transfer.id)}>
          <Icon name="download" size={14} />{$tr('Скачать')}
        </button>
        <button class="btn small" onclick={() => rejectOffer(transfer.id)}>{$tr('Отклонить')}</button>
      {:else if transfer.status === 'queued'}
        <button class="btn small" onclick={() => void cancelDownload(transfer.id)}>{$tr('Отменить')}</button>
      {:else if transfer.status === 'downloading'}
        <button class="btn small" onclick={() => void pauseDownload(transfer.id)}>
          <Icon name="pause" size={14} />{$tr('Пауза')}
        </button>
        <button class="btn small" onclick={() => void cancelDownload(transfer.id)}>{$tr('Отменить')}</button>
      {:else if transfer.status === 'paused'}
        <button class="btn small" onclick={() => download(transfer.id)}>
          <Icon name="play" size={14} />{$tr('Продолжить')}
        </button>
        <button class="btn small" onclick={() => void cancelDownload(transfer.id)}>{$tr('Отменить')}</button>
      {:else if transfer.status === 'error'}
        <button class="btn small" onclick={() => download(transfer.id)}>
          <Icon name="download" size={14} />{transfer.received > 0 ? $tr('Продолжить') : $tr('Скачать снова')}
        </button>
        <button class="btn small" onclick={() => rejectOffer(transfer.id)}>{$tr('Отклонить')}</button>
      {:else if transfer.status === 'cancelled'}
        <span class="dim sub">{$tr('Отменено')}</span>
      {:else if transfer.status === 'declined'}
        <span class="dim sub">{$tr('Отклонено')}</span>
      {:else if transfer.status === 'done'}
        <button class="btn small" onclick={() => revealFile(transfer.path)}>
          <Icon name="folder" size={14} />{$tr('Показать в папке')}
        </button>
      {/if}
    {:else if transfer.status === 'done'}
      <span class="dim sub">{$tr('Скачали')}</span>
    {:else if transfer.status === 'revoked'}
      <span class="dim sub">{$tr('Доступ отозван')}</span>
    {:else if transfer.status === 'declined'}
      <span class="dim sub">{$tr('Получатель отклонил')}</span>
    {:else if transfer.status === 'offered'}
      <span class="dim sub">{transfer.urls.some((u) => !u.startsWith('p2p:')) ? $tr('Доступен по защищённой ссылке ≈30 мин') : $tr('Доступен участникам канала ≈30 мин')}</span>
      <button class="btn small" onclick={() => revokeShare(transfer.id)}>{$tr('Закрыть доступ')}</button>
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
