<script lang="ts">
  import { streamOffers, watchOffer } from '../core/stage';
  import Icon from './Icon.svelte';
  import { tr } from '../core/i18n';

  const offers = $derived([...$streamOffers].sort((a, b) => a.since - b.since));
</script>

{#if offers.length}
  <section aria-label={$tr('В эфире')}>
    {#each offers as o (o.key)}
      <div class="stream">
        <div class="symbol"><Icon name={o.kind === 'cam' ? 'camera' : 'monitor'} size={20}/></div>
        <div class="info">
          <strong title={o.label}>{o.kind === 'cam' ? $tr('Камера · {name}', { name: o.name }) : $tr('{name} показывает экран', { name: o.name })}</strong>
          <small><i></i>{$tr('В эфире') + (o.preset ? ' · ' + o.preset : '')}</small>
        </div>
        <button onclick={() => watchOffer(o)} title={o.chatLabel}>
          <Icon name="play" size={14} />{$tr('Смотреть')}
        </button>
      </div>
    {/each}
  </section>
{/if}

<style>
  section { flex:none; max-height:29%; overflow:auto; padding:12px var(--chat-padding) 6px; }
  .stream, small, button, .symbol { display:flex; align-items:center; gap:8px; }
  .stream {
    gap:13px; padding:11px 15px; border-radius:14px;
    background:linear-gradient(105deg,color-mix(in srgb,var(--live) 12%,var(--bg)),color-mix(in srgb,var(--live) 4%,var(--bg)));
    border:1px solid color-mix(in srgb,var(--live) 25%,var(--border));
  }
  .stream + .stream { margin-top:6px; }
  .symbol { width:38px; height:38px; border-radius:11px; justify-content:center; color:var(--live); background:color-mix(in srgb,var(--live) 11%,transparent); }
  .info { min-width:0; flex:1; }
  strong { display:block; text-overflow:ellipsis; overflow:hidden; white-space:nowrap; font-size:14px; }
  small { margin-top:4px; font-size:12px; color:var(--live); }
  i { width:6px; height:6px; background:currentColor; border-radius:50%; box-shadow:0 0 8px color-mix(in srgb,currentColor 50%,transparent); }
  button { background:var(--live); color:var(--on-live); cursor:pointer; font-size:13px; font-weight:650; border:0; padding:9px 15px; border-radius:10px; }
  button:hover { filter:brightness(1.08); }
  @container (max-width: 480px) {
    .stream { padding:8px 10px; gap:6px; }
    .symbol { display:none; }
    strong { font-size:13px; }
    button { padding:8px; gap:4px; font-size:12px; }
  }
</style>
