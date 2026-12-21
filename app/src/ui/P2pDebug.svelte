<script lang="ts">
  import { cubicIn } from 'svelte/easing';
  import { fade, scale } from 'svelte/transition';
  import { ms } from './motion';
  import { clearP2pDebugLog, getP2pDebugSnapshot } from '../core/signaling';
  import DialogCloseButton from './DialogCloseButton.svelte';
  import { tr } from '../core/i18n';

  let { onclose }: { onclose: () => void } = $props();

  let text = $state($tr('Собираем диагностику…'));
  let busy = $state(false);
  let copied = $state('');

  async function refresh() {
    busy = true;
    try {
      text = await getP2pDebugSnapshot();
    } catch (e) {
      text = $tr('Ошибка сбора диагностики: {error}', { error: String(e) });
    }
    busy = false;
  }

  $effect(() => {
    void refresh();
  });

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      copied = $tr('Скопировано — вставьте этот текст в сообщение');
    } catch {
      copied = $tr('Не удалось скопировать — выделите текст и скопируйте вручную');
    }
  }

  function clearLog() {
    clearP2pDebugLog();
    copied = '';
    void refresh();
  }
</script>

<div
  class="backdrop"
  role="presentation"
  onclick={onclose}
  out:fade|global={{ duration: ms(160) }}
>
  <div
    class="modal panel"
    out:scale|global={{ start: 0.96, duration: ms(160), easing: cubicIn }}
    role="dialog"
    aria-modal="true"
    aria-label={$tr('Диагностика P2P')}
    onclick={(e) => e.stopPropagation()}
    onkeydown={(e) => e.key === 'Escape' && onclose()}
    tabindex="-1"
  >
    <div class="win-scroll stack">
    <div class="head">
      <h2>{$tr('Диагностика P2P')}</h2>
      <DialogCloseButton onclick={onclose} />
    </div>

    <p class="dim small-text">
      {$tr('Журнал событий ICE/DTLS этой стороны и живой снимок getStats() по соединениям. После неудачной попытки нажмите «Обновить», затем «Копировать» и пришлите текст разработчику. Снимок нужен с обеих машин (хоста и гостя). Во время checking журнал сам дописывает статистику пар кандидатов каждые 4 секунды; вручную снимок полезно делать прямо во время попытки (пока идёт checking, примерно через 5–10 секунд после вставки кода), а не после ошибки: после failed Chromium может уже не отдавать пары.')}
    </p>

    <textarea class="input code-box" readonly rows="18" value={text}></textarea>

    <div class="btn-row">
      <button class="btn small primary" disabled={busy} onclick={() => void refresh()}>
        {busy ? $tr('Собираем…') : $tr('Обновить')}
      </button>
      <button class="btn small" onclick={() => void copy()}>{$tr('Копировать')}</button>
      <button class="btn small" onclick={clearLog}>{$tr('Очистить журнал')}</button>
      <button class="btn small" onclick={onclose}>{$tr('Закрыть')}</button>
      {#if copied}
        <span class="dim small-text">{copied}</span>
      {/if}
    </div>
    </div>
  </div>
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.55);
    display: grid;
    place-items: center;
    z-index: 120;
    padding: 16px;
  }
  .modal {
    width: min(720px, 100%);
    max-height: 92vh;
    /* Frame clips; .win-scroll inside does the scrolling (see theme.css). */
    overflow: hidden;
    padding: 18px 20px;
    display: flex;
    flex-direction: column;
  }
  .stack {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  h2 {
    margin: 0;
    font-size: 17px;
  }
  .small-text {
    font-size: 13px;
    margin: 0;
  }
  .btn-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .code-box {
    font-family: ui-monospace, Consolas, monospace;
    font-size: 11px;
    color: var(--text);
    word-break: break-all;
    resize: vertical;
    white-space: pre;
  }
</style>
