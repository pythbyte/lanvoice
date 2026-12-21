<script lang="ts">
  import { countryDisplayName, countryFlagEmoji, countryFlagUrl } from '../core/safe';
  import { safeRoomIcon } from '../core/roomIcon';

  let { icon = '', country = '', hue = 0 }: {
    icon?: string; country?: string; hue?: number;
  } = $props();
  let failed = $state('');
  let failedFlag = $state('');
  const image = $derived(safeRoomIcon(icon));
  const flag = $derived(countryFlagUrl(country));
</script>

{#if image && failed !== image}
  <img class="mark" src={image} alt="" onerror={() => (failed = image)} />
{:else if flag}
  <span class="flag" title={countryDisplayName(country)}>
    {#if failedFlag === flag}
      {countryFlagEmoji(country)}
    {:else}
      <img src={flag} alt={countryDisplayName(country)} loading="lazy" onerror={() => (failedFlag = flag)} />
    {/if}
  </span>
{:else}
  <!-- No custom icon: the app icon itself (same geometry as
       src-tauri/icons/icon.png), coloured live from the theme — the
       --bg-bar tile with --accent bars is the pairing the title-bar
       logo uses, and every theme's accent is chosen to read on its own
       bar colour (worst case ≈3.6:1), so the default always matches
       the viewer's current theme. The fill transition smooths theme
       switches. -->
  <svg viewBox="0 0 512 512" aria-hidden="true" style:filter={`hue-rotate(${hue}deg)`}>
    <rect class="tile" width="512" height="512" />
    <rect class="bar" x="152" y="200" width="49" height="113" rx="24.5" />
    <rect class="bar" x="232" y="144" width="49" height="225" rx="24.5" />
    <rect class="bar" x="312" y="176" width="49" height="161" rx="24.5" />
  </svg>
{/if}

<style>
  svg, .mark, .flag { width:36px; height:36px; flex:none; border-radius:11px; object-fit:cover; }
  .tile { fill:var(--bg-bar); transition:fill .3s ease; }
  .bar { fill:var(--accent); transition:fill .3s ease; }
  .flag { display:grid; place-items:center; background:var(--bg-hover); }
  .flag img { width:24px; border-radius:3px; }
</style>
