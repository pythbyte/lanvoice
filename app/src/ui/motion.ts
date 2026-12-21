import { cubicIn } from 'svelte/easing';
import type { TransitionConfig } from 'svelte/transition';

const reduceQuery =
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : null;

export function ms(value: number): number {
  return reduceQuery?.matches ? 0 : value;
}

export async function closeDialog(dialog: HTMLDialogElement): Promise<void> {
  if (!dialog.open || dialog.hasAttribute('data-closing')) return;
  if (reduceQuery?.matches) {
    dialog.close();
    return;
  }

  // Start from the current frame if the user closes during the entrance.
  const { opacity, transform } = getComputedStyle(dialog);
  dialog.style.setProperty('--dialog-exit-opacity', opacity);
  dialog.style.setProperty('--dialog-exit-transform', transform);
  dialog.style.setProperty('--dialog-backdrop-exit-opacity', getComputedStyle(dialog, '::backdrop').opacity);
  dialog.dataset.closing = '';

  const exit = dialog.getAnimations().find(
    (animation) => animation instanceof CSSAnimation && animation.animationName === 'lv-dialog-out'
  );
  // A parent can remove the dialog during the exit, which cancels the animation.
  await exit?.finished.catch(() => undefined);
  if (dialog.isConnected && dialog.open) dialog.close();
  delete dialog.dataset.closing;
  dialog.style.removeProperty('--dialog-exit-opacity');
  dialog.style.removeProperty('--dialog-exit-transform');
  dialog.style.removeProperty('--dialog-backdrop-exit-opacity');
}

export function cancelDialog(event: Event & { currentTarget: HTMLDialogElement }): void {
  event.preventDefault();
  void closeDialog(event.currentTarget);
}

export function leave(
  node: HTMLElement,
  params: { duration?: number; x?: number } = {}
): TransitionConfig {
  const { duration = 200, x = -14 } = params;
  const top = node.offsetTop;
  const left = node.offsetLeft;
  const width = node.offsetWidth;
  const height = node.offsetHeight;
  node.style.position = 'absolute';
  node.style.margin = '0';
  node.style.top = `${top}px`;
  node.style.left = `${left}px`;
  node.style.width = `${width}px`;
  node.style.height = `${height}px`;
  node.style.pointerEvents = 'none';
  return {
    duration: ms(duration),
    easing: cubicIn,
    css: (t) => `opacity:${t};transform:translateX(${(1 - t) * x}px)`
  };
}

export function leaveScreen(node: HTMLElement, params: { duration?: number } = {}): TransitionConfig {
  const { duration = 170 } = params;
  node.style.position = 'absolute';
  node.style.inset = '0';
  node.style.pointerEvents = 'none';
  return {
    duration: ms(duration),
    easing: cubicIn,
    css: (t) => `opacity:${t}`
  };
}

export function sheetOut(node: HTMLElement, params: { duration?: number } = {}): TransitionConfig {
  const { duration = 220 } = params;
  return {
    duration: ms(duration),
    easing: cubicIn,
    css: (t) => `opacity:${t};transform:translateX(-50%) translateY(${(1 - t) * 16}px)`
  };
}
