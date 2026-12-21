<script lang="ts">
  import { thumbnail } from '../core/roomIcon';
  import RoomMark from './RoomMark.svelte';
  import Icon from './Icon.svelte';

  let { icon, onchange, disabled = false, compact = false }: {
    icon: string;
    onchange: (icon: string) => void | Promise<void>;
    disabled?: boolean;
    compact?: boolean;
  } = $props();

  let dialog: HTMLDialogElement;
  let file: HTMLInputElement;
  let draft = $state('');
  let error = $state('');
  let busy = $state(false);

  function open() {
    draft = icon;
    error = '';
    dialog.showModal();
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
      dialog.close();
    } catch (e) {
      error = String(e instanceof Error ? e.message : e);
    } finally {
      busy = false;
    }
  }
</script>

<button type="button" class="edit" {disabled} title="Изменить иконку комнаты" onclick={open}>
  <RoomMark {icon} />
  <i><Icon name="pencil" size={11} /></i>
  {#if !compact}<span>{icon ? 'Изменить иконку' : 'Добавить иконку'}</span>{/if}
</button>

<dialog bind:this={dialog} aria-label="Иконка комнаты" oncancel={(e) => { if (busy) e.preventDefault(); }}>
  <div class="win-scroll">
  <h2>Иконка комнаты</h2>
  <div class="sample"><RoomMark icon={draft} /></div>
  <p>Выберите PNG, JPEG или WebP до 8 МБ. В центре картинки вырежем квадрат. Иконку увидят участники и те, кому доступен сервер в списке.</p>
  <input hidden type="file" accept="image/webp,image/png,image/jpeg" bind:this={file} onchange={choose} />
  <div class="row">
    <button class="btn small" disabled={busy} onclick={() => file.click()}>Выбрать файл</button>
    {#if draft}<button class="btn small" disabled={busy} onclick={() => { draft = ''; error = ''; }}>Убрать</button>{/if}
  </div>
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  <div class="row actions">
    <button class="btn" disabled={busy} onclick={() => dialog.close()}>Отмена</button>
    <button class="btn primary" disabled={busy || draft === icon} onclick={apply}>Сохранить</button>
  </div>
  </div>
</dialog>

<style>
  .edit { position:relative; display:flex; gap:14px; align-items:center; background:none; padding:0; border:0; color:var(--accent); font-size:13px; cursor:pointer; }
  .edit:hover span { text-decoration:underline; }
  /* The pencil badge stays hidden until the avatar is hovered (or the
     button is tabbed to) so it does not sit on the room mark at rest. */
  i { position:absolute; left:21px; bottom:-2px; display:grid; place-items:center; background:var(--accent); color:var(--accent-text); width:18px; height:18px; border-radius:50%; opacity:0; transition:opacity .15s ease; }
  .edit:hover i, .edit:focus-visible i { opacity:1; }
  dialog { width:min(380px,92%); padding:20px; max-height:90%; overflow:hidden; display:flex; flex-direction:column; color:var(--text); background:var(--bg-elev); border:1px solid var(--border); border-radius:18px; text-align:center; }
  dialog::backdrop { background:var(--backdrop); }
  h2 { margin:0; font-size:18px; }
  .sample { display:grid; place-items:center; height:88px; }
  .sample :global(img), .sample :global(svg) { width:68px; height:68px; border-radius:18px; }
  p { color:var(--text-dim); font-size:13px; margin:5px 0 14px; line-height:1.45; }
  .error { color:var(--danger); }
  .row { display:flex; justify-content:center; gap:8px; }
  .actions { margin-top:16px; padding-top:14px; border-top:1px solid var(--border); }
</style>
