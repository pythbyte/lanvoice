<script lang="ts">
  import type { Snippet } from 'svelte';
  import { setScreenVolume, setVolume } from '../core/controller';
  import {
    bringToFront,
    updateWindow,
    WINDOW_HEADER_H,
    type WindowLayout
  } from '../core/stage';
  import { peers } from '../core/state';
  import Icon from './Icon.svelte';

  /**
   * Free-layout window shell: header (drag handle + actions), body snippet
   * and eight resize handles. The rectangle lives in stageLayout as
   * fractions of the stage canvas; during a drag/resize only this element's
   * inline style changes (transform for moves, left/top/size for resizes)
   * and the store is updated once on pointer-up — so the <video> inside is
   * never reparented by a re-render mid-gesture.
   */
  let {
    stableKey,
    title,
    meta = '',
    win,
    stageW,
    stageH,
    snap,
    peerId = '',
    volumeKey = '',
    closeTitle = 'Закрыть',
    onClose,
    onMinimize,
    onFullscreen,
    children,
    actions
  }: {
    stableKey: string;
    title: string;
    meta?: string;
    win: WindowLayout;
    stageW: number;
    stageH: number;
    snap: boolean;
    peerId?: string;
    /** Engine gain key for the header volume slider ('' = no slider). */
    volumeKey?: string;
    closeTitle?: string;
    onClose?: () => void;
    onMinimize?: () => void;
    onFullscreen?: () => void;
    children: Snippet;
    actions?: Snippet;
  } = $props();

  let el = $state<HTMLDivElement>();

  const isScreenVol = $derived(!!peerId && volumeKey === `${peerId}:screen`);
  const volume = $derived(
    peerId
      ? isScreenVol
        ? ($peers[peerId]?.screenVolume ?? 1)
        : ($peers[peerId]?.volume ?? 1)
      : 1
  );

  function onVolumeInput(value: number): void {
    if (!peerId) return;
    if (isScreenVol) setScreenVolume(peerId, value);
    else setVolume(peerId, value);
  }

  function onPip(): void {
    const v = el?.querySelector('video') as
      | (HTMLVideoElement & { requestPictureInPicture?: () => Promise<void> })
      | null;
    void v?.requestPictureInPicture?.().catch(() => undefined);
  }

  // --- drag & resize -------------------------------------------------------

  type Dir = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

  const MIN_W_PX = 180;
  const MIN_H_PX = 110;
  const SNAP_EDGE_PX = 12;
  const SNAP_GRID_PX = 16;

  interface Gesture {
    kind: 'move' | 'resize';
    dir: Dir;
    startX: number;
    startY: number;
    start: WindowLayout;
    /** Element holding pointer capture; move/up events retarget to it. */
    captureEl: HTMLElement;
    /** Candidate rect while gesturing, in fractions (committed on up). */
    candidate: { x: number; y: number; w: number; h: number } | null;
  }

  let gesture: Gesture | null = null;

  function canvasPx(): { w: number; h: number } {
    const parent = el?.parentElement;
    return {
      w: stageW > 0 ? stageW : (parent?.clientWidth ?? 0),
      h: stageH > 0 ? stageH : (parent?.clientHeight ?? 0)
    };
  }

  /** Snap a pixel coordinate: stage edges first, then the 16 px grid. */
  function snapCoord(px: number, sizePx: number, stagePx: number): number {
    if (!snap || stagePx <= 0) return px;
    if (Math.abs(px) <= SNAP_EDGE_PX) return 0;
    const far = stagePx - sizePx;
    if (Math.abs(px - far) <= SNAP_EDGE_PX) return far;
    return Math.round(px / SNAP_GRID_PX) * SNAP_GRID_PX;
  }

  function snapSize(sizePx: number, originPx: number, stagePx: number): number {
    if (!snap || stagePx <= 0) return sizePx;
    if (Math.abs(originPx + sizePx - stagePx) <= SNAP_EDGE_PX) return stagePx - originPx;
    return Math.round(sizePx / SNAP_GRID_PX) * SNAP_GRID_PX;
  }

  const clamp = (v: number, min: number, max: number) => Math.min(Math.max(v, min), Math.max(min, max));

  function beginGesture(e: PointerEvent, kind: 'move' | 'resize', dir: Dir = 'se'): void {
    if (e.button !== 0 || !el) return;
    bringToFront(stableKey);
    const captureEl = e.currentTarget as HTMLElement;
    gesture = {
      kind,
      dir,
      startX: e.clientX,
      startY: e.clientY,
      start: { ...win },
      captureEl,
      candidate: null
    };
    captureEl.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  }

  function onHeaderPointerDown(e: PointerEvent): void {
    if ((e.target as HTMLElement).closest('button, input, label, a')) return;
    beginGesture(e, 'move');
  }

  function onHandlePointerDown(e: PointerEvent, dir: Dir): void {
    beginGesture(e, 'resize', dir);
  }

  function applyCandidateToDom(c: { x: number; y: number; w: number; h: number }): void {
    if (!el) return;
    if (gesture?.kind === 'move') {
      const s = gesture.start;
      const { w: cw } = canvasPx();
      const dxPx = (c.x - s.x) * cw;
      const { h: ch } = canvasPx();
      const dyPx = (c.y - s.y) * ch;
      el.style.transform = `translate(${dxPx}px, ${dyPx}px)`;
    } else {
      el.style.left = `${c.x * 100}%`;
      el.style.top = `${c.y * 100}%`;
      el.style.width = `${c.w * 100}%`;
      el.style.height = `${c.h * 100}%`;
    }
  }

  function onPointerMove(e: PointerEvent): void {
    if (!gesture || !el) return;
    const { w: cw, h: ch } = canvasPx();
    if (cw <= 0 || ch <= 0) return;
    const s = gesture.start;
    const dx = e.clientX - gesture.startX;
    const dy = e.clientY - gesture.startY;

    if (gesture.kind === 'move') {
      let xPx = clamp(s.x * cw + dx, 0, cw - s.w * cw);
      let yPx = clamp(s.y * ch + dy, 0, ch - s.h * ch);
      xPx = snapCoord(xPx, s.w * cw, cw);
      yPx = snapCoord(yPx, s.h * ch, ch);
      xPx = clamp(xPx, 0, Math.max(0, cw - s.w * cw));
      yPx = clamp(yPx, 0, Math.max(0, ch - s.h * ch));
      gesture.candidate = { x: xPx / cw, y: yPx / ch, w: s.w, h: s.h };
    } else {
      const dir = gesture.dir;
      const hasN = dir.includes('n');
      const hasS = dir.includes('s');
      const hasE = dir.includes('e');
      const hasW = dir.includes('w');
      const sx = s.x * cw;
      const sy = s.y * ch;
      const sw = s.w * cw;
      const sh = s.h * ch;
      const sRight = sx + sw;
      const sBottom = sy + sh;

      let xPx = sx;
      let yPx = sy;
      let wPx = sw;
      let hPx = sh;
      if (hasE) wPx = sw + dx;
      if (hasS) hPx = sh + dy;
      if (hasW) {
        xPx = sx + dx;
        wPx = sw - dx;
      }
      if (hasN) {
        yPx = sy + dy;
        hPx = sh - dy;
      }

      // Minimums, keeping the anchored edge fixed.
      if (wPx < MIN_W_PX) {
        if (hasW) xPx = sRight - MIN_W_PX;
        wPx = MIN_W_PX;
      }
      if (hPx < MIN_H_PX) {
        if (hasN) yPx = sBottom - MIN_H_PX;
        hPx = MIN_H_PX;
      }

      // Snapping: moving edges (right/bottom size, top/left position).
      if (hasE) wPx = snapSize(wPx, xPx, cw);
      if (hasS) hPx = snapSize(hPx, yPx, ch);
      if (hasW) xPx = snapCoord(xPx, wPx, cw);
      if (hasN) yPx = snapCoord(yPx, hPx, ch);
      // Re-derive sizes after snapping the anchored sides.
      if (hasW) wPx = sRight - xPx;
      if (hasN) hPx = sBottom - yPx;

      // 16:9 lock applies to the video body (total height minus header).
      if (s.aspectLocked) {
        if (hasE || hasW) {
          const bodyH = (wPx * 9) / 16;
          const newH = bodyH + WINDOW_HEADER_H;
          if (hasN) yPx = sBottom - newH;
          hPx = newH;
        } else if (hasN || hasS) {
          wPx = ((hPx - WINDOW_HEADER_H) * 16) / 9;
        }
      }

      // Keep the window inside the canvas.
      wPx = clamp(wPx, MIN_W_PX, cw);
      hPx = clamp(hPx, MIN_H_PX, ch);
      xPx = clamp(xPx, 0, Math.max(0, cw - wPx));
      yPx = clamp(yPx, 0, Math.max(0, ch - hPx));
      if (hasW) wPx = sRight - xPx;
      if (hasN) hPx = sBottom - yPx;

      gesture.candidate = { x: xPx / cw, y: yPx / ch, w: wPx / cw, h: hPx / ch };
    }
    applyCandidateToDom(gesture.candidate);
  }

  function onPointerUp(e: PointerEvent): void {
    if (!gesture || !el) return;
    const g = gesture;
    gesture = null;
    el.style.transform = '';
    try {
      g.captureEl.releasePointerCapture?.(e.pointerId);
    } catch {
      // Capture was already released (e.g. element removed mid-gesture).
    }
    if (g.candidate) {
      const c = g.candidate;
      // Pin the committed rect explicitly instead of clearing the inline
      // styles: Svelte's style: directives are diffed, so a dimension that
      // did not change across the gesture (resize-preserving moves keep
      // w/h) would NOT be re-applied after a clear — the window collapsed
      // to auto size on release. Writing the candidate values (identical
      // to what the directives render) is correct in both cases.
      el.style.left = `${c.x * 100}%`;
      el.style.top = `${c.y * 100}%`;
      el.style.width = `${c.w * 100}%`;
      // Minimized windows render at auto height (header only); an inline
      // height would keep the collapsed window tall and empty.
      if (!g.start.minimized) el.style.height = `${c.h * 100}%`;
      updateWindow(stableKey, { x: c.x, y: c.y, w: c.w, h: c.h });
    }
  }

  function onHeaderDblClick(): void {
    onFullscreen?.();
  }

  const handles: Dir[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];
