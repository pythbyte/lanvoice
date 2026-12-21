<script lang="ts">
  import { onMount } from 'svelte';
  import { setScreenVolume, setVolume } from '../core/controller';
  import { peers, session } from '../core/state';
  import Avatar from './Avatar.svelte';
  import Icon from './Icon.svelte';
  import DialogCloseButton from './DialogCloseButton.svelte';
  import { cancelDialog, closeDialog } from './motion';
  import { tr } from '../core/i18n';

  let { onclose }: { onclose: () => void } = $props();
  let dialog: HTMLDialogElement;
  const members = $derived(Object.values($peers).filter((p) =>
    p.channel === $session.channel && p.id !== $session.meId));
  const hasScreen = $derived(members.some((p) => p.state.screen));

  onMount(() => dialog.showModal());

  function preset(voice: number, screen: number) {
    for (const p of members) {
      setVolume(p.id, voice);
      if (p.state.screen) setScreenVolume(p.id, screen);
    }
  }
</script>

<dialog bind:this={dialog} {onclose} oncancel={cancelDialog} aria-labelledby="mixer-title">
  <div class="win-scroll">
  <header>
    <Icon name="mixer" size={22}/>
    <h2 id="mixer-title">{$tr('Микшер')}</h2>
    <DialogCloseButton onclick={() => closeDialog(dialog)} />
  </header>
  <p>{$tr('Громкость в ваших наушниках. Изменения сохраняются для каждого участника.')}</p>
  {#if members.length}
    <div class="presets">
      <button class="btn small" disabled={!hasScreen} title={$tr('Голос 100%, экран 25%')} onclick={() => preset(1, 0.25)}>{$tr('Слышать голос')}</button>
      <button class="btn small" disabled={!hasScreen} title={$tr('Голос 65%, экран 100%')} onclick={() => preset(0.65, 1)}>{$tr('Слышать эфир')}</button>
      <button class="btn small" onclick={() => preset(1, 1)}>{$tr('Всё на 100%')}</button>
    </div>
  {/if}
  <section>
    {#each members as p (p.id)}
      <article>
        <div class="person">
          <Avatar name={p.name} src={p.avatar} speaking={p.speaking} size={30} />
          <strong>{p.name}</strong>
          {#if p.localMuted}<small>{$tr('Звук отключён у вас')}</small>{/if}
        </div>
        <label>{$tr('Голос')}
          <input type="range" min="0" max="2" step="0.05" value={p.volume} aria-label={$tr('Голос · {name}', { name: p.name })}
            oninput={(e) => setVolume(p.id, e.currentTarget.valueAsNumber)} />
          <span>{Math.round(p.volume * 100)}%</span>
        </label>
        {#if p.state.screen}
          <label class="screen">{$tr('Экран')}
            <input type="range" min="0" max="2" step="0.05" value={p.screenVolume} aria-label={$tr('Экран · {name}', { name: p.name })}
              oninput={(e) => setScreenVolume(p.id, e.currentTarget.valueAsNumber)} />
            <span>{Math.round(p.screenVolume * 100)}%</span>
          </label>
        {/if}
      </article>
    {:else}
      <p>{$tr('Здесь появятся регуляторы, когда в канал войдёт кто-нибудь ещё.')}</p>
    {/each}
  </section>
  </div>
</dialog>

<style>
  dialog {
    width:min(470px, 92%); padding:22px; border:1px solid var(--border); border-radius:20px;
    color:var(--text); background:var(--bg-elev); box-shadow:0 18px 60px #0005;
    /* Frame clips; .win-scroll inside does the scrolling (see theme.css). */
    max-height:85%; overflow:hidden; display:flex; flex-direction:column;
  }
  dialog::backdrop { background:var(--backdrop); }
  header, .presets, .person { display:flex; align-items:center; gap:10px; }
  header { color:var(--accent); }
  h2 { font-size:20px; flex:1; margin:0; color:var(--text); }
  p, small { color:var(--text-dim); line-height:1.5; }
  .presets { flex-wrap:wrap; gap:6px; }
  article { border-top:1px solid var(--border); margin-top:16px; padding-top:14px; }
  strong { flex:1; min-width:0; text-overflow:ellipsis; overflow:hidden; white-space:nowrap; }
  label { display:grid; grid-template-columns:50px minmax(0,1fr) 45px; align-items:center; margin-top:10px; gap:10px; font-size:13px; }
  input { width:100%; margin:0; accent-color:var(--accent); cursor:pointer; }
  .screen input { accent-color:var(--live); }
  span { text-align:right; font-variant-numeric:tabular-nums; }
</style>
