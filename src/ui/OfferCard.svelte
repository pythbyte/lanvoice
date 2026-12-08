<script lang="ts">
  import { watchOffer, type StreamOffer } from '../core/stage';
  import Avatar from './Avatar.svelte';
  import Icon from './Icon.svelte';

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
      ? `показывает экран${offer.preset ? ` · ${offer.preset}` : ''}`
      : 'включил камеру'
  );
</script>

{#if compact}
  <div class="card compact">
    <Avatar name={offer.name} src={offer.avatar} size={30} />
    <div class="who">
      <span class="name" title={offer.label}>{offer.label}</span>
      <span class="sub">{sublabel}</span>
    </div>
    <button class="btn small primary watch" onclick={() => watchOffer(offer)}>
      <Icon name="eye" size={14} />Смотреть
    </button>
  </div>
{:else}
  <div class="card" class:fill>
    <div class="top">
      <Avatar name={offer.name} src={offer.avatar} size={44} />
      <div class="kind-badge" title={offer.kind === 'screen' ? 'Демонстрация экрана' : 'Веб-камера'}>
        <Icon name={offer.kind === 'screen' ? 'monitor' : 'camera'} size={18} />
      </div>
    </div>
    <div class="name" title={offer.label}>{offer.label}</div>
    <div class="sub">{sublabel}</div>
    <div class="hint">Поток начнётся после нажатия «Смотреть»</div>
    <button class="btn primary watch" onclick={() => watchOffer(offer)}>
      <Icon name="eye" size={15} />Смотреть
    </button>
  </div>
{/if}

<style>
  .card {
    height: 100%;
    min-height: 0;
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
</style>
