<script lang="ts">
  import { onDestroy } from 'svelte';
  import {
    encodeAnimatedAvatar,
    encodeAvatarCrop,
    isAnimatedAvatarFile,
    loadAvatarBitmap
  } from '../core/media';
  import Avatar from './Avatar.svelte';
  import Icon from './Icon.svelte';
  import { tr } from '../core/i18n';

  // Avatar editing shared by the first-run wizard and Settings: clicking the
  // avatar (pencil badge) picks a file, then an inline crop panel (drag to
  // pan, slider/wheel to zoom) replaces the old blind centre-crop. Removal
  // is a quiet text link, and both replace/remove offer a short-lived undo.
  let {
    name,
    src = null,
    speaking = false,
    size = 84,
    onchange
  }: {
    name: string;
    src?: string | null;
    speaking?: boolean;
    size?: number;
    onchange: (avatar: string | null) => void;
  } = $props();

  const ZOOM_MIN = 1;
  const ZOOM_MAX = 3;

  let fileInput = $state<HTMLInputElement>();
  let viewportEl = $state<HTMLButtonElement>();
  let viewportSize = $state(240);
  // Raw (non-proxied) state: ImageBitmap is a host object — a deep $state
  // proxy could break canvas drawImage.
  let bitmap = $state.raw<ImageBitmap | null>(null);
  let sourceUrl = $state<string | null>(null);
  let zoom = $state(1);
  let offsetX = $state(0);
  let offsetY = $state(0);
  let dragging = $state(false);
  let error = $state('');

  let showUndo = $state(false);
  let undoText = $state('');
  let undoAvatar: string | null = null;
  let undoTimer: ReturnType<typeof setTimeout> | undefined;
  let drag: { id: number; x: number; y: number } | null = null;

  const side = $derived(bitmap ? Math.min(bitmap.width, bitmap.height) / zoom : 1);
  const scale = $derived(viewportSize / side);
  const centerX = $derived(bitmap ? bitmap.width / 2 + offsetX : 0);
  const centerY = $derived(bitmap ? bitmap.height / 2 + offsetY : 0);
  const imgLeft = $derived(viewportSize / 2 - centerX * scale);
  const imgTop = $derived(viewportSize / 2 - centerY * scale);
  const imgWidth = $derived(bitmap ? bitmap.width * scale : 0);
  const imgHeight = $derived(bitmap ? bitmap.height * scale : 0);
  const imgStyle = $derived(
    `left:${imgLeft}px;top:${imgTop}px;width:${imgWidth}px;height:${imgHeight}px;`
  );

  function miniStyle(px: number): string {
    const k = px / viewportSize;
    return `left:${imgLeft * k}px;top:${imgTop * k}px;width:${imgWidth * k}px;height:${imgHeight * k}px;`;
  }

  $effect(() => {
    if (!viewportEl) return;
    viewportSize = viewportEl.clientWidth || 240;
    const ro = new ResizeObserver(() => {
      if (viewportEl) viewportSize = viewportEl.clientWidth || 240;
    });
    ro.observe(viewportEl);
    return () => ro.disconnect();
  });

  onDestroy(() => {
    closeCrop();
    clearUndoTimer();
  });

  function clampOffsets(atZoom: number = zoom): void {
    if (!bitmap) return;
    const half = Math.min(bitmap.width, bitmap.height) / atZoom / 2;
    const cx = Math.min(Math.max(bitmap.width / 2 + offsetX, half), bitmap.width - half);
    const cy = Math.min(Math.max(bitmap.height / 2 + offsetY, half), bitmap.height - half);
    offsetX = cx - bitmap.width / 2;
    offsetY = cy - bitmap.height / 2;
  }

  function setZoom(next: number): void {
    zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, next));
    clampOffsets(zoom);
  }

  function closeCrop(): void {
    drag = null;
    dragging = false;
    if (sourceUrl) URL.revokeObjectURL(sourceUrl);
    sourceUrl = null;
    bitmap?.close();
    bitmap = null;
    zoom = 1;
    offsetX = 0;
    offsetY = 0;
  }

  function openFile(): void {
    error = '';
    fileInput?.click();
  }

  async function pick(e: Event & { currentTarget: HTMLInputElement }): Promise<void> {
    const file = e.currentTarget.files?.[0];
    e.currentTarget.value = '';
    if (!file) return;
    error = '';
    hideUndo();
    try {
      // Animated GIF/WebP: canvas re-encode would flatten it to the
      // first frame, so animated files are taken as-is (validated &
      // size-capped in encodeAnimatedAvatar) without the crop panel.
      // Display-side centre-crop happens via object-fit in Avatar.
      if (await isAnimatedAvatarFile(file)) {
        const data = await encodeAnimatedAvatar(file);
        closeCrop();
        applyAvatar(data, src ?? null, $tr('Анимированный аватар установлен'));
        return;
      }
      const loaded = await loadAvatarBitmap(file);
      closeCrop();
      bitmap = loaded;
      sourceUrl = URL.createObjectURL(file);
      zoom = 1;
      offsetX = 0;
      offsetY = 0;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }

  function clearUndoTimer(): void {
    if (undoTimer) {
      clearTimeout(undoTimer);
      undoTimer = undefined;
    }
  }

  function hideUndo(): void {
    showUndo = false;
    clearUndoTimer();
  }

  function applyAvatar(next: string | null, previous: string | null, text: string): void {
    onchange(next);
    undoAvatar = previous;
    undoText = text;
    showUndo = true;
    clearUndoTimer();
    undoTimer = setTimeout(() => {
      showUndo = false;
    }, 6000);
  }

  function removeAvatar(): void {
    if (!src) return;
    applyAvatar(null, src, $tr('Аватар удалён'));
  }

  function undo(): void {
    const previous = undoAvatar;
    hideUndo();
    onchange(previous);
  }

  function resetCrop(): void {
    setZoom(1);
    offsetX = 0;
    offsetY = 0;
  }

  function cancelCrop(): void {
    error = '';
    closeCrop();
  }

  function applyCrop(): void {
    if (!bitmap) return;
    error = '';
    try {
      const data = encodeAvatarCrop(bitmap, { zoom, offsetX, offsetY });
      const previous = src ?? null;
      closeCrop();
      applyAvatar(data, previous, $tr('Аватар изменён'));
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }

  function onPointerDown(e: PointerEvent): void {
    if (e.button !== 0) return;
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY };
    dragging = true;
    viewportEl?.setPointerCapture(e.pointerId);
  }

  function onViewportKey(e: KeyboardEvent): void {
    const step = side * 0.05;
    switch (e.key) {
      case 'ArrowLeft':
        offsetX += step;
        break;
      case 'ArrowRight':
        offsetX -= step;
        break;
      case 'ArrowUp':
        offsetY += step;
        break;
      case 'ArrowDown':
        offsetY -= step;
        break;
      case '+':
      case '=':
        setZoom(zoom * 1.1);
        return;
      case '-':
      case '_':
        setZoom(zoom * 0.9);
        return;
      default:
        return;
    }
    e.preventDefault();
    clampOffsets();
  }

  function onPointerMove(e: PointerEvent): void {
    if (!drag || drag.id !== e.pointerId) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    drag.x = e.clientX;
    drag.y = e.clientY;
    offsetX -= dx / scale;
    offsetY -= dy / scale;
    clampOffsets();
  }

  function onPointerUp(e: PointerEvent): void {
    if (drag?.id === e.pointerId) {
      drag = null;
      dragging = false;
    }
  }

  function onWheel(e: WheelEvent): void {
    setZoom(zoom * Math.exp(-e.deltaY * 0.0012));
  }
</script>

<div class="picker">
  <div class="picker-row">
    <div class="avatar-wrap" style:width={`${size}px`} style:height={`${size}px`}>
      <button
        type="button"
        class="avatar-button"
        title={$tr('Изменить аватар')}
        aria-label={$tr('Изменить аватар')}
        onclick={openFile}
      >
        <Avatar {name} {src} {size} {speaking} />
        <span class="badge" aria-hidden="true"><Icon name="pencil" size={13} /></span>
      </button>
      <input bind:this={fileInput} type="file" accept="image/*" onchange={pick} hidden />
    </div>

    <div class="avatar-side">
      <span class="dim small-text">{$tr('Нажмите на аватар, чтобы изменить')}</span>
      {#if src?.startsWith('data:image/gif')}
        <span class="dim small-text">
          {$tr('Анимированный аватар (GIF): кадрирование не применяется, картинка вписывается по центру.')}
        </span>
      {/if}
      {#if src && !bitmap}
        <button type="button" class="link-btn danger" onclick={removeAvatar}>{$tr('Убрать аватар')}</button>
      {/if}
      {#if showUndo && !bitmap}
        <span class="dim small-text">
          {undoText}.
          <button type="button" class="link-btn" onclick={undo}>{$tr('Отменить')}</button>
        </span>
      {/if}
      {#if error && !bitmap}
        <div class="error small-text">{error}</div>
      {/if}
    </div>
  </div>

  {#if bitmap && sourceUrl}
    <div class="crop-panel panel">
      <div class="crop-head">
        <b>{$tr('Кадрирование аватара')}</b>
        <span class="dim small-text">{$tr('Перетаскивайте картинку и меняйте масштаб')}</span>
      </div>
      <div class="crop-body">
        <button
          type="button"
          class="crop-viewport"
          class:dragging
          bind:this={viewportEl}
          aria-label={$tr('Кадрирование аватара: стрелки перемещают картинку, плюс и минус меняют масштаб')}
          title={$tr('Перетаскивайте картинку; стрелки — перемещение, +/− — масштаб')}
          onkeydown={onViewportKey}
          onpointerdown={onPointerDown}
          onpointermove={onPointerMove}
          onpointerup={onPointerUp}
          onpointercancel={onPointerUp}
          onwheel={onWheel}
        >
          <img src={sourceUrl} alt="" draggable="false" style={imgStyle} />
        </button>
        <div class="crop-side">
          <span class="dim small-text">{$tr('Так будет видно в чате')}</span>
          <div class="mini-row">
            {#each [44, 28] as px (px)}
              <span class="mini" style:width={`${px}px`} style:height={`${px}px`}>
                <img src={sourceUrl} alt="" draggable="false" style={miniStyle(px)} />
              </span>
            {/each}
          </div>
          <label class="zoom">
            <span class="dim small-text">{$tr('Масштаб: {percent}%', { percent: Math.round(zoom * 100) })}</span>
            <input
              type="range"
              min="100"
              max="300"
              step="1"
              value={Math.round(zoom * 100)}
              oninput={(e) => setZoom(Number(e.currentTarget.value) / 100)}
            />
          </label>
          <span class="dim small-text">{$tr('Колесо мыши над картинкой тоже меняет масштаб')}</span>
        </div>
      </div>
      {#if error}
        <div class="error small-text">{error}</div>
      {/if}
      <div class="crop-actions">
        <button class="btn small" onclick={resetCrop}>
          <Icon name="refresh" size={14} />{$tr('Сбросить')}
        </button>
        <span class="spacer"></span>
        <button class="btn small" onclick={cancelCrop}>{$tr('Отмена')}</button>
        <button class="btn small primary" onclick={applyCrop}>
          <Icon name="check" size={14} />{$tr('Готово')}
        </button>
      </div>
    </div>
  {/if}
</div>

<style>
  .picker {
    width: 100%;
    min-width: 0;
  }
  .picker-row {
    display: flex;
    align-items: center;
    gap: 14px;
  }
  .avatar-wrap {
    flex: none;
    position: relative;
  }
  .avatar-button {
    display: block;
    padding: 0;
    border: 0;
    background: none;
    border-radius: 50%;
    line-height: 0;
    cursor: pointer;
    position: relative;
  }
  .badge {
    position: absolute;
    right: -2px;
    bottom: -2px;
    width: 26px;
    height: 26px;
    border-radius: 50%;
    display: grid;
    place-items: center;
    background: var(--bg-elev);
    border: 1px solid var(--border);
    color: var(--text);
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.35);
    pointer-events: none;
    transition:
      border-color 0.12s,
      color 0.12s;
  }
  .avatar-button:hover .badge {
    border-color: var(--accent);
    color: var(--accent);
  }
  .avatar-side {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 4px;
    min-width: 0;
  }
  .link-btn {
    padding: 0;
    border: 0;
    background: none;
    color: var(--text-dim);
    font-size: 12px;
    cursor: pointer;
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  .link-btn:hover {
    color: var(--accent);
  }
  .link-btn.danger:hover {
    color: var(--danger);
  }
  .small-text {
    font-size: 13px;
  }
  .crop-panel {
    margin-top: 14px;
    padding: 14px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    background: var(--bg-input);
  }
  .crop-head {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .crop-body {
    display: flex;
    gap: 16px;
    align-items: flex-start;
    flex-wrap: wrap;
  }
  .crop-viewport {
    position: relative;
    display: block;
    padding: 0;
    border: 0;
    appearance: none;
    width: min(240px, 100%);
    aspect-ratio: 1;
    flex: none;
    border-radius: 50%;
    overflow: hidden;
    background: #000;
    outline: 1px solid var(--border);
    outline-offset: -1px;
    cursor: grab;
    touch-action: none;
  }
  .crop-viewport.dragging {
    cursor: grabbing;
  }
  .crop-viewport img,
  .mini img {
    position: absolute;
    max-width: none;
    user-select: none;
    -webkit-user-drag: none;
  }
  .crop-side {
    display: flex;
    flex-direction: column;
    gap: 10px;
    flex: 1;
    min-width: 180px;
  }
  .mini-row {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .mini {
    position: relative;
    overflow: hidden;
    border-radius: 50%;
    background: #000;
    flex: none;
    outline: 1px solid var(--border);
    outline-offset: -1px;
  }
  .zoom {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .zoom input[type='range'] {
    width: 100%;
    accent-color: var(--accent);
  }
  .crop-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .spacer {
    flex: 1;
  }
</style>
