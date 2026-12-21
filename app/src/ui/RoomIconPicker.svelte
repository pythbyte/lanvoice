<script lang="ts">
  import { fly } from 'svelte/transition';
  import { cubicIn, cubicOut } from 'svelte/easing';
  import { defaultRoomIcon, defaultRoomIconIndex, defaultRoomIcons, thumbnail } from '../core/roomIcon';
  import { tr } from '../core/i18n';
  import RoomMark from './RoomMark.svelte';
  import { cancelDialog, closeDialog, ms } from './motion';

  let { icon, onchange, disabled = false, compact = false }: {
    icon: string;
    onchange: (icon: string) => void | Promise<void>;
    disabled?: boolean;
    compact?: boolean;
  } = $props();

  // The showcase: slot 0 is the standard default (no stored icon — it
  // renders live from the theme, see RoomMark), slots 1..7 are the fixed
  // colours generated in roomIcon.ts. Generated once per instance; the
  // underlying data URLs are cached module-wide.
  const showcase = [
    { name: 'Стандартная', title: 'Стандартная — цвета текущей темы', icon: '' },
    ...defaultRoomIcons.map((v, i) => ({ name: v.name, title: v.name, icon: defaultRoomIcon(i) }))
  ];

  let dialog: HTMLDialogElement;
  let file: HTMLInputElement;
  let draft = $state('');
  let error = $state('');
  let busy = $state(false);
  // Showcase position of the draft: 0 = standard default, 1..7 = fixed
  // colours, -1 = custom upload (no tile is picked then).
  const activeVariant = $derived.by(() => {
    if (draft === '') return 0;
    const index = defaultRoomIconIndex(draft);
    return index >= 0 ? index + 1 : -1;
  });
  // The big preview is only for a custom upload — showcase variants are
  // already visible on the shelf, so previewing them would duplicate it.
  const isCustom = $derived(activeVariant === -1);

  function open() {
    draft = icon;
    error = '';
    dialog.showModal();
  }

  function selectShowcase(position: number) {
    error = '';
    if (position === 0) {
      // Standard default: stored as no icon, rendered from the theme.
      draft = '';
      return;
    }
    const data = defaultRoomIcon(position - 1);
    if (!data) {
      error = tr('Не удалось создать цветную иконку.');
      return;
    }
    draft = data;
  }

  async function choose() {
    const image = file.files?.[0];
    file.value = '';
    if (!image) return;
    busy = true;
    error = '';
    try {
      draft = await thumbnail(image);
    } catch (e) {
      error = String(e instanceof Error ? e.message : e);
    } finally {
      busy = false;
    }
  }

  async function apply() {
    busy = true;
    try {
      await onchange(draft);
      await closeDialog(dialog);
    } catch (e) {
      error = String(e instanceof Error ? e.message : e);
    } finally {
      busy = false;
    }
  }
</script>

<button type="button" class="edit" class:compact {disabled} title={$tr('Изменить иконку комнаты')} onclick={open}>
  <span class="mark-wrap">
    <RoomMark {icon} />
  </span>
  {#if !compact}<span class="edit-label">{icon ? $tr('Изменить иконку') : $tr('Добавить иконку')}</span>{/if}
</button>

<dialog bind:this={dialog} aria-label={$tr('Иконка комнаты')} oncancel={(event) => {
  if (busy) event.preventDefault();
  else cancelDialog(event);
}}>
  <div class="win-scroll">
  <h2>{$tr('Иконка комнаты')}</h2>
  {#if isCustom}
    <div
      class="preview"
      in:fly={{ y: 8, duration: ms(200), easing: cubicOut }}
      out:fly={{ y: -8, duration: ms(140), easing: cubicIn }}
    >
      <RoomMark icon={draft} />
    </div>
  {/if}
  <div class="showcase" role="radiogroup" aria-label={$tr('Цвет иконки комнаты')}>
    {#each showcase as item, i (item.name)}
      <button
        type="button" class="thumb" class:active={i === activeVariant} disabled={busy}
        role="radio" aria-checked={i === activeVariant}
        aria-label={$tr(item.title)} title={$tr(item.title)}
        onclick={() => selectShowcase(i)}
      >
        {#if item.icon}<img src={item.icon} alt="" />{:else}<RoomMark icon="" />{/if}
      </button>
    {/each}
  </div>
  <p>{$tr('Стандартная иконка приложения берёт цвета текущей темы. Своей картинкой — PNG, JPEG или WebP до 8 МБ.')}</p>
  <input hidden type="file" accept="image/webp,image/png,image/jpeg" bind:this={file} onchange={choose} />
  <div class="row">
    <button class="btn small" disabled={busy} onclick={() => file.click()}>{$tr('Выбрать файл')}</button>
  </div>
  {#if error}<p class="error" role="alert">{$tr(error)}</p>{/if}
  <div class="row actions">
    <button class="btn" disabled={busy} onclick={() => closeDialog(dialog)}>{$tr('Отмена')}</button>
    <button class="btn primary" disabled={busy || draft === icon} onclick={apply}>{$tr('Сохранить')}</button>
  </div>
  </div>
</dialog>

<style>
  .edit { position:relative; display:flex; gap:14px; align-items:center; background:none; padding:0; border:0; color:var(--accent); font-size:13px; cursor:pointer; }
  .edit:hover .edit-label { text-decoration:underline; }
  /* Creation section (non-compact): the chosen icon is the preview —
     big and centred in the pane, caption underneath. The compact
     sidebar trigger keeps the small inline 36px mark next to the
     server name. The pane stretches the button full-width, and the
     column flex centres the wrap within it. */
  .edit:not(.compact) { flex-direction:column; gap:10px; width:100%; }
  .edit:not(.compact) .mark-wrap :global(img), .edit:not(.compact) .mark-wrap :global(svg) { width:72px; height:72px; border-radius:20px; }
  .mark-wrap { display:inline-flex; flex:none; line-height:0; }
  dialog { width:min(380px,92%); padding:20px; max-height:90%; overflow:hidden; display:flex; flex-direction:column; color:var(--text); background:var(--bg-elev); border:1px solid var(--border); border-radius:18px; text-align:center; }
  dialog::backdrop { background:var(--backdrop); }
  h2 { margin:0; font-size:18px; }
  .preview { display:grid; place-items:center; margin-top:24px; }
  .preview :global(img), .preview :global(svg) { width:84px; height:84px; border-radius:22px; }
  /* Showcase shelf: every variant visible at once, the picked one grows
     and gains an accent ring (the gap ring reuses the dialog surface). */
  .showcase { display:flex; justify-content:center; gap:5px; margin-top:14px; }
  .thumb { padding:0; border:0; border-radius:11px; background:transparent; line-height:0; cursor:pointer; transition:transform .18s ease, box-shadow .18s ease, opacity .18s ease; }
  .thumb :global(img), .thumb :global(svg) { display:block; width:36px; height:36px; border-radius:11px; }
  .thumb:hover:not(:disabled) { transform:scale(1.07); }
  .thumb.active { position:relative; z-index:1; transform:scale(1.14); box-shadow:0 0 0 2px var(--bg-elev), 0 0 0 4px var(--accent); }
  .thumb:disabled { cursor:default; }
  .thumb:focus-visible { outline:2px solid var(--accent); outline-offset:2px; }
  p { color:var(--text-dim); font-size:13px; margin:12px 0 14px; line-height:1.45; }
  .error { color:var(--danger); }
  .row { display:flex; justify-content:center; gap:8px; }
  .actions { margin-top:16px; padding-top:14px; border-top:1px solid var(--border); }
</style>
