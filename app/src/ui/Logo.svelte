<script lang="ts">
  // Brand mark: three bars (little equalizer), shared by the title bar and
  // the connect screen. Geometry is traced 1:1 from the app icon
  // (src-tauri/icons/icon.png, 512px, measured): bars 49px wide on an 80px
  // pitch, heights 113/225/161, all centred on y=256, fully rounded ends
  // (rx = width/2). An SVG keeps those proportions exact at any display
  // size (22px in the title bar, 72px on the welcome screen) — the old
  // DOM-span version used narrower/thinner bars with a fixed 2px radius
  // and per-bar opacity, so it neither matched the icon nor rendered
  // evenly at small sizes. `height` is the tallest (middle) bar in px.
  // With `animated`, the bars slowly breathe via scaleY — each on its own
  // duration/phase, so they never move in lockstep (used on the connect
  // screen only; the title bar stays static).
  let { height = 16, animated = false }: { height?: number; animated?: boolean } = $props();

  const bars = [
    { x: 152, y: 200, height: 113 },
    { x: 232, y: 144, height: 225 },
    { x: 312, y: 176, height: 161 }
  ];
</script>

<svg
  class="logo"
  class:animated
  viewBox="152 144 209 225"
  style:width={`${(height * 209) / 225}px`}
  style:height={`${height}px`}
  aria-hidden="true"
>
  {#each bars as bar (bar.x)}
    <rect class="bar" x={bar.x} y={bar.y} width={49} height={bar.height} rx={24.5} />
  {/each}
</svg>

<style>
  .logo {
    display: block;
    flex: none;
  }
  .logo .bar {
    fill: var(--accent);
  }
  /* scaleY (not height) keeps the layout box — and thus the silhouette —
     fixed while the visible bar length breathes around its centre.
     transform-box: fill-box makes each rect scale around its own centre.
     Incommensurate durations + negative delays keep the three bars
     permanently out of phase with each other. */
  .logo.animated .bar {
    animation: eq-breathe 1.9s cubic-bezier(0.45, 0, 0.55, 1) infinite alternate;
    transform-box: fill-box;
    transform-origin: center;
    will-change: transform;
  }
  .logo.animated .bar:nth-child(1) {
    animation-duration: 1.6s;
    animation-delay: -0.5s;
  }
  .logo.animated .bar:nth-child(2) {
    animation-duration: 2.3s;
    animation-delay: -1.3s;
  }
  .logo.animated .bar:nth-child(3) {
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
    .logo.animated .bar {
      animation: none;
    }
  }
</style>
