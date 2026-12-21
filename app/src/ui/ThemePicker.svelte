<script lang="ts">
  import { themePairs, type ThemeId } from '../theme/themes';
  import { tr } from '../core/i18n';

  let { selected, onselect }: {
    selected: ThemeId;
    onselect: (theme: ThemeId) => void;
  } = $props();
</script>

<div class="themes">
  {#each themePairs as pair (pair[0].id)}
    <div class="pair" role="group" aria-label={pair.map((theme) => $tr(theme.label)).join(" / ")}>
      {#each pair as theme (theme.id)}
        <button
          type="button"
          class="theme"
          title={$tr(theme.label)}
          aria-pressed={selected === theme.id}
          aria-label={theme.scheme === "dark" ? $tr('{theme} — тёмная тема', { theme: $tr(theme.label) }) : $tr('{theme} — светлая тема', { theme: $tr(theme.label) })}
          onclick={() => onselect(theme.id)}
        >
          <span class="preview" aria-hidden="true">
            {#each theme.preview as color}
              <span style:background={color}></span>
            {/each}
          </span>
          <span class="label">{$tr(theme.label)}</span>
        </button>
      {/each}
    </div>
  {/each}
</div>

<style>
  .themes {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(182px, 100%), 1fr));
    gap: 8px;
  }
  .pair {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 4px;
    padding: 4px;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-input);
  }
  .theme {
    display: flex;
    flex-direction: column;
    gap: 4px;
    /* min-width: 0 lets the button shrink below the label's intrinsic
       width inside the pair's minmax(0, 1fr) tracks, so .label can
       ellipsize instead of forcing the track wider. */
    min-width: 0;
    padding: 4px;
    border: 1px solid transparent;
    border-radius: 6px;
    background: transparent;
    color: var(--text);
    font-size: 12px;
    text-align: left;
    cursor: pointer;
  }
  /* One line, always: the longest labels («Тёмно-зелёная», «Ультрафиолет»)
     sit within a few px of the button width at the sheet's 3-column
     size, and wrapping one label stretched its whole grid row (taller
     pairs, empty space under the neighbours). Ellipsis + title on the
     button keep narrow widths / custom fonts graceful instead. */
  .label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .theme:hover { background: var(--bg-hover); }
  .theme[aria-pressed="true"] {
    border-color: var(--accent);
    background: var(--soft);
  }
  .preview {
    display: grid;
    grid-template-columns: 2fr 2fr 1fr;
    align-self: stretch;
    height: 24px;
    border: 1px solid var(--border);
    border-radius: 4px;
    overflow: hidden;
  }
</style>
