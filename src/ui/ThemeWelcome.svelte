<script lang="ts">
  import { updateSettings } from '../core/controller';
  import { settings } from '../core/settings';
  import { themes } from '../theme/themes';
  import Icon from './Icon.svelte';
  import { sheetOut } from './motion';

  // One-time, non-blocking appearance sheet shown after the first
  // successful join (Act 3 of onboarding). Picking a theme applies it
  // instantly to the room behind; any close marks it seen for good.
  function dismiss() {
    void updateSettings({ themePromptSeen: true });
  }
</script>

<div class="sheet panel" out:sheetOut|global={{ duration: 220 }}>
  <div class="head">
    <b>Выберите оформление</b>
    <button class="icon-btn small" title="Закрыть" onclick={dismiss}>
      <Icon name="close" size={15} />
    </button>
  </div>
  <p class="dim small-text">
    Тема и масштаб применяются сразу — комната позади листа уже перекрашивается.
    Настроить позже можно в шестерёнке → «Оформление».
  </p>

  <div class="themes">
    {#each themes as t (t.id)}
      <button
        class="theme"
        class:sel={$settings.theme === t.id}
        onclick={() => updateSettings({ theme: t.id })}
      >
        <span class="preview">
          <span style:background={t.preview[0]}></span>
          <span style:background={t.preview[1]}></span>
          <span style:background={t.preview[2]}></span>
        </span>
        <span>{t.label}</span>
      </button>
    {/each}
  </div>

  <label class="scale-row">
    <span class="dim">Масштаб интерфейса</span>
    <select
      class="input scale-select"
      value={String($settings.uiScale)}
      onchange={(e) => updateSettings({ uiScale: Number(e.currentTarget.value) })}
    >
      <option value="0.75">75%</option>
      <option value="0.8">80%</option>
      <option value="0.85">85%</option>
      <option value="0.9">90%</option>
      <option value="0.95">95%</option>
      <option value="1">100%</option>
      <option value="1.05">105%</option>
      <option value="1.1">110%</option>
      <option value="1.15">115%</option>
      <option value="1.2">120%</option>
      <option value="1.25">125%</option>
    </select>
  </label>

  <div class="actions">
    <button class="btn primary" onclick={dismiss}>Готово</button>
    <button class="btn" onclick={dismiss}>Позже</button>
  </div>
</div>

<style>
  .sheet {
    position: absolute;
    left: 50%;
    transform: translateX(-50%);
    bottom: 76px;
    z-index: 40;
    width: min(560px, calc(100% - 24px));
    max-height: calc(100% - 100px);
    overflow-y: auto;
    padding: 16px 18px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    box-shadow: 0 14px 44px rgba(0, 0, 0, 0.45);
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .head .icon-btn {
    width: 32px;
    height: 32px;
    flex: none;
  }
  .small-text {
    font-size: 13px;
    margin: 0;
  }
  .themes {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(130px, 1fr));
    gap: 10px;
  }
  .theme {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 8px;
    text-align: left;
    border: 2px solid var(--border);
    background: var(--bg-input);
    border-radius: var(--radius);
    cursor: pointer;
    color: var(--text);
  }
  .theme:hover {
    border-color: var(--text-dim);
  }
  .theme.sel {
    border-color: var(--accent);
  }
  .preview {
    display: grid;
    grid-template-columns: 2fr 2fr 1fr;
    height: 34px;
    border-radius: 6px;
    overflow: hidden;
  }
  .scale-row {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .scale-select {
    width: 130px;
  }
  .actions {
    display: flex;
    gap: 8px;
  }
</style>
