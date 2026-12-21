import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { announceGuestReady, leaveP2pGuest, takeSuccession } from './signaling';
import { settings } from './settings';

const control = vi.hoisted(() => ({ receive: (_text: string) => {} }));
vi.mock('./ipc', () => ({
  P2P_CONTROL: '~h|',
  dropP2pTransport: vi.fn(),
  setP2pControlHandler: (handler: typeof control.receive) => { control.receive = handler; }
}));
vi.mock('./rtc', () => ({ getIceServers: () => [] }));
vi.mock('./settings', async () => {
  const { writable } = await import('./store');
  return {
    DEFAULT_SIGNALING_URL: 'ws://localhost',
    settings: writable({ localNetworkOnly: false })
  };
});
vi.mock('./state', async () => ({ peers: (await import('./store')).writable({}) }));

const code = 'ABCD-2345';
const receive = (msg: object) => control.receive(JSON.stringify(msg));
const sockets: Socket[] = [];
class Socket {
  static OPEN = 1;
  readyState = 1;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  constructor() {
    sockets.push(this);
    queueMicrotask(() => this.onopen?.());
  }
  close() { this.readyState = 3; }
  send(text: string) {
    if (JSON.parse(text).type === 'host') {
      this.onmessage?.({ data: JSON.stringify({ type: 'hosted', room: code }) });
    }
  }
}

beforeEach(() => {
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('WebSocket', Socket);
  sockets.length = 0;
  settings.update((s) => ({ ...s, localNetworkOnly: false }));
  announceGuestReady();
});

afterEach(() => {
  leaveP2pGuest();
  vi.unstubAllGlobals();
});

async function standby() {
  receive({ t: 'prepare' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  receive({ t: 'plan', code, me: true, public: true });
}

it('creates a standby room by default', async () => {
  receive({ t: 'prepare' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(sockets).toHaveLength(1);
});

it('never creates a standby room in local-network-only mode', async () => {
  settings.update((s) => ({ ...s, localNetworkOnly: true }));
  receive({ t: 'prepare' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(sockets).toHaveLength(0);
});

it('does not promote the standby on network loss', async () => {
  await standby();
  expect(takeSuccession()).toBeNull();
});

it('accepts one matching handover and takes final visibility from bye', async () => {
  await standby();
  receive({ t: 'bye', code, me: true, public: false });
  expect(takeSuccession()).toEqual({ code, me: true, public: false });
  expect(takeSuccession()).toBeNull();
});

it('cancels a public plan when the host closes access', async () => {
  await standby();
  receive({ t: 'plan', code: '', me: false });
  receive({ t: 'bye', code, me: true, public: true });
  expect(sockets[0].readyState).toBe(3);
  expect(takeSuccession()).toBeNull();
});

it('respects local-network-only enabled after preparation', async () => {
  await standby();
  settings.update((s) => ({ ...s, localNetworkOnly: true }));
  receive({ t: 'bye', code, me: true });
  expect(takeSuccession()).toBeNull();
});

it('allows a guest to follow without becoming a server', () => {
  receive({ t: 'plan', code, me: false });
  receive({ t: 'bye', code, me: false });
  expect(takeSuccession()).toEqual({ code, me: false, public: false });
  expect(sockets).toHaveLength(0);
});
