<script lang="ts">
  let {
    name,
    src = null,
    size = 28,
    speaking = false
  }: { name: string; src?: string | null; size?: number; speaking?: boolean } = $props();

  const initial = $derived((name.trim()[0] ?? '?').toUpperCase());

  // No custom color anymore: the fallback hue is derived from the name.
  const fallback = $derived.by(() => {
    let hash = 0;
    for (const ch of name) hash = (hash * 31 + ch.charCodeAt(0)) % 360;
    return `hsl(${hash} 68% 78%)`;
  });
</script>

<span class="avatar" class:speaking style:width={`${size}px`} style:height={`${size}px`}>
  {#if src}
    <img {src} alt="" draggable="false" />
  {:else}
    <span class="initial" style:background={fallback} style:font-size={`${size * 0.4}px`}>
      {initial}
    </span>
  {/if}
</span>

<style>
  .avatar {
    flex: none;
    display: inline-block;
    border-radius: 50%;
    overflow: hidden;
    box-shadow: 0 0 0 2px transparent;
    transition: box-shadow 0.25s var(--ease-out);
  }
  .avatar.speaking {
    box-shadow:
      0 0 0 2px var(--bg-elev),
      0 0 0 4px var(--speaking),
      0 0 0 4px color-mix(in srgb, var(--speaking) 55%, transparent);
    animation: lv-speak-pulse 1.5s ease-in-out infinite;
  }
  img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .initial {
    width: 100%;
    height: 100%;
    display: grid;
    place-items: center;
    color: #1c1932;
    font-weight: 600;
  }
</style>
