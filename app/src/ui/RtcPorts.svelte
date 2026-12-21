<script lang="ts">
  import { onMount } from 'svelte';
  import { tr } from '../core/i18n';
  import { ipc } from '../core/ipc';
  import { parsePortRange, refreshRtcPorts, rtcPorts, samePorts } from '../core/rtcPorts';

  let loaded = $state(false);
  let manual = $state(false);
  let first = $state('7800');
  let last = $state('7899');
  let saving = $state(false);
  let failed = $state(false);

  const range = $derived(manual ? parsePortRange(first, last) : null);
  const invalid = $derived(manual && !range);
  const changed = $derived(invalid || !samePorts(range, $rtcPorts?.saved ?? null));

  onMount(() => {
    void refreshRtcPorts().then((result) => {
      if (result?.saved) {
        manual = true;
        first = String(result.saved.min);
        last = String(result.saved.max);
      }
      loaded = true;
    });
  });

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (saving || invalid || !changed) return;
    saving = true;
    failed = false;
    try {
      rtcPorts.set(await ipc.setRtcPortRange(range));
    } catch {
      failed = true;
    } finally {
      saving = false;
    }
  }
</script>

{#if loaded && $rtcPorts}
  <form class="ports" onsubmit={save} oninput={() => (failed = false)}>
    <strong>{$tr('Порты UDP для WebRTC')}</strong>
    <div class="dim" aria-live="polite">
      {#if $rtcPorts.active}
        {$tr('Сейчас используются порты {min}–{max}.', { min: $rtcPorts.active.min, max: $rtcPorts.active.max })}
      {:else}
        {$tr('Сейчас порты выбираются автоматически.')}
      {/if}
    </div>
    <label class="toggle">
      <input type="checkbox" bind:checked={manual} disabled={saving} />
      {$tr('Задать диапазон вручную')}
    </label>
    {#if manual}
      <div class="fields">
        <label>
          <span class="dim">{$tr('Начальный порт')}</span>
          <input class="input" inputmode="numeric" bind:value={first} aria-invalid={invalid} disabled={saving} />
        </label>
        <label>
          <span class="dim">{$tr('Конечный порт')}</span>
          <input class="input" inputmode="numeric" bind:value={last} aria-invalid={invalid} disabled={saving} />
        </label>
      </div>
      {#if invalid}
        <div class="error" role="alert">
          {$tr('Укажите целые числа от 1025 до 65535. Начальный порт не должен превышать конечный.')}
        </div>
      {:else if range && range.min === range.max}
        <div class="dim">{$tr('Одного порта может не хватить для голоса и входа по коду.')}</div>
      {/if}
    {/if}
    {#if failed}
      <div class="error" role="alert">{$tr('Не удалось сохранить диапазон портов.')}</div>
    {/if}
    {#if changed}
      <div class="actions">
        <span class="dim">{$tr('Изменения вступят в силу после полного перезапуска LanVoice.')}</span>
        <button type="submit" class="btn small primary" disabled={saving || invalid}>{$tr('Сохранить')}</button>
      </div>
    {:else if $rtcPorts.unavailable && $rtcPorts.saved}
      <div class="error" role="alert">
        {$tr('Не удалось применить диапазон WebRTC. Порты выбираются автоматически. Проверьте версию WebView2.')}
      </div>
    {:else if !samePorts($rtcPorts.saved, $rtcPorts.active)}
      <div class="saved" role="status">
        {$tr('Сохранено. Для применения выберите «Выход» в меню LanVoice в трее и запустите приложение снова.')}
      </div>
    {/if}
  </form>
{:else if loaded}
  <div class="error" role="alert">{$tr('Не удалось загрузить настройки портов WebRTC.')}</div>
{/if}

<style>
  .ports {
    display: grid;
    gap: 8px;
    padding: 12px 0;
    border-block: 1px solid var(--border);
  }
  .toggle, .actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .actions {
    justify-content: space-between;
  }
  .fields {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
  }
  .fields label {
    display: grid;
    min-width: 0;
    gap: 5px;
  }
  .dim, .error, .saved {
    font-size: 12px;
    line-height: 1.4;
  }
  .saved {
    color: var(--text);
  }
</style>
