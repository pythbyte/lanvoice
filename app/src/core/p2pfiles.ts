import { ipc, type DownloadOutcome } from './ipc';
import { tr } from './i18n';

const FRAME_PAYLOAD = 64 * 1024;
const READ_BLOCK = 1024 * 1024;
const WINDOW = 4 * 1024 * 1024;
const BUFFER_HIGH = 1024 * 1024;
const FLUSH_BYTES = 1024 * 1024;
const IDLE_TIMEOUT_MS = 30000;
const CHANNEL_WAIT_MS = 15000;
const ID_BYTES = 16;
const HEADER_BYTES = 20;
let seqCounter = 1;

interface ServeState {
  stopped: boolean;
  acked: number;
  wake: (() => void) | null;
}

interface ReceiveState {
  id: string;
  peerId: string;
  seq: number;
  dc: RTCDataChannel;
  name: string;
  hash: string;
  expectedSize: number;
  writePos: number;
  pending: Uint8Array[];
  pendingLen: number;
  chain: Promise<void>;
  finished: boolean;
  mode: 'run' | 'pause' | 'cancel';
  idleTimer: number;
  onProgress: (received: number, total: number) => void;
  resolve: (o: DownloadOutcome) => void;
  reject: (e: Error) => void;
}

type StartMode = 'pause' | 'cancel';

/** Raised inside a starting download when pause/cancel arrives before the
 * receive state exists (the DataChannel is not open yet, so there is
 * nothing to stop — the flag itself is the stop). */
class StartStopped extends Error {
  readonly mode: StartMode;
  constructor(mode: StartMode) {
    super(mode);
    this.mode = mode;
  }
}

const channels = new Map<string, RTCDataChannel>();
const serving = new Map<string, ServeState>();
const receiving = new Map<string, ReceiveState>();
/** Downloads between `p2pDownload` entry and registration in `receiving`:
 * the channel wait + `.part` open happen there, with no ReceiveState (and
 * no DataChannel) to pause/cancel yet. Flags record pause/cancel requests
 * made in that window; waitChannel and the pre-`get` check consume them. */
const starting = new Set<string>();
const startFlags = new Map<string, StartMode>();
const lowWaiters = new WeakMap<RTCDataChannel, Set<() => void>>();

