import { writable } from './store';
import { ipc } from './ipc';

/** Debug-key gate: `true` when a `debug.key` file sits next to the
 * executable (presence only, content is irrelevant). Developer mode —
 * and with it every debug surface and the experimental features —
 * stays inert while this is false, even if the stored `developerMode`
 * setting is on. Refreshed once at startup from the Rust side. */
export const debugKeyPresent = writable<boolean>(false);

export async function refreshDebugKey(): Promise<void> {
  try {
    debugKeyPresent.set(await ipc.debugKeyPresent());
  } catch {
    debugKeyPresent.set(false);
  }
}
