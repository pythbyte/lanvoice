import { ipc, type DiscoveredServer } from './ipc';

export type { DiscoveredServer };

/** Scan the local subnet for LanVoice rooms. `onFound` fires live as each
 * room answers; the returned promise resolves with the full list. Rooms
 * are deduplicated by address. */
export async function scanLan(
  onFound: (server: DiscoveredServer) => void
): Promise<DiscoveredServer[]> {
  const seen = new Map<string, DiscoveredServer>();
  let unlisten: (() => void) | undefined;
  try {
    unlisten = await ipc.onLanFound((server) => {
      if (!seen.has(server.addr)) {
        seen.set(server.addr, server);
        onFound(server);
      }
    });
  } catch {
    // Live events are a nicety; the final result still arrives by invoke.
  }
  try {
    const found = await ipc.scanLan();
    for (const server of found) {
      if (!seen.has(server.addr)) {
        seen.set(server.addr, server);
        onFound(server);
      }
    }
    return [...seen.values()];
  } finally {
    unlisten?.();
  }
}
