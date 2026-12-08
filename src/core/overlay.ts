import { isTauri } from '@tauri-apps/api/core';
import { emitTo, listen } from '@tauri-apps/api/event';
import type { ThemeId } from '../theme/themes';
import { ipc } from './ipc';
import { settings } from './settings';
import { local, peerStats, peers, session } from './state';

/**
 * Main-window side of the participants overlay.
 *
 * The overlay (label `overlay`) is a separate, transparent, always-on-top
 * WebView window rendering `ui/Overlay.svelte`. A `MediaStream` cannot cross
 * into another WebView document, so the overlay shows avatars + status only
 * (speaking ring, mute/deafen, camera/screen badges) — the same data the
 * channel tree renders. This module builds a snapshot of the *current
 * channel* from the shared stores (mirroring ChannelTree's `me` + members
 * derivation) and pushes it to the overlay window through the `overlay-state`
 * event, diffed like the tray sync in controller.ts. Window visibility /
 * placement / click-through go through the Rust `overlay_apply` /
 * `overlay_resize` commands (see src-tauri/src/overlay.rs).
 *
 * Avatar payloads can be tens of KB (data URLs) while `speaking` flips every
 * few seconds, so avatars are sent delta-style: `avatar: undefined` means
 * "unchanged — keep what you have", an explicit string/null means changed.
 * The delta cache must mirror what the overlay actually renders: entries for
 * participants absent from the current snapshot are pruned (their next
 * appearance sends the full avatar again — the overlay emptied its state
 * for them meanwhile), a forced resync (overlay-ready, post-show resends)
 * clears the cache outright, and a failed emit un-marks the avatars it
 * carried so the next sync retries them in full.
 */

export interface OverlayParticipant {
  key: string;
  name: string;
  /** Delta-encoded: absent = unchanged (overlay keeps its cached copy). */
  avatar?: string | null;
  speaking: boolean;
  muted: boolean;
  deafened: boolean;
  serverMuted: boolean;
  localMuted: boolean;
  camera: boolean;
  screen: boolean;
  admin: boolean;
  isSelf: boolean;
  pingMs: number | null;
}

export interface OverlaySnapshot {
  participants: OverlayParticipant[];
  theme: ThemeId;
  opacity: number;
  clickThrough: boolean;
}

/** Must match the overlay window width in tauri.conf.json. */
export const OVERLAY_WIDTH = 256;
/** Drag-handle strip height, only present in interactive mode. */
const HEADER_H = 26;
/* Total vertical padding inside the window: panel border (2) + panel
   padding (12) + .list block padding in Overlay.svelte (8). The list
   padding gives the speaking ring's pulse halo room: the halo spreads
   8px around the 26px avatar, but a 36px row only leaves 5px above and
   below it, so without the padding .list's overflow:hidden clipped the
   ring on the first/last row (visible already with a single user). */
const PAD = 22;
const ROW_H = 36;
const ROW_GAP = 2;
const MAX_H = 560;

/** Logical window height for `count` rows (header only when interactive). */
export function overlayWindowHeight(count: number, clickThrough: boolean): number {
  if (count <= 0) return PAD + ROW_H;
  const rows = count * ROW_H + (count - 1) * ROW_GAP;
  return Math.min(MAX_H, PAD + rows + (clickThrough ? 0 : HEADER_H));
}

function buildParticipants(): OverlayParticipant[] {
  const ses = session.get();
  if (ses.status !== 'online' && ses.status !== 'reconnecting') return [];
  const loc = local.get();
  const set = settings.get();
  const list: OverlayParticipant[] = [
    {
      key: `self:${set.clientId || ses.meId}`,
      name: ses.meName || set.name,
      avatar: set.avatar,
      speaking: loc.speaking,
      muted: loc.muted || loc.deafened,
      deafened: loc.deafened,
      serverMuted: ses.serverMuted,
      localMuted: false,
      camera: loc.cam !== null,
      screen: loc.screen !== null,
      admin: ses.admin,
      isSelf: true,
      pingMs: null
    }
  ];
  const stats = peerStats.get();
  for (const p of Object.values(peers.get())) {
    if (p.channel !== ses.channel) continue;
    const rtt = stats[p.id]?.rttMs ?? null;
    list.push({
      key: p.clientId || p.id,
      name: p.name,
      avatar: p.avatar,
      speaking: p.speaking,
      muted: p.state.muted,
      deafened: p.state.deafened,
      serverMuted: p.serverMuted,
      localMuted: p.localMuted,
      camera: p.state.camera,
      screen: p.state.screen,
      admin: p.admin,
      isSelf: false,
      pingMs: rtt === null ? null : Math.round(rtt)
    });
  }
  return list;
}

