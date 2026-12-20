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
  <div class="win-scroll stack">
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
        <span>{t.label}</span><small class="scheme">{t.scheme}</small>
      </button>
    {/each}
  </div>

  <label class="scale-row">
    <span class="dim">Масштаб интерфейса: {Math.round($settings.uiScale * 100)}%</span>
    <input
      class="scale-range"
      type="range"
      min="75"
      max="125"
      step="5"
      value={Math.round($settings.uiScale * 100)}
      oninput={(e) => updateSettings({ uiScale: Number(e.currentTarget.value) / 100 })}
    />
  </label>

  <div class="actions">
    <button class="btn primary" onclick={dismiss}>Готово</button>
    <button class="btn" onclick={dismiss}>Позже</button>
  </div>
  </div>
</div>

<style>
  .sheet {
    position: absolute;
    left: 50%;
    transform: translateX(-50%);
    bottom: 76px;
    z-index: 40;
    width: min(640px, calc(100% - 24px));
    max-height: calc(100% - 100px);
    /* Safety net for very short windows only: the compact sizing below
       (4-column grid, tighter cards) fits a full-size window without
       scrolling. */
    /* Frame clips; .win-scroll inside does the scrolling (see theme.css). */
    overflow: hidden;
    padding: 14px 16px;
    display: flex;
    flex-direction: column;
    box-shadow: 0 14px 44px rgba(0, 0, 0, 0.45);
  }
  .stack {
    display: flex;
    flex-direction: column;
    gap: 10px;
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
    /* 4 columns at sheet width (15 themes = 4 rows): the old 3-column
       layout needed 5 rows and pushed the sheet into scrolling. */
    grid-template-columns: repeat(auto-fill, minmax(118px, 1fr));
    gap: 8px;
  }
  .theme {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 6px;
    text-align: left;
    border: 2px solid var(--border);
    background: var(--bg-input);
    border-radius: var(--radius);
    cursor: pointer;
    color: var(--text);
  }
  .scheme {
    position:absolute; top:10px; right:10px; font-size:10px; line-height:16px;
    color:#fff; background:#111827cb; border-radius:5px; padding-inline:5px;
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
    height: 26px;
    border-radius: 6px;
    overflow: hidden;
  }
  .scale-row {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .scale-range {
    flex: 1;
    accent-color: var(--accent);
  }
  .actions {
    display: flex;
    gap: 8px;
  }
</style>
