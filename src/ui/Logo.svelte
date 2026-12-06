<script lang="ts">
  // Brand mark: three accent bars (little equalizer), shared by the title
  // bar and the connect screen. `height` is the tallest bar in px; bar
  // widths/heights/gaps scale proportionally. With `animated`, the bars
  // slowly breathe via scaleY — each on its own duration/phase, so they
  // never move in lockstep (used on the connect screen only; the title
  // bar stays static).
  let { height = 16, animated = false }: { height?: number; animated?: boolean } = $props();

  const bars = [
    { ratio: 0.5, opacity: 0.55 },
    { ratio: 1, opacity: 1 },
    { ratio: 0.71, opacity: 0.75 }
  ];
</script>

<span
  class="logo"
  class:animated
  aria-hidden="true"
  style:height={`${height}px`}
  style:gap={`${height * 0.125}px`}
>
  {#each bars as bar (bar.ratio)}
    <span
      style:width={`${height * 0.1875}px`}
      style:height={`${height * bar.ratio}px`}
      style:opacity={bar.opacity}
    ></span>
  {/each}
</span>

<style>
  .logo {
    display: flex;
    align-items: center;
  }
  .logo span {
    display: block;
    border-radius: 2px;
    background: var(--accent);
  }
  /* scaleY (not height) keeps the layout box — and thus the silhouette —
     fixed while the visible bar length breathes around its centre.
     Incommensurate durations + negative delays keep the three bars
     permanently out of phase with each other. */
  .logo.animated span {
    animation: eq-breathe 1.9s cubic-bezier(0.45, 0, 0.55, 1) infinite alternate;
    will-change: transform;
  }
  .logo.animated span:nth-child(1) {
    animation-duration: 1.6s;
    animation-delay: -0.5s;
  }
  .logo.animated span:nth-child(2) {
    animation-duration: 2.3s;
    animation-delay: -1.3s;
  }
  .logo.animated span:nth-child(3) {
    animation-duration: 1.9s;
    animation-delay: -0.9s;
  }
  @keyframes eq-breathe {
    from {
      transform: scaleY(0.6);
    }
    to {
      transform: scaleY(1);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .logo.animated span {
      animation: none;
    }
  }
</style>
