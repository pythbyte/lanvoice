<script lang="ts">
  import { onDestroy } from 'svelte';
  import { updateSettings } from '../core/controller';
  import { formatCombo, onMouseButton } from '../core/hotkeys';
  import { settings, type Settings } from '../core/settings';
  import { capturing } from '../core/state';
  import Icon from './Icon.svelte';
  import { tr } from '../core/i18n';

  // Global hotkey assignment (mute / deafen / overlay / push-to-talk),
  // shared by Settings -> Клавиши and the first-run wizard (step 2). Click
  // a row's button, then press a key combo or a mouse side/middle button;
  // Esc cancels, duplicates across the fields are rejected. While
  // capturing, the global `capturing` store suppresses the bindings
  // themselves so the pressed key is not also acted upon. Settings passes
  // showHints={false} to drop the explanatory hint lines there; the
  // first-run wizard keeps them (defaults to true).
  let {
    oncapturingchange,
    showHints = true
  }: { oncapturingchange?: (capturing: boolean) => void; showHints?: boolean } = $props();

  type KeyField = 'pttKey' | 'muteKey' | 'deafenKey' | 'overlayKey';

  const keyRows: { field: KeyField; label: string }[] = [
    { field: 'muteKey', label: 'Микрофон вкл/выкл' },
    { field: 'deafenKey', label: 'Звук вкл/выкл' },
    { field: 'overlayKey', label: 'Оверлей участников вкл/выкл' },
    { field: 'pttKey', label: 'Push-to-talk' }
  ];

  let capturingField = $state<KeyField | null>(null);
  let keyError = $state('');

  function setCapturing(field: KeyField | null): void {
    capturingField = field;
    oncapturingchange?.(field !== null);
  }

  onDestroy(() => {
    capturing.set(false);
    oncapturingchange?.(false);
  });

  $effect(() => {
    capturing.set(capturingField !== null);
    if (capturingField === null) return;
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void onMouseButton((combo) => assign(combo)).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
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

  function assign(combo: string) {
    const field = capturingField;
    if (!field) return;
    const clash = keyRows.find((r) => r.field !== field && $settings[r.field] === combo);
    if (clash) {
      keyError = $tr('{combo} уже назначено: {label}', { combo: formatCombo(combo), label: $tr(clash.label) });
      setCapturing(null);
      return;
    }
    keyError = '';
    setCapturing(null);
    void updateSettings({ [field]: combo } as Partial<Settings>);
  }

  function onKey(e: KeyboardEvent) {
    if (!capturingField) return;
    e.preventDefault();
    if (e.key === 'Escape') {
      setCapturing(null);
      return;
    }
    const combo = describe(e);
    if (combo) assign(combo);
  }

  function clearKey(field: KeyField) {
    keyError = '';
    void updateSettings({ [field]: '' } as Partial<Settings>);
  }
</script>

<svelte:window onkeydown={onKey} />

<div class="hotkeys">
  {#if showHints}
    <div class="dim small-text">
      {$tr('Работают глобально, даже когда окно не в фокусе. Для мыши доступны средняя кнопка и боковые кнопки «назад» и «вперёд». Нажмите на назначение, затем нужную клавишу или кнопку мыши.')}
    </div>
  {/if}

  {#each keyRows as row (row.field)}
    <div class="row keyrow">
      <span>{$tr(row.label)}</span>
      <span class="keyctl">
        <button
          class="btn small"
          class:primary={capturingField === row.field}
          onclick={() => {
            keyError = '';
            setCapturing(capturingField === row.field ? null : row.field);
          }}
        >
          {capturingField === row.field ? $tr('Нажмите клавишу…') : formatCombo($settings[row.field])}
        </button>
        {#if $settings[row.field] && capturingField !== row.field}
          <button class="btn small" title={$tr('Сбросить')} onclick={() => clearKey(row.field)}>
            <Icon name="close" size={12} />
          </button>
        {/if}
      </span>
    </div>
  {/each}

  {#if showHints && capturingField}
    <div class="dim small-text">{$tr('Esc — отмена.')}</div>
  {/if}
  {#if keyError}
    <div class="error small-text">{keyError}</div>
  {/if}
  {#if showHints && $settings.micMode !== 'ptt'}
    <div class="dim small-text">{$tr('Push-to-talk действует в режиме «Push-to-talk».')}</div>
  {/if}
</div>

<style>
  .hotkeys {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .small-text {
    font-size: 12px;
  }
  .row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .keyrow {
    padding: 8px 0;
    border-bottom: 1px solid var(--border);
    /* Narrow host (the wizard's side column): let the binding button wrap
     * onto its own line instead of overflowing. No effect when wide. */
    flex-wrap: wrap;
    row-gap: 6px;
  }
  .keyctl {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-left: auto;
  }
</style>
