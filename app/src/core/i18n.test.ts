import { describe, expect, it } from 'vitest';
import {
  detectLocale,
  dictionaryKeys,
  isLocale,
  LOCALES,
  translate,
  translateMessage
} from './i18n';
import { en } from './locales/en';
import { zh } from './locales/zh';

const sources = import.meta.glob('../**/*.{ts,svelte}', {
  query: '?raw',
  import: 'default',
  eager: true
}) as Record<string, string>;

const placeholders = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort();

const STATIC_KEYS = [
  'Закрыть',
  'Войти',
  'Создать',
  'Бирюзовая',
  'Зелёная',
  'Красная',
  'Оранжевая',
  'Розовая',
  'Синяя',
  'Стандартная — цвета текущей темы',
  'Фиолетовая',
  'Камера',
  'Микрофон',
  'Другие участники смогут видеть ваше видео, когда вы включите камеру в комнате.',
  'Без микрофона вас не будут слышать в голосовой комнате.',
  'Микрофон вкл/выкл',
  'Звук вкл/выкл',
  'Оверлей участников вкл/выкл',
  'Звук',
  'Клавиши',
  'Оформление',
  'Профиль',
  'Сеть',
  'Сетка',
  'Свободно',
  'Фокус',
  'Колесо мыши (СКМ)',
  'Мышь: назад (X1)',
  'Мышь: вперёд (X2)',
  'Низкое',
  'Среднее',
  'Высокое',
  'Максимальное',
  'Включён режим «только локальная сеть»: онлайн-комнаты по коду недоступны',
  '[стикер не сохранён в истории]',
  'Лобби'
];

function themeLabels(): string[] {
  const text = sources['../theme/themes.ts'] ?? '';
  return [...text.matchAll(/label: '([^']*[А-Яа-яЁё][^']*)'/g)].map((m) => m[1]);
}

function usedKeys(): Map<string, string> {
  const found = new Map<string, string>();
  const call = /\btr\(\s*'((?:[^'\\]|\\.)*)'/g;
  for (const [file, text] of Object.entries(sources)) {
    if (file.endsWith('.test.ts') || file.endsWith('/i18n.ts') || file.includes('/locales/')) continue;
    for (const m of text.matchAll(call)) {
      const key = m[1].replace(/\\'/g, "'").replace(/\\\\/g, '\\').replace(/\\n/g, '\n');
      if (/[А-Яа-яЁё]/.test(key)) found.set(key, file);
    }
  }
  return found;
}

describe('dictionaries', () => {
  it('have identical key sets', () => {
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort());
    expect(dictionaryKeys('en').length).toBe(dictionaryKeys('zh').length);
  });

  it('keep the same placeholders as the Russian key', () => {
    for (const [key, value] of Object.entries(en)) expect(placeholders(value), key).toEqual(placeholders(key));
    for (const [key, value] of Object.entries(zh)) expect(placeholders(value), key).toEqual(placeholders(key));
  });

  it('never leave a translation empty or Russian', () => {
    for (const table of [en, zh]) {
      for (const [key, value] of Object.entries(table)) {
        expect(value.trim().length, key).toBeGreaterThan(0);
        expect(/[А-Яа-яЁё]/.test(value), key).toBe(false);
      }
    }
  });

  it('cover every tr() key used in the sources', () => {
    const missing = [...usedKeys()].filter(([key]) => !(key in en) || !(key in zh));
    expect(missing.map(([key, file]) => `${file}: ${key}`)).toEqual([]);
  });

  it('cover the static labels rendered through tr()', () => {
    for (const key of [...STATIC_KEYS, ...themeLabels()]) {
      expect(key in en, key).toBe(true);
      expect(key in zh, key).toBe(true);
    }
  });
});

describe('translate', () => {
  it('returns the Russian source for ru and interpolates', () => {
    expect(translate('ru', '{name} подключился', { name: 'Аня' })).toBe('Аня подключился');
  });

  it('translates and interpolates for en and zh', () => {
    expect(translate('en', '{name} подключился', { name: 'Ann' })).toBe('Ann connected');
    expect(translate('zh', '{name} подключился', { name: 'Ann' })).toBe('Ann 已连接');
  });

  it('falls back to the key for unknown text', () => {
    expect(translate('en', 'нет такого ключа')).toBe('нет такого ключа');
    expect(translate('zh', 'нет {x}', { x: 1 })).toBe('нет 1');
  });

  it('does not re-expand placeholders found inside parameter values', () => {
    expect(translate('en', '{name} подключился', { name: '{name}' })).toBe('{name} connected');
  });

  it('keeps unknown placeholders untouched', () => {
    expect(translate('en', '{name} подключился', {})).toBe('{name} connected');
  });
});

describe('translateMessage', () => {
  it('translates exact messages from Rust and the server', () => {
    expect(translateMessage('en', 'Неверный пароль')).toBe('Wrong password');
    expect(translateMessage('zh', 'Комната переполнена')).toBe('房间已满');
  });

  it('matches messages with placeholders', () => {
    expect(translateMessage('en', 'Не удалось подключиться: connection refused')).toBe(
      "Couldn't connect: connection refused"
    );
    expect(translateMessage('en', 'Не удалось занять порт 7777: busy')).toBe("Couldn't bind port 7777: busy");
    expect(translateMessage('en', 'Сервер ответил 503')).toBe('The server replied 503');
  });

  it('translates nested known fragments inside parameters', () => {
    expect(translateMessage('en', 'Не удалось подключиться: Таймаут подключения')).toBe(
      "Couldn't connect: Connection timed out"
    );
  });

  it('leaves Russian untouched and unknown text unchanged', () => {
    expect(translateMessage('ru', 'Неверный пароль')).toBe('Неверный пароль');
    expect(translateMessage('en', 'Something else')).toBe('Something else');
    expect(translateMessage('en', '')).toBe('');
  });

  it('is used by translate() for dynamic messages without params', () => {
    expect(translate('en', 'Не удалось подключиться: Адрес не найден')).toBe(
      "Couldn't connect: Address not found"
    );
  });
});

describe('locale helpers', () => {
  it('detects the language from the browser list', () => {
    expect(detectLocale(['ru-RU', 'en-US'])).toBe('ru');
    expect(detectLocale(['kk-KZ'])).toBe('ru');
    expect(detectLocale(['zh-CN'])).toBe('zh');
    expect(detectLocale(['zh-TW', 'en'])).toBe('zh');
    expect(detectLocale(['en-GB'])).toBe('en');
    expect(detectLocale(['de-DE', 'ru'])).toBe('ru');
    expect(detectLocale(['de-DE'])).toBe('en');
    expect(detectLocale([])).toBe('en');
  });

  it('validates locale ids', () => {
    expect(LOCALES.every((l) => isLocale(l.id))).toBe(true);
    expect(isLocale('fr')).toBe(false);
    expect(isLocale(undefined)).toBe(false);
  });
});
