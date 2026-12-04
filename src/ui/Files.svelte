<script lang="ts">
  import { download, revealFile, sendFile } from '../core/controller';
  import { transfers } from '../core/state';
  import Icon from './Icon.svelte';
  import { formatSize } from './format';
</script>

<div class="files">
  <div class="top">
    <button class="btn primary" onclick={sendFile}><Icon name="clip" size={16} />Отправить файл</button>
  </div>
  <div class="list">
    {#each $transfers as t (t.id)}
      <div class="item panel">
        <div class="title">{t.name}</div>
        <div class="dim sub">
          {t.direction === 'out' ? 'Вы раздаёте' : t.fromName} · {formatSize(t.size)}
        </div>
        {#if t.status === 'downloading'}
          <progress max={t.size || 1} value={t.received}></progress>
        {/if}
        {#if t.status === 'error'}
          <div class="error sub">{t.error}</div>
        {/if}
        <div class="actions">
          {#if t.direction === 'in' && (t.status === 'offered' || t.status === 'error')}
            <button class="btn small" onclick={() => download(t.id)}>
              <Icon name="download" size={14} />Скачать
            </button>
          {:else if t.status === 'done'}
            <button class="btn small" onclick={() => revealFile(t.path)}>
              <Icon name="folder" size={14} />Показать в папке
            </button>
          {:else if t.direction === 'out'}
            <span class="dim sub">Доступен, пока приложение запущено</span>
          {/if}
        </div>
      </div>
    {:else}
      <div class="dim empty">Файлов пока нет</div>
    {/each}
  </div>
</div>

<style>
  .files {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .top {
    padding: 12px;
  }
  .top .btn {
    width: 100%;
  }
  .list {
    flex: 1;
    overflow-y: auto;
    padding: 0 12px 12px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .item {
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 6px;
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
  .empty {
    text-align: center;
    padding: 24px 0;
  }
</style>
