<script lang="ts">
  import { watchOffer, type StreamOffer } from '../core/stage';
  import Avatar from './Avatar.svelte';
  import Icon from './Icon.svelte';
  import { tr } from '../core/i18n';

  /**
   * Card for a broadcast nobody here is watching yet. The sender streams
   * only to viewers, so there is deliberately no live preview: the card
   * shows who/what is offered and a "Смотреть" button. Pressing it
   * subscribes and this card is replaced by the live tile (same stable
   * key, hence the same place in free layout). `compact` is the strip /
   * collapsed-window form.
   */
  let {
    offer,
    compact = false,
    fill = false
  }: {
    offer: StreamOffer;
    compact?: boolean;
    /** Stretch to the free-window body instead of keeping 16:9. */
    fill?: boolean;
  } = $props();

  const sublabel = $derived(
    offer.kind === 'screen'
      ? $tr('показывает экран') + (offer.preset ? ` · ${offer.preset}` : '')
      : $tr('включил камеру')
  );

  // Graduated compression of the centered fill card by its *actual*
  // pixel box (a free window can be dragged below the card's natural
  // content height, where width-only container queries cannot see):
  // level 1 drops the hint, level 2 also the sublabel and shrinks the
  // avatar, level 3 keeps only name + button. The card stays centered
  // at every level; levels are computed from measured client size so
  // they track live resize drags, not just the committed rect.
  let cardEl = $state<HTMLDivElement>();
  let fit = $state(0);
  $effect(() => {
    const el = cardEl;
    if (!el) return;
    const measure = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      fit = h < 112 || w < 185 ? 3 : h < 155 || w < 230 ? 2 : h < 190 || w < 280 ? 1 : 0;
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  });
</script>

{#if compact}
  <div class="card compact">
    <Avatar name={offer.name} src={offer.avatar} size={30} />
    <div class="who">
      <span class="name" title={offer.label}>{offer.label}</span>
      <span class="sub">{sublabel}</span>
    </div>
    <button class="btn small primary watch" onclick={() => watchOffer(offer)}>
      <Icon name="eye" size={14} />{$tr('Смотреть')}
    </button>
  </div>
{:else}
  <div
    class="card"
    class:fill
    class:fit-1={fit === 1}
    class:fit-2={fit === 2}
    class:fit-3={fit === 3}
    bind:this={cardEl}
  >
    <div class="top">
      <Avatar name={offer.name} src={offer.avatar} size={44} />
      <div class="kind-badge" title={offer.kind === 'screen' ? $tr('Демонстрация экрана') : $tr('Веб-камера')}>
        <Icon name={offer.kind === 'screen' ? 'monitor' : 'camera'} size={18} />
      </div>
    </div>
    <div class="name" title={offer.label}>{offer.label}</div>
    <div class="sub">{sublabel}</div>
    <div class="hint">{$tr('Поток начнётся после нажатия «Смотреть»')}</div>
    <button class="btn primary watch" onclick={() => watchOffer(offer)}>
      <Icon name="eye" size={15} />{$tr('Смотреть')}
    </button>
  </div>
{/if}

<style>
  .card {
    height: 100%;
    min-height: 0;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 16px;
    text-align: center;
    background: var(--bg-elev);
    border: 1px dashed color-mix(in srgb, var(--accent) 55%, var(--border));
    border-radius: var(--radius);
    aspect-ratio: 16 / 9;
  }
  .card:not(.compact):hover {
    border-color: var(--accent);
  }
  .card.fill {
    aspect-ratio: auto;
    width: 100%;
    border: 0;
    border-radius: 0;
    background: var(--bg-elev);
  }
  .top {
    position: relative;
  }
  .kind-badge {
    position: absolute;
    right: -12px;
    bottom: -4px;
    display: grid;
    place-items: center;
    width: 26px;
    height: 26px;
    border-radius: 50%;
    background: var(--accent);
    color: var(--accent-text);
  }
  .name {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 600;
    font-size: 14px;
  }
  .sub {
    color: var(--text-dim);
    font-size: 12px;
  }
  .hint {
    color: var(--text-dim);
    font-size: 11px;
  }
  .watch {
    margin-top: 6px;
  }
  .card.compact {
    aspect-ratio: auto;
    flex-direction: row;
    text-align: left;
    padding: 8px 10px;
    gap: 10px;
    border-style: solid;
  }
  .card.compact .who {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .card.compact .name {
    font-size: 12px;
  }
  .card.compact .watch {
    margin-top: 0;
    flex: none;
  }
  .kind-badge {
    animation: lv-live-ring 2.2s ease-out infinite;
  }
  /* Graduated compression (levels from the measured box, see script):
   * the card stays a centered column at every level — elements drop
   * out and shrink instead of the layout flipping to a row. */
  .card.fit-1 {
    padding: 12px;
    gap: 4px;
  }
  .card.fit-1 .hint {
    display: none;
  }
  .card.fit-1 .watch {
    margin-top: 2px;
  }
  .card.fit-2 {
    padding: 10px;
    gap: 3px;
  }
  .card.fit-2 .hint,
  .card.fit-2 .sub {
    display: none;
  }
  .card.fit-2 .name {
    font-size: 13px;
  }
  .card.fit-2 .top :global(.avatar) {
    width: 30px !important;
    height: 30px !important;
  }
  .card.fit-2 .top :global(.initial) {
    font-size: 13px !important;
  }
  .card.fit-2 .kind-badge {
    width: 20px;
    height: 20px;
    right: -9px;
    bottom: -3px;
  }
  .card.fit-2 .watch {
    margin-top: 2px;
    padding: 5px 12px;
    font-size: 12px;
  }
  .card.fit-3 {
    padding: 8px;
    gap: 4px;
  }
  .card.fit-3 .top,
  .card.fit-3 .hint,
  .card.fit-3 .sub {
    display: none;
  }
  .card.fit-3 .name {
    font-size: 13px;
  }
  .card.fit-3 .watch {
    margin-top: 0;
    padding: 5px 12px;
    font-size: 12px;
  }
</style>
