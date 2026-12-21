<script lang="ts" generics="T extends string">
  import { tr } from '../core/i18n';

  let {
    tabs,
    active,
    onselect,
    disabled = false,
    compact = false
  }: {
    tabs: readonly { id: T; label: string }[];
    active: T;
    onselect: (id: T) => void;
    disabled?: boolean;
    compact?: boolean;
  } = $props();

  const index = $derived(tabs.findIndex((tab) => tab.id === active));
</script>

<div class="scroll">
  <div class="tabs" class:compact style:--tab-i={index}>
    {#each tabs as tab (tab.id)}
      <button
        type="button"
        aria-pressed={tab.id === active}
        {disabled}
        onclick={(event) => {
          event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          onselect(tab.id);
        }}
      >{$tr(tab.label)}</button>
    {/each}
  </div>
</div>

<style>
  .scroll {
    flex-shrink: 0;
    overflow-x: auto;
    border-radius: var(--radius);
  }
  .tabs {
    --gap: 4px;
    position: relative;
    display: grid;
    grid-auto-flow: column;
    grid-auto-columns: 1fr;
    min-width: max-content;
    gap: var(--gap);
    padding: 4px;
    background: var(--bg-input);
    border-radius: var(--radius);
    overflow: clip;
  }
  /* The first grid cell sizes the highlight. It scrolls with the buttons
     and the spring stays inside the track even on long jumps. */
  .tabs::before {
    content: '';
    position: absolute;
    grid-area: 1 / 1 / 2 / 2;
    inset: 0;
    background: var(--accent);
    border-radius: 8px;
    transform: translateX(calc(var(--tab-i) * (100% + var(--gap))));
    transition: transform 0.36s var(--ease-spring);
  }
  button {
    position: relative;
    padding: 7px 4px;
    scroll-margin-inline: 4px;
    border: 0;
    border-radius: 8px;
    background: transparent;
    color: var(--text-dim);
    white-space: nowrap;
    cursor: pointer;
    transition: color 0.22s ease;
  }
  button[aria-pressed='false']:hover:not(:disabled) {
    color: var(--text);
  }
  button[aria-pressed='true'] {
    color: var(--accent-text);
  }
  .compact {
    --gap: 6px;
    font-size: 12px;
    line-height: 1.15;
  }
  .compact button {
    min-height: 34px;
  }
</style>
