import { ipc } from './ipc';
import { writable } from './store';

export interface PortRange {
  min: number;
  max: number;
}

// The native process reads this before the webview (and localStorage) exists.
export interface RtcPortSettings {
  saved: PortRange | null;
  active: PortRange | null;
  unavailable: boolean;
}

export const rtcPorts = writable<RtcPortSettings | null>(null);

export async function refreshRtcPorts(): Promise<RtcPortSettings | null> {
  if (!rtcPorts.get()) {
    try {
      const initial = await ipc.rtcPortSettings();
      if (!rtcPorts.get()) rtcPorts.set(initial);
    } catch {
      // No native runtime in a browser preview.
    }
  }
  return rtcPorts.get();
}

export function parsePortRange(first: string, last: string): PortRange | null {
  if (!/^\d{1,5}$/.test(first) || !/^\d{1,5}$/.test(last)) return null;
  const min = Number(first);
  const max = Number(last);
  return min >= 1025 && min <= max && max <= 65535 ? { min, max } : null;
}

export function samePorts(a: PortRange | null, b: PortRange | null): boolean {
  return a?.min === b?.min && a?.max === b?.max;
}