</script>

<div
  class="win"
  class:minimized={win.minimized}
  class:pinned={win.pinned}
  bind:this={el}
  style:left={`${win.x * 100}%`}
  style:top={`${win.y * 100}%`}
  style:width={`${win.w * 100}%`}
  style:height={win.minimized ? undefined : `${win.h * 100}%`}
  style:z-index={win.pinned ? 10000 + win.z : win.z}
  onpointerdown={() => bringToFront(stableKey)}
  role="presentation"
>
  <div
    class="win-head"
    title={title}
    role="presentation"
    onpointerdown={onHeaderPointerDown}
    onpointermove={onPointerMove}
    onpointerup={onPointerUp}
    onpointercancel={onPointerUp}
    ondblclick={onHeaderDblClick}
  >
    <span class="win-title">{title}</span>
    {#if meta && !win.minimized}
      <span class="win-meta">{meta}</span>
    {/if}
    <span class="win-spacer"></span>

    {#if actions}
      {@render actions()}
    {/if}

    {#if peerId && !win.minimized}
      <label
        class="vol"
        title={isScreenVol ? 'Громкость звука демонстрации' : 'Громкость'}
        onpointerdown={(e) => e.stopPropagation()}
      >
        <Icon name={volume === 0 ? 'volume-off' : 'volume'} size={14} />
        <input
          type="range"
          min="0"
          max="2"
          step="0.05"
          value={volume}
          oninput={(e) => onVolumeInput(Number(e.currentTarget.value))}
        />
      </label>
      <button class="win-btn" title="Картинка в картинке" onclick={onPip}>
        <Icon name="pip" size={14} />
      </button>
    {/if}

    <button
      class="win-btn"
      class:active={win.aspectLocked}
      title={win.aspectLocked
        ? 'Пропорции 16:9 зафиксированы — нажмите, чтобы снять'
        : 'Зафиксировать пропорции 16:9'}
      onclick={() => updateWindow(stableKey, { aspectLocked: !win.aspectLocked })}
    >
      <Icon name={win.aspectLocked ? 'link' : 'unlock'} size={14} />
    </button>
    <button
      class="win-btn"
      class:active={win.pinned}
      title={win.pinned ? 'Снять закрепление поверх остальных' : 'Закрепить поверх остальных окон'}
      onclick={() => updateWindow(stableKey, { pinned: !win.pinned })}
    >
      <Icon name="pin" size={14} />
    </button>

    {#if onFullscreen && !win.minimized}
      <button class="win-btn" title="Во весь экран" onclick={() => onFullscreen()}>
        <Icon name="fullscreen" size={14} />
      </button>
    {/if}
    {#if onMinimize}
      <button
        class="win-btn"
        title={win.minimized ? 'Развернуть' : 'Свернуть'}
        onclick={() => onMinimize()}
      >
        <Icon name="minimize" size={14} />
      </button>
    {/if}
    {#if onClose}
      <button class="win-btn danger" title={closeTitle} onclick={() => onClose()}>
        <Icon name="close" size={14} />
      </button>
    {/if}
  </div>

  {#if !win.minimized}
    <div class="win-body">{@render children()}</div>
    {#each handles as dir (dir)}
      <div
        class={`handle h-${dir}`}
        onpointerdown={(e) => onHandlePointerDown(e, dir)}
        onpointermove={onPointerMove}
        onpointerup={onPointerUp}
        onpointercancel={onPointerUp}
        role="presentation"
      ></div>
    {/each}
  {/if}
</div>

<style>
  .win {
    position: absolute;
    container-type: inline-size;
    display: flex;
    flex-direction: column;
    min-width: 0;
    background: #000;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    overflow: hidden;
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
    touch-action: none;
  }
  .win.minimized {
    height: auto;
  }
  .win-head {
    flex: none;
    height: 34px;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 0 6px 0 10px;
    background: var(--bg-elev);
    border-bottom: 1px solid var(--border);
    cursor: grab;
    user-select: none;
    touch-action: none;
  }
  .win-head:active {
    cursor: grabbing;
  }
  .win-title {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12px;
    font-weight: 600;
  }
  .win-meta {
    flex: none;
    color: var(--text-dim);
    font-size: 10px;
    white-space: nowrap;
  }
  .win-spacer {
    flex: 1;
  }
  .win-body {
    flex: 1;
    min-height: 0;
    position: relative;
  }
  .win-btn {
    flex: none;
    display: grid;
    place-items: center;
    width: 26px;
    height: 26px;
    padding: 0;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--text-dim);
    cursor: pointer;
  }
  .win-btn:hover {
    background: var(--bg-hover);
    color: var(--text);
  }
  .win-btn.active {
    background: color-mix(in srgb, var(--accent) 22%, transparent);
    color: var(--accent);
  }
  .win-btn.danger:hover {
    background: color-mix(in srgb, var(--danger) 22%, transparent);
    color: var(--danger);
  }
  .vol {
    flex: none;
    display: flex;
    align-items: center;
    gap: 4px;
    color: var(--text-dim);
  }
  .vol input {
    width: 62px;
    accent-color: var(--accent);
  }
  @container (max-width: 360px) {
    .vol input,
    .win-meta {
      display: none;
    }
  }
  .handle {
    position: absolute;
    z-index: 5;
    touch-action: none;
  }
  .h-n { left: 10px; right: 10px; top: -2px; height: 8px; cursor: ns-resize; }
  .h-s { left: 10px; right: 10px; bottom: -2px; height: 8px; cursor: ns-resize; }
  .h-e { top: 10px; bottom: 10px; right: -2px; width: 8px; cursor: ew-resize; }
  .h-w { top: 10px; bottom: 10px; left: -2px; width: 8px; cursor: ew-resize; }
  .h-ne { top: -3px; right: -3px; width: 14px; height: 14px; cursor: nesw-resize; }
  .h-nw { top: -3px; left: -3px; width: 14px; height: 14px; cursor: nwse-resize; }
  .h-se { bottom: -3px; right: -3px; width: 14px; height: 14px; cursor: nwse-resize; }
  .h-sw { bottom: -3px; left: -3px; width: 14px; height: 14px; cursor: nesw-resize; }
</style>
