<script lang="ts">
  let {
    stream,
    label,
    mirror = false,
    wide = false
  }: { stream: MediaStream; label: string; mirror?: boolean; wide?: boolean } = $props();

  let el = $state<HTMLVideoElement>();

  $effect(() => {
    // Reassigning the same stream resets the video element and makes the
    // picture blink. The parent re-renders when speaking state changes, so
    // only touch srcObject when the stream actually changed.
    if (el && el.srcObject !== stream) el.srcObject = stream;
  });

  function fullscreen() {
    void el?.requestFullscreen?.();
  }
</script>

<div class="tile" class:wide role="presentation" ondblclick={fullscreen}>
  <video bind:this={el} autoplay playsinline muted class:mirror></video>
  <span class="label">{label}</span>
</div>

<style>
  .tile {
    position: relative;
    background: #000;
    border-radius: var(--radius);
    overflow: hidden;
    aspect-ratio: 16 / 9;
    border: 1px solid var(--border);
  }
  .tile.wide {
    grid-column: span 2;
  }
  video {
    width: 100%;
    height: 100%;
    object-fit: contain;
    display: block;
  }
  video.mirror {
    transform: scaleX(-1);
  }
  .label {
    position: absolute;
    left: 8px;
    bottom: 8px;
    padding: 3px 8px;
    border-radius: 6px;
    background: rgba(0, 0, 0, 0.6);
    color: #fff;
    font-size: 12px;
  }
</style>
