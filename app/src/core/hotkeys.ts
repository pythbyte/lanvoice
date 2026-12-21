import { listen } from '@tauri-apps/api/event';
import type { UnlistenFn } from '@tauri-apps/api/event';
import { register, unregisterAll } from '@tauri-apps/plugin-global-shortcut';
import { ipc } from './ipc';
import { tr } from './i18n';

export interface Binding {
  combo: string;
  down?: () => void;
  up?: () => void;
}

interface MouseEventPayload {
  button: number;
  pressed: boolean;
}

const MOUSE_LABELS: Record<string, string> = {
  Mouse3: 'Колесо мыши (СКМ)',
  Mouse4: 'Мышь: назад (X1)',
  Mouse5: 'Мышь: вперёд (X2)'
};

const mouseBindings = new Map<string, Binding[]>();
let mouseListener: Promise<UnlistenFn> | null = null;

export function isMouseCombo(combo: string): boolean {
  return combo.startsWith('Mouse');
}

export function formatCombo(combo: string): string {
  if (!combo) return tr('Не назначено');
  if (MOUSE_LABELS[combo]) return tr(MOUSE_LABELS[combo]);
  return combo
    .replace(/Key([A-Z])/g, '$1')
    .replace(/Digit(\d)/g, '$1')
    .replace(/Control/g, 'Ctrl')
    .split('+')
    .join(' + ');
}

function ensureMouseListener(): void {
  if (mouseListener) return;
  mouseListener = listen<MouseEventPayload>('mouse-button', (e) => {
    const list = mouseBindings.get(`Mouse${e.payload.button}`);
    if (!list) return;
    for (const b of list) {
      if (e.payload.pressed) b.down?.();
      else b.up?.();
    }
  });
}

let captureCount = 0;
let hookEnabled = false;

function syncMouseHook(): void {
  const wanted = mouseBindings.size > 0 || captureCount > 0;
  if (wanted === hookEnabled) return;
  hookEnabled = wanted;
  void ipc.setMouseHook(wanted).catch(() => {
    hookEnabled = !wanted;
  });
}

export function onMouseButton(cb: (combo: string) => void): Promise<UnlistenFn> {
  captureCount += 1;
  syncMouseHook();
  const attached = listen<MouseEventPayload>('mouse-button', (e) => {
    if (e.payload.pressed) cb(`Mouse${e.payload.button}`);
  });
  return attached.then((unlisten) => () => {
    unlisten();
    captureCount = Math.max(0, captureCount - 1);
    syncMouseHook();
  });
}

// Serialize (un)registration: overlapping apply/clear calls would race on
// unregisterAll() + register() and could drop each other's bindings.
let bindingsQueue: Promise<void> = Promise.resolve();

function serialized<T>(op: () => Promise<T>): Promise<T> {
  const run = bindingsQueue.then(op);
  bindingsQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

export async function applyBindings(list: Binding[]): Promise<string[]> {
  return serialized(() => applyBindingsLocked(list));
}

async function applyBindingsLocked(list: Binding[]): Promise<string[]> {
  await clearBindingsLocked();
  const grouped = new Map<string, Binding[]>();
  for (const b of list) {
    if (!b.combo) continue;
    grouped.set(b.combo, [...(grouped.get(b.combo) ?? []), b]);
  }
  const failed: string[] = [];
  for (const [combo, bindings] of grouped) {
    if (isMouseCombo(combo)) {
      mouseBindings.set(combo, bindings);
      continue;
    }
    try {
      await register(combo, (e) => {
        for (const b of bindings) {
          if (e.state === 'Pressed') b.down?.();
          else if (e.state === 'Released') b.up?.();
        }
      });
    } catch {
      failed.push(combo);
    }
  }
  if (mouseBindings.size > 0) ensureMouseListener();
  syncMouseHook();
  return failed;
}

export async function clearBindings(): Promise<void> {
  return serialized(async () => {
    await clearBindingsLocked();
    syncMouseHook();
  });
}

async function clearBindingsLocked(): Promise<void> {
  mouseBindings.clear();
  try {
    await unregisterAll();
  } catch {
    return;
  }
}
