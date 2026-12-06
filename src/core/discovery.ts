import { ipc, type DiscoveredServer } from './ipc';

export type { DiscoveredServer };

/** Scan the local subnet for LanVoice rooms. `onFound` fires live as each
 * room answers; the returned promise resolves with the full list. Rooms
 * are deduplicated by server instance id when advertised (one server
 * answers on every interface address), otherwise by address. The Rust
 * side already dedupes; this is a safety net for live events. */
export async function scanLan(
  onFound: (server: DiscoveredServer) => void
): Promise<DiscoveredServer[]> {
  const keyOf = (server: DiscoveredServer): string =>
    server.instance_id ? `id:${server.instance_id}` : server.addr;
  const seen = new Map<string, DiscoveredServer>();
  let unlisten: (() => void) | undefined;
  try {
    unlisten = await ipc.onLanFound((server) => {
      const key = keyOf(server);
      if (!seen.has(key)) {
        seen.set(key, server);
        onFound(server);
      }
    });
  } catch {
    // Live events are a nicety; the final result still arrives by invoke.
  }
  try {
    const found = await ipc.scanLan();
    for (const server of found) {
      const key = keyOf(server);
      if (!seen.has(key)) {
        seen.set(key, server);
        onFound(server);
      }
    }
    return [...seen.values()];
  } finally {
    unlisten?.();
  }
}
