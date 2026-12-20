<script lang="ts">
  let { hue = 0 }: { hue?: number } = $props();
</script>

<svg viewBox="0 0 40 40" aria-hidden="true" style:filter={`hue-rotate(${hue}deg)`}>
  <rect width="40" height="40" fill="#7369bf" />
  <circle cx="26" cy="13" r="7" fill="#ffdab9" />
  <path fill="#383968" d="m0 21 12-9 16 16L40 18v22H0Z" />
  <path fill="#1d2448" d="m0 35 10-10 6 5 15-10 9 6v14H0Z" />
  <path d="M8 8h3m-1.5-1.5v3M17 4v2" stroke="#fff" />
</svg>

<style>
  svg { width: 36px; height: 36px; flex: none; border-radius: 11px; }
</style>