/** Replace each avatar with `undefined` when it equals the last-sent one.
 * Absent participants are pruned first: the overlay drops its cached copy
 * the moment a snapshot omits them (overlay off, room/channel left), so
 * keeping their entry here would make their reappearance delta-encoded
 * against a state the overlay no longer has — the avatar would never come
 * back (initial-letter fallback forever). */
const sentAvatars = new Map<string, string | null>();

function applyAvatarDeltas(list: OverlayParticipant[]): OverlayParticipant[] {
  const seen = new Set(list.map((p) => p.key));
  for (const key of [...sentAvatars.keys()]) {
    if (!seen.has(key)) sentAvatars.delete(key);
  }
  return list.map((p) => {
    const raw = p.avatar ?? null;
    if (sentAvatars.has(p.key) && sentAvatars.get(p.key) === raw) {
      return { ...p, avatar: undefined };
    }
    sentAvatars.set(p.key, raw);
    return p;
  });
}

let lastApplyKey = '';
let lastJson = '';
let lastHeight = 0;
let resendTimers: number[] = [];

function clearResendTimers(): void {
  for (const t of resendTimers) window.clearTimeout(t);
  resendTimers = [];
}

function syncOverlay(force = false, fullAvatars = false): void {
  if (!isTauri()) return;
  const set = settings.get();
  const ses = session.get();
  const online = ses.status === 'online' || ses.status === 'reconnecting';
  const visible = set.overlayEnabled && online;
  const participants = visible ? buildParticipants() : [];
  const height = overlayWindowHeight(participants.length, set.overlayClickThrough);

  const applyKey = `${visible}|${set.overlayPosition}|${set.overlayClickThrough}`;
  if (force || applyKey !== lastApplyKey) {
    lastApplyKey = applyKey;
    lastHeight = height;
    void ipc
      .overlayApply(visible, set.overlayClickThrough, set.overlayPosition, OVERLAY_WIDTH, height)
      .catch((e) => console.error('overlay apply failed', e));
    // The overlay webview may still be loading its listener when the first
    // snapshot goes out (startup race): resend shortly after showing. The
    // overlay-ready handshake covers reloads; these cover the race — and
    // must resend FULL avatars, since a delta resend against a listener
    // that missed the original would still leave it without avatars.
    clearResendTimers();
    if (visible) {
      // First resend is early on purpose: if the snapshot above raced the
      // webview listener, participants would otherwise only fill in at
      // 350ms and the hotkey would feel laggy.
      resendTimers = [80, 1200].map((ms) =>
        window.setTimeout(() => {
          lastJson = '';
          syncOverlay(false, true);
        }, ms)
      );
    }
  } else if (visible && height !== lastHeight) {
    // Participant count changed: resize in place, anchored to the corner
    // edge (a dragged overlay keeps its spot).
    lastHeight = height;
    void ipc
      .overlayResize(set.overlayPosition, OVERLAY_WIDTH, height)
      .catch((e) => console.error('overlay resize failed', e));
  }

  if (force || fullAvatars) {
    sentAvatars.clear();
    lastJson = '';
  }
  const snapshot: OverlaySnapshot = {
    participants: applyAvatarDeltas(participants),
    theme: set.theme,
    opacity: set.overlayOpacity,
    clickThrough: set.overlayClickThrough
  };
  const json = JSON.stringify(snapshot);
  if (json === lastJson) return;
  lastJson = json;
  void emitTo('overlay', 'overlay-state', snapshot).catch(() => {
    // Delivery failed: the delta cache must not claim these avatars were
    // sent, or the overlay would keep its (empty) fallback forever.
    lastJson = '';
    for (const p of snapshot.participants) {
      if (p.avatar !== undefined) sentAvatars.delete(p.key);
    }
  });
}

/** Wire the stores to the overlay. Call once, from the main window only. */
export function startOverlaySync(): void {
  if (!isTauri()) return;
  for (const store of [peers, peerStats, session, local, settings]) {
    store.subscribe(() => syncOverlay());
  }
  // The overlay announces itself on mount/reload: full resync (avatars
  // included) so a late listener never stares at an empty list. Visibility
  // is re-applied too — the fresh window may have booted hidden while the
  // main window already wants it shown.
  void listen('overlay-ready', () => {
    lastApplyKey = '';
    syncOverlay(true);
  }).catch(() => undefined);
}
