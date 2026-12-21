import { describe, expect, it } from 'vitest';
import { chatPanelWidth, draftKey, messageLength, MESSAGE_LIMIT, roomCodeFromEntry } from './roomUi';

describe('подключение', () => {
  it.each(['abcd1234', 'ABCD-1234', 'abcd 1234', 'lanvoice://join/abcd-1234', 'https://example.org/join/abcd1234'])(
    'распознаёт код из %s', (value) => expect(roomCodeFromEntry(value)).toBe('ABCD-1234')
  );
  it.each(['192.168.1.1', '10.0.0.1:7777', 'example.org', '[::1]:7777', 'invalid!'])(
    'не путает адрес с кодом %s', (value) => expect(roomCodeFromEntry(value)).toBeNull()
  );
});

describe('панель чата', () => {
  it('сжимает сохранённую ширину, оставляя место для сцены', () => {
    expect(chatPanelWidth(1100, 250, 830)).toBe(550);
    expect(chatPanelWidth(860, 0, 830)).toBe(560);
    expect(chatPanelWidth(860, 0, null)).toBe(280);
    expect(chatPanelWidth(1700, 278, null)).toBe(420);
    expect(chatPanelWidth(2500, 278, 1900)).toBe(1000);
  });

  it('различает комнаты, каналы и ЛС, сохраняя ЛС при смене канала', () => {
    expect(draftKey('a', 'b')).not.toBe(draftKey('c', 'b'));
    expect(draftKey('a', 'b')).not.toBe(draftKey('a', 'c'));
    expect(draftKey('a', 'b')).not.toBe(draftKey('a', 'c', 'b'));
    expect(draftKey('a', 'b', 'c')).toBe(draftKey('a', 'x', 'c'));
  });

  it('считает кодовые точки после удаления крайних пробелов, как сервер', () => {
    expect(messageLength('  ' + '🚀'.repeat(MESSAGE_LIMIT) + '\n')).toBe(2000);
    expect(messageLength('я'.repeat(2001))).toBeGreaterThan(MESSAGE_LIMIT);
  });
});
