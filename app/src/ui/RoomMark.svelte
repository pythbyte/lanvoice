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
  <svg viewBox="0 0 40 40" aria-hidden="true" style:filter={`hue-rotate(${hue}deg)`}>
  <rect width="40" height="40" fill="#7369bf" />
  <circle cx="26" cy="13" r="7" fill="#ffdab9" />
  <path fill="#383968" d="m0 21 12-9 16 16L40 18v22H0Z" />
  <path fill="#1d2448" d="m0 35 10-10 6 5 15-10 9 6v14H0Z" />
  <path d="M8 8h3m-1.5-1.5v3M17 4v2" stroke="#fff" />
</svg>
{/if}

<style>
  svg, .mark, .flag { width:36px; height:36px; flex:none; border-radius:11px; object-fit:cover; }
  .flag { display:grid; place-items:center; background:var(--bg-hover); }
  .flag img { width:24px; border-radius:3px; }
</style>
