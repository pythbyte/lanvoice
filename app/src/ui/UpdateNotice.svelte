<script lang="ts">
  import { cubicIn } from 'svelte/easing';
  import { fade, scale } from 'svelte/transition';
  import { openUrl } from '@tauri-apps/plugin-opener';
  import { ms } from './motion';
  import { appUpdate } from '../core/state';
  import Icon from './Icon.svelte';
  import DialogCloseButton from './DialogCloseButton.svelte';
  import { tr } from '../core/i18n';

  // Server fallback when it sends no explicit download_url.
  const FALLBACK_DOWNLOAD_URL = 'https://github.com/pythbyte/lanvoice/releases/latest';

  let error = $state('');

  function dismiss(): void {
    appUpdate.set(null);
  }

  async function download(): Promise<void> {
    const url = $appUpdate?.downloadUrl || FALLBACK_DOWNLOAD_URL;
    try {
      await openUrl(url);
      dismiss();
    } catch {
      error = $tr('Не удалось открыть браузер — скачайте обновление вручную на GitHub.');
    }
  }
</script>

{#if $appUpdate}
  <div
    class="backdrop"
    role="presentation"
    onclick={dismiss}
    out:fade|global={{ duration: ms(160) }}
  >
    <div
      class="modal panel"
      out:scale|global={{ start: 0.96, duration: ms(160), easing: cubicIn }}
      role="dialog"
      aria-modal="true"
      aria-label={$tr('Обновление LanVoice')}
      onclick={(e) => e.stopPropagation()}
      onkeydown={(e) => e.key === 'Escape' && dismiss()}
      tabindex="-1"
    >
      <div class="win-scroll stack">
      <div class="head">
        <h2>{$appUpdate.force ? $tr('Требуется обновление') : $tr('Доступно обновление')}</h2>
        <DialogCloseButton onclick={dismiss} />
      </div>

      {#if $appUpdate.force}
        <p class="small-text">
          {$tr('Ваша версия LanVoice ниже минимальной поддерживаемой')}{#if $appUpdate.minVersion}
            ({$appUpdate.minVersion}){/if}{$tr('. Последняя версия — {latestVersion}: без обновления часть функций и онлайн-комнат может не работать.', { latestVersion: $appUpdate.latestVersion })}
        </p>
      {:else}
        <p class="small-text">
          {$tr('Последняя версия LanVoice — {latestVersion}. Рекомендуем обновиться: в ней новые возможности и исправления.', { latestVersion: $appUpdate.latestVersion })}
        </p>
      {/if}

      {#if error}
        <p class="small-text error-text">{error}</p>
      {/if}

      <div class="btn-row">
        <button class="btn small primary" onclick={() => void download()}>
          <Icon name="download" size={15} />
          {$tr('Скачать обновление')}
        </button>
        <button class="btn small" onclick={dismiss}>
          {$appUpdate.force ? $tr('Продолжить без обновления') : $tr('Позже')}
        </button>
      </div>
      </div>
    </div>
  </div>
{/if}

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.55);
    display: grid;
    place-items: center;
    z-index: 110;
    padding: 16px;
  }
  .modal {
    width: min(440px, 100%);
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
  .error-text {
    color: var(--danger, #e5534b);
  }
  .btn-row {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
</style>
