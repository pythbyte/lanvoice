<script lang="ts">
  import { onMount } from 'svelte';
  import { refreshDevices, updateSettings } from '../core/controller';
  import { settings } from '../core/settings';
  import { devices } from '../core/state';

  let { onclose }: { onclose: () => void } = $props();

  let capturing = $state(false);

  onMount(() => {
    void refreshDevices();
  });

  function describe(e: KeyboardEvent): string | null {
    if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return null;
    const parts: string[] = [];
    if (e.ctrlKey) parts.push('Control');
    if (e.altKey) parts.push('Alt');
    if (e.shiftKey) parts.push('Shift');
    if (e.metaKey) parts.push('Super');
    parts.push(e.code);
    return parts.join('+');
  }

  function capture(e: KeyboardEvent) {
    e.preventDefault();
    if (e.key === 'Escape') {
      capturing = false;
      return;
    }
    const combo = describe(e);
    if (!combo) return;
    capturing = false;
    void updateSettings({ pttKey: combo });
  }
</script>

<svelte:window onkeydown={(e) => capturing && capture(e)} />

<div class="backdrop" role="presentation" onclick={onclose}>
  <div class="modal panel" role="dialog" tabindex="-1" onclick={(e) => e.stopPropagation()} onkeydown={() => {}}>
    <div class="head">
      <h2>Настройки</h2>
      <button class="btn small" onclick={onclose}>Закрыть</button>
    </div>

    <label>
      <span class="dim">Имя</span>
      <input class="input" value={$settings.name} maxlength="32" onchange={(e) => updateSettings({ name: e.currentTarget.value })} />
    </label>

    <label>
      <span class="dim">Микрофон</span>
      <select class="input" value={$settings.micId} onchange={(e) => updateSettings({ micId: e.currentTarget.value })}>
        <option value="">По умолчанию</option>
        {#each $devices.mics as d (d.deviceId)}<option value={d.deviceId}>{d.label || d.deviceId}</option>{/each}
      </select>
    </label>

    <label>
      <span class="dim">Вывод звука</span>
      <select class="input" value={$settings.speakerId} onchange={(e) => updateSettings({ speakerId: e.currentTarget.value })}>
        <option value="">По умолчанию</option>
        {#each $devices.speakers as d (d.deviceId)}<option value={d.deviceId}>{d.label || d.deviceId}</option>{/each}
      </select>
    </label>

    <label>
      <span class="dim">Камера</span>
      <select class="input" value={$settings.cameraId} onchange={(e) => updateSettings({ cameraId: e.currentTarget.value })}>
        <option value="">По умолчанию</option>
        {#each $devices.cameras as d (d.deviceId)}<option value={d.deviceId}>{d.label || d.deviceId}</option>{/each}
      </select>
    </label>

    <label>
      <span class="dim">Режим микрофона</span>
      <select class="input" value={$settings.micMode} onchange={(e) => updateSettings({ micMode: e.currentTarget.value as 'ptt' | 'open' })}>
        <option value="open">Открытый микрофон</option>
        <option value="ptt">Push-to-talk</option>
      </select>
    </label>

    <div class="row">
      <span class="dim">Клавиша PTT</span>
      <button class="btn small" onclick={() => (capturing = true)}>
        {capturing ? 'Нажмите клавишу…' : $settings.pttKey}
      </button>
    </div>

    <label class="check">
      <input type="checkbox" checked={$settings.echoCancellation} onchange={(e) => updateSettings({ echoCancellation: e.currentTarget.checked })} />
      Эхоподавление
    </label>
    <label class="check">
      <input type="checkbox" checked={$settings.noiseSuppression} onchange={(e) => updateSettings({ noiseSuppression: e.currentTarget.checked })} />
      Шумоподавление
    </label>
    <label class="check">
      <input type="checkbox" checked={$settings.autoGain} onchange={(e) => updateSettings({ autoGain: e.currentTarget.checked })} />
      Автоусиление
    </label>

    <label>
      <span class="dim">Тема</span>
      <select class="input" value={$settings.theme} onchange={(e) => updateSettings({ theme: e.currentTarget.value as 'dark' | 'light' })}>
        <option value="dark">Тёмная</option>
        <option value="light">Светлая</option>
      </select>
    </label>
  </div>
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.5);
    display: grid;
    place-items: center;
    padding: 16px;
    z-index: 10;
  }
  .modal {
    width: min(440px, 100%);
    max-height: 90vh;
    overflow-y: auto;
    padding: 20px 24px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .head,
  .row {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  h2 {
    margin: 0;
  }
  label {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  label.check {
    flex-direction: row;
    align-items: center;
    gap: 8px;
  }
</style>
