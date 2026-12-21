<script lang="ts">
  import { updateSettings } from '../core/controller';
  import { settings } from '../core/settings';
  import ThemePicker from './ThemePicker.svelte';
  import DialogCloseButton from './DialogCloseButton.svelte';
  import { sheetOut } from './motion';
  import { tr } from '../core/i18n';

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
    <b>{$tr('Выберите оформление')}</b>
    <DialogCloseButton onclick={dismiss} />
  </div>
  <p class="dim small-text">
    {$tr('Тема и масштаб применяются сразу — комната позади листа уже перекрашивается. Настроить позже можно в шестерёнке → «Оформление».')}
  </p>

  <ThemePicker selected={$settings.theme} onselect={(theme) => updateSettings({ theme })} />

  <label class="scale-row">
    <span class="dim">{$tr('Масштаб интерфейса: {percent}%', { percent: Math.round($settings.uiScale * 100) })}</span>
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
    <button class="btn primary" onclick={dismiss}>{$tr('Готово')}</button>
    <button class="btn" onclick={dismiss}>{$tr('Позже')}</button>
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
    /* 680 (not 640): at 640 the content box fits three 182px-minimum
       theme columns at ~197px each, leaving the longest labels
       («Тёмно-зелёная» ≈83px at 12px) barely 82px — they wrapped.
       +40px gives each label ~89px with margin; below that window
       width the picker drops to two columns on its own. */
    width: min(680px, calc(100% - 24px));
    max-height: calc(100% - 100px);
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
  .small-text {
    font-size: 13px;
    margin: 0;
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
