<script lang="ts">
  import { download, revealFile, revokeShare } from '../core/controller';
  import type { Transfer } from '../core/state';
  import Icon from './Icon.svelte';
  import { formatSize, formatTime } from './format';

  let { transfer }: { transfer: Transfer } = $props();
</script>

<div class="file panel">
  <div class="top">
    <span class="badge" aria-hidden="true"><Icon name="clip" size={15} /></span>
    <div class="info">
      <div class="title" title={transfer.name}>{transfer.name}</div>
      <div class="dim sub">
        {#if transfer.direction === 'out'}{transfer.to ? `Вы → ${transfer.toName}` : 'Вы раздаёте'}{:else}{transfer.fromName}{transfer.to ? ' · лично вам' : ''}{/if}
        · {formatSize(transfer.size)} · {formatTime(transfer.ts)}
      </div>
    </div>
  </div>

  {#if transfer.status === 'downloading'}
    <progress max={transfer.size || 1} value={transfer.received}></progress>
  {/if}
  {#if transfer.status === 'error'}
    <div class="error sub">{transfer.error}</div>
  {/if}

  <div class="actions">
    {#if transfer.direction === 'in' && (transfer.status === 'offered' || transfer.status === 'error')}
      <button class="btn small" onclick={() => download(transfer.id)}>
        <Icon name="download" size={14} />Скачать
      </button>
    {:else if transfer.status === 'done'}
      <button class="btn small" onclick={() => revealFile(transfer.path)}>
        <Icon name="folder" size={14} />Показать в папке
      </button>
    {:else if transfer.direction === 'out' && transfer.status === 'revoked'}
      <span class="dim sub">Доступ отозван</span>
    {:else if transfer.direction === 'out'}
      <span class="dim sub">Доступен по защищённой ссылке ≈30 мин</span>
      <button class="btn small" onclick={() => revokeShare(transfer.id)}>Закрыть доступ</button>
    {/if}
  </div>
</div>

<style>
  .file {
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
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
    width: 30px;
    height: 30px;
    border-radius: 8px;
    background: var(--bg-hover);
    color: var(--accent);
  }
  .info {
    min-width: 0;
  }
  .title {
    font-weight: 600;
    word-break: break-all;
  }
  .sub {
    font-size: 12px;
  }
  progress {
    width: 100%;
  }
  .actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
</style>
