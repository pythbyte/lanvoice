import { cubicIn } from 'svelte/easing';
import type { TransitionConfig } from 'svelte/transition';

const reduceQuery =
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : null;

export function ms(value: number): number {
  return reduceQuery?.matches ? 0 : value;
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
