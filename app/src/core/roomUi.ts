import { extractRoomCodeInput } from './safe';

// Dots and port separators are meaningful, even in an IP with eight digits.
export function roomCodeFromEntry(value: string): string | null {
  const raw = extractRoomCodeInput(value);
  if (!/^[a-z0-9]{4}[- ]?[a-z0-9]{4}$/i.test(raw)) return null;
  const code = raw.toUpperCase().replace(/[- ]/, '');
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

export const CHAT_MIN = 280;
export const STAGE_MIN = 300;

export function chatPanelWidth(width: number, side: number, preferred: number | null): number {
  const max = Math.max(CHAT_MIN, Math.min(1000, width - side - STAGE_MIN));
  return Math.round(Math.min(max, Math.max(CHAT_MIN, preferred ?? Math.min(width * 0.29, 420))));
}

export function messageLength(value: string): number {
  return Array.from(value.trim()).length;
}

export const MESSAGE_LIMIT = 2000;

export function draftKey(room: string, channel: string, peer?: string): string {
  return JSON.stringify([room, peer ? 'dm' : 'channel', peer || channel]);
}