function idToBytes(id: string): Uint8Array {
  const out = new Uint8Array(ID_BYTES);
  for (let i = 0; i < ID_BYTES; i++) out[i] = parseInt(id.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToId(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < ID_BYTES; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

function isToken(id: unknown): id is string {
  return typeof id === 'string' && /^[0-9a-f]{32}$/.test(id);
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function sendControl(dc: RTCDataChannel, msg: Record<string, unknown>): void {
  if (dc.readyState === 'open') dc.send(JSON.stringify(msg));
}

export function attachFileChannel(peerId: string, dc: RTCDataChannel): void {
  dc.binaryType = 'arraybuffer';
  dc.bufferedAmountLowThreshold = 256 * 1024;
  channels.set(peerId, dc);
  dc.onmessage = (e) => {
    if (typeof e.data === 'string') {
      try {
        onControl(peerId, dc, JSON.parse(e.data) as Record<string, unknown>);
      } catch {
        return;
      }
    } else if (e.data instanceof ArrayBuffer) {
      onBinary(peerId, new Uint8Array(e.data));
    }
  };
  dc.onbufferedamountlow = () => {
    lowWaiters.get(dc)?.forEach((fn) => fn());
  };
  dc.onclose = () => {
    if (channels.get(peerId) === dc) channels.delete(peerId);
    for (const rx of [...receiving.values()]) {
      if (rx.dc === dc) failReceive(rx, new Error(tr('Соединение с отправителем потеряно')));
    }
    for (const [key, st] of serving) {
      if (key.startsWith(`${peerId}:`)) {
        st.stopped = true;
        st.wake?.();
      }
    }
  };
}

async function waitChannel(peerId: string, id: string): Promise<RTCDataChannel> {
  const deadline = Date.now() + CHANNEL_WAIT_MS;
  for (;;) {
    const flag = startFlags.get(id);
    if (flag) throw new StartStopped(flag);
    const dc = channels.get(peerId);
    if (dc && dc.readyState === 'open') return dc;
    if (Date.now() > deadline) {
      throw new Error(
        tr('Нет прямого соединения с отправителем. Передача файлов онлайн работает, когда вы с ним в одном канале.')
      );
    }
    await new Promise((r) => window.setTimeout(r, 150));
  }
}

function onControl(peerId: string, dc: RTCDataChannel, msg: Record<string, unknown>): void {
  const id = msg.id;
  if (!isToken(id)) return;
  switch (msg.t) {
    case 'get':
      void serve(peerId, dc, id, Number(msg.offset) || 0, Number(msg.seq) || 0);
      break;
    case 'ack': {
      const st = serving.get(`${peerId}:${id}`);
      if (st) {
        st.acked = Math.max(st.acked, Number(msg.n) || 0);
        st.wake?.();
      }
      break;
    }
    case 'stop': {
      const st = serving.get(`${peerId}:${id}`);
      if (st) {
        st.stopped = true;
        st.wake?.();
      }
      break;
    }
    case 'meta': {
      const rx = receiving.get(id);
      if (rx && rx.peerId === peerId && rx.seq === Number(msg.seq)) {
        onMeta(rx, Number(msg.size) || 0, Number(msg.offset) || 0);
      }
      break;
    }
    case 'end': {
      const rx = receiving.get(id);
      if (rx && rx.peerId === peerId && rx.seq === Number(msg.seq)) void finishReceive(rx);
      break;
    }
    case 'err': {
      const rx = receiving.get(id);
      if (rx && rx.peerId === peerId && rx.seq === Number(msg.seq)) {
        failReceive(rx, new Error(typeof msg.m === 'string' ? msg.m : tr('Ошибка отправителя')));
      }
      break;
    }
  }
}

function waitSignal(dc: RTCDataChannel, st: ServeState): Promise<void> {
  return new Promise<void>((resolve) => {
    let waiters = lowWaiters.get(dc);
    if (!waiters) {
      waiters = new Set();
      lowWaiters.set(dc, waiters);
    }
    const set = waiters;
    const done = () => {
      window.clearTimeout(timer);
      st.wake = null;
      set.delete(done);
      resolve();
    };
    const timer = window.setTimeout(done, 500);
    st.wake = done;
    set.add(done);
  });
}

async function serve(
  peerId: string,
  dc: RTCDataChannel,
  id: string,
  offset: number,
  seq: number
): Promise<void> {
  const key = `${peerId}:${id}`;
  const prev = serving.get(key);
  if (prev) {
    prev.stopped = true;
    prev.wake?.();
  }
  const st: ServeState = { stopped: false, acked: offset, wake: null };
  serving.set(key, st);
  try {
    const size = await ipc.p2pShareSize(id);
    if (!Number.isFinite(offset) || offset < 0 || offset > size) {
      throw new Error(tr('Некорректная позиция докачки'));
    }
    sendControl(dc, { t: 'meta', id, seq, size, offset });
    const header = new Uint8Array(HEADER_BYTES);
    header.set(idToBytes(id), 0);
    new DataView(header.buffer).setUint32(ID_BYTES, seq >>> 0);
    let pos = offset;
    while (pos < size && !st.stopped && dc.readyState === 'open') {
      const block = new Uint8Array(await ipc.p2pReadShare(id, pos, READ_BLOCK));
      if (block.length === 0) throw new Error(tr('Файл изменился или стал недоступен'));
      for (let i = 0; i < block.length; i += FRAME_PAYLOAD) {
        while (
          !st.stopped &&
          dc.readyState === 'open' &&
          (pos + i - st.acked >= WINDOW || dc.bufferedAmount > BUFFER_HIGH)
        ) {
          await waitSignal(dc, st);
        }
        if (st.stopped || dc.readyState !== 'open') break;
        const part = block.subarray(i, Math.min(i + FRAME_PAYLOAD, block.length));
        const frame = new Uint8Array(HEADER_BYTES + part.length);
        frame.set(header, 0);
        frame.set(part, HEADER_BYTES);
        dc.send(frame);
      }
      pos += block.length;
    }
    if (!st.stopped) sendControl(dc, { t: 'end', id, seq });
  } catch (e) {
    sendControl(dc, { t: 'err', id, seq, m: errText(e) });
  } finally {
    if (serving.get(key) === st) serving.delete(key);
  }
}

function armIdle(rx: ReceiveState): void {
  window.clearTimeout(rx.idleTimer);
  rx.idleTimer = window.setTimeout(() => {
    failReceive(rx, new Error(tr('Отправитель не отвечает')));
  }, IDLE_TIMEOUT_MS);
}

function settle(rx: ReceiveState): void {
  rx.finished = true;
  window.clearTimeout(rx.idleTimer);
  receiving.delete(rx.id);
}

function failReceive(rx: ReceiveState, err: Error): void {
  if (rx.finished) return;
  sendControl(rx.dc, { t: 'stop', id: rx.id });
  settle(rx);
  rx.reject(err);
}

function onMeta(rx: ReceiveState, size: number, offset: number): void {
  if (rx.expectedSize > 0 && size !== rx.expectedSize) {
    failReceive(rx, new Error(tr('Размер файла у отправителя изменился')));
    return;
  }
  rx.expectedSize = size;
  rx.writePos = offset;
  armIdle(rx);
}

function onBinary(peerId: string, data: Uint8Array): void {
  if (data.length <= HEADER_BYTES) return;
  const rx = receiving.get(bytesToId(data));
  if (!rx || rx.peerId !== peerId || rx.finished || rx.mode !== 'run') return;
  const seq = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(ID_BYTES);
  if (seq !== rx.seq >>> 0) return;
  const payload = data.subarray(HEADER_BYTES);
  rx.pending.push(payload);
  rx.pendingLen += payload.length;
  armIdle(rx);
  if (rx.pendingLen >= FLUSH_BYTES) scheduleFlush(rx);
}

function scheduleFlush(rx: ReceiveState): void {
  rx.chain = rx.chain.then(() => flush(rx)).catch((e) => failReceive(rx, new Error(errText(e))));
}

async function flush(rx: ReceiveState): Promise<void> {
  if (rx.pendingLen === 0 || (rx.finished && rx.mode === 'cancel')) return;
  const total = rx.pendingLen;
  const buf = new Uint8Array(total);
  let at = 0;
  for (const chunk of rx.pending) {
    buf.set(chunk, at);
    at += chunk.length;
  }
  rx.pending = [];
  rx.pendingLen = 0;
  await ipc.p2pWritePart(rx.id, rx.writePos, buf);
  rx.writePos += total;
  rx.onProgress(rx.writePos, rx.expectedSize);
  sendControl(rx.dc, { t: 'ack', id: rx.id, n: rx.writePos });
}

async function finishReceive(rx: ReceiveState): Promise<void> {
  if (rx.finished) return;
  scheduleFlush(rx);
  await rx.chain;
  if (rx.finished) return;
  try {
    const outcome = await ipc.p2pFinishPart(rx.id, rx.name, rx.hash, rx.expectedSize);
    settle(rx);
    rx.resolve(outcome);
  } catch (e) {
    failReceive(rx, new Error(errText(e)));
  }
}

export function isP2pDownload(id: string): boolean {
  return receiving.has(id) || starting.has(id);
}

export async function pauseP2pDownload(id: string): Promise<void> {
  const rx = receiving.get(id);
  if (!rx || rx.finished) {
    if (starting.has(id)) startFlags.set(id, 'pause');
    return;
  }
  rx.mode = 'pause';
  sendControl(rx.dc, { t: 'stop', id });
  scheduleFlush(rx);
  await rx.chain;
  settle(rx);
  rx.resolve({ status: 'paused', path: '' });
}

export async function cancelP2pDownload(id: string): Promise<void> {
  const rx = receiving.get(id);
  if (!rx || rx.finished) {
    if (starting.has(id)) startFlags.set(id, 'cancel');
    return;
  }
  rx.mode = 'cancel';
  sendControl(rx.dc, { t: 'stop', id });
  rx.pending = [];
  rx.pendingLen = 0;
  await rx.chain;
  settle(rx);
  await ipc.cancelDownload(id).catch(() => undefined);
  rx.resolve({ status: 'cancelled', path: '' });
}

export async function p2pDownload(
  t: { id: string; from: string; name: string; size: number; hash: string },
  onProgress: (received: number, total: number) => void
): Promise<DownloadOutcome> {
  if (!isToken(t.id)) throw new Error(tr('Некорректный идентификатор загрузки'));
  if (receiving.has(t.id) || starting.has(t.id)) throw new Error(tr('Загрузка уже идёт'));
  starting.add(t.id);
  try {
    const dc = await waitChannel(t.from, t.id);
    const offset = await ipc.p2pBeginPart(t.id);
    // Pause/cancel may have landed while the channel / `.part` setup was
    // awaited — honour it before anything is requested from the peer.
    const flaggedAtStart = startFlags.get(t.id);
    if (flaggedAtStart) throw new StartStopped(flaggedAtStart);
    return await new Promise<DownloadOutcome>((resolve, reject) => {
      const rx: ReceiveState = {
        id: t.id,
        peerId: t.from,
        seq: seqCounter++,
        dc,
        name: t.name,
        hash: t.hash,
        expectedSize: t.size,
        writePos: offset,
        pending: [],
        pendingLen: 0,
        chain: Promise.resolve(),
        finished: false,
        mode: 'run',
        idleTimer: 0,
        onProgress,
        resolve,
        reject
      };
      receiving.set(t.id, rx);
      starting.delete(t.id);
      startFlags.delete(t.id);
      armIdle(rx);
      if (t.size > 0 && offset > t.size) {
        failReceive(rx, new Error(tr('Локальный файл докачки больше оригинала, отмените и начните заново')));
        return;
      }
      sendControl(dc, { t: 'get', id: t.id, seq: rx.seq, offset });
    });
  } catch (e) {
    starting.delete(t.id);
    const flagged = e instanceof StartStopped ? e.mode : startFlags.get(t.id);
    startFlags.delete(t.id);
    if (flagged === 'cancel') {
      // No download loop is running in Rust for a starting transfer, so
      // this only discards the leftover `.part` (from an earlier attempt
      // or the p2pBeginPart above).
      await ipc.cancelDownload(t.id).catch(() => undefined);
      return { status: 'cancelled', path: '' };
    }
    if (flagged === 'pause') return { status: 'paused', path: '' };
    throw e;
  }
}
