<script lang="ts">
  import { onMount } from 'svelte';
  import { setScreenVolume, setVolume } from '../core/controller';
  import { peers, session } from '../core/state';
  import Avatar from './Avatar.svelte';
  import Icon from './Icon.svelte';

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

<dialog bind:this={dialog} {onclose} aria-labelledby="mixer-title">
  <div class="win-scroll">
  <header>
    <Icon name="mixer" size={22}/>
    <h2 id="mixer-title">Микшер</h2>
    <button class="icon-btn small" title="Закрыть" aria-label="Закрыть" onclick={() => dialog.close()}><Icon name="close" size={16} /></button>
  </header>
  <p>Громкость в ваших наушниках. Изменения сохраняются для каждого участника.</p>
  {#if members.length}
    <div class="presets">
      <button class="btn small" disabled={!hasScreen} title="Голос 100%, экран 25%" onclick={() => preset(1, 0.25)}>Слышать голос</button>
      <button class="btn small" disabled={!hasScreen} title="Голос 65%, экран 100%" onclick={() => preset(0.65, 1)}>Слышать эфир</button>
      <button class="btn small" onclick={() => preset(1, 1)}>Всё на 100%</button>
    </div>
  {/if}
  <section>
    {#each members as p (p.id)}
      <article>
        <div class="person">
          <Avatar name={p.name} src={p.avatar} speaking={p.speaking} size={30} />
          <strong>{p.name}</strong>
          {#if p.localMuted}<small>Звук отключён у вас</small>{/if}
        </div>
        <label>Голос
          <input type="range" min="0" max="2" step="0.05" value={p.volume} aria-label={'Голос · ' + p.name}
            oninput={(e) => setVolume(p.id, e.currentTarget.valueAsNumber)} />
          <span>{Math.round(p.volume * 100)}%</span>
        </label>
        {#if p.state.screen}
          <label class="screen">Экран
            <input type="range" min="0" max="2" step="0.05" value={p.screenVolume} aria-label={'Экран · ' + p.name}
              oninput={(e) => setScreenVolume(p.id, e.currentTarget.valueAsNumber)} />
            <span>{Math.round(p.screenVolume * 100)}%</span>
          </label>
        {/if}
      </article>
    {:else}
      <p>Здесь появятся регуляторы, когда в канал войдёт кто-нибудь ещё.</p>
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
  /* Same close button as the other modal windows (e.g. Settings): the
     header's accent colour would otherwise tint the X. */
  header .icon-btn { color:var(--text); flex:none; }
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
