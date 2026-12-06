import { save } from '@tauri-apps/plugin-dialog';
import { ipc } from './ipc';

// File wrappers around the manual P2P codes: an invite file carries the
// host's offer code to the guest, an answer file carries the guest's
// answer code back. The codes themselves are unchanged (see p2p.ts);
// the files just save humans from copying hundreds of characters through
// a messenger and let the app validate type/pairing before applying them.

export interface InviteFileData {
  code: string;
  pairId?: string;
  roomName?: string;
  createdAt?: number;
}

export interface AnswerFileData {
  code: string;
  pairId?: string;
  createdAt?: number;
}

const INVITE_TYPE = 'lanvoice-invite';
const ANSWER_TYPE = 'lanvoice-answer';

function parseLanVoiceFile(
  text: string,
  expectedType: string,
  wrongTypeMessage: string
): InviteFileData {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(
      'Это не файл LanVoice: не удалось прочитать его содержимое (нужен .lvinvite, сохранённый из приложения)'
    );
  }
  if (!data || typeof data !== 'object') {
    throw new Error('Это не файл LanVoice');
  }
  const record = data as Record<string, unknown>;
  if (record.type !== expectedType) {
    throw new Error(wrongTypeMessage);
  }
  if (record.version !== 1) {
    throw new Error('Неподдерживаемая версия файла LanVoice');
  }
  if (typeof record.code !== 'string' || !record.code.trim()) {
    throw new Error('В файле нет кода подключения');
  }
  return {
    code: record.code.trim(),
    pairId: typeof record.pairId === 'string' && record.pairId ? record.pairId : undefined,
    roomName:
      typeof record.roomName === 'string' && record.roomName
        ? record.roomName.slice(0, 64)
        : undefined,
    createdAt: typeof record.createdAt === 'number' ? record.createdAt : undefined
  };
}

export function parseInviteFile(text: string): InviteFileData {
  return parseLanVoiceFile(
    text,
    INVITE_TYPE,
    'Это не файл приглашения LanVoice (пришлите файл, который приложение сохраняло у хоста)'
  );
}

export function parseAnswerFile(text: string): AnswerFileData {
  return parseLanVoiceFile(
    text,
    ANSWER_TYPE,
    'Это не ответный файл LanVoice (пришлите файл, который приложение сохраняло у друга)'
  );
}

/** Ask where to save via the system dialog, then write through the Rust
 * `save_text_file` command. Returns false when the user cancelled. */
async function saveLanVoiceFile(
  defaultPath: string,
  payload: Record<string, unknown>
): Promise<boolean> {
  const path = await save({
    defaultPath,
    filters: [{ name: 'Приглашение LanVoice', extensions: ['lvinvite'] }]
  });
  if (!path || Array.isArray(path)) return false;
  await ipc.saveTextFile(path, JSON.stringify(payload, null, 2) + '\n');
  return true;
}

export async function downloadInviteFile(args: {
  code: string;
  pairId: string;
  roomName?: string;
  createdAt?: number;
}): Promise<boolean> {
  return saveLanVoiceFile('lanvoice-invite.lvinvite', {
    type: INVITE_TYPE,
    version: 1,
    pairId: args.pairId,
    ...(args.roomName ? { roomName: args.roomName } : {}),
    createdAt: args.createdAt ?? Date.now(),
    code: args.code
  });
}

export async function downloadAnswerFile(args: {
  code: string;
  pairId?: string;
}): Promise<boolean> {
  return saveLanVoiceFile('lanvoice-answer.lvinvite', {
    type: ANSWER_TYPE,
    version: 1,
    ...(args.pairId ? { pairId: args.pairId } : {}),
    createdAt: Date.now(),
    code: args.code
  });
}
