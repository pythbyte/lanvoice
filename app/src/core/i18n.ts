import { en } from './locales/en';
import { zh } from './locales/zh';
import { writable } from './store';
import type { Readable } from './store';

export type Locale = 'ru' | 'en' | 'zh';
export type Params = Record<string, string | number>;
export type TFn = (key: string, params?: Params) => string;

export const LOCALES: readonly { id: Locale; name: string; tag: string }[] = [
  { id: 'ru', name: 'Русский', tag: 'ru-RU' },
  { id: 'en', name: 'English', tag: 'en-US' },
  { id: 'zh', name: '中文', tag: 'zh-CN' }
];

export const DEFAULT_LOCALE: Locale = 'ru';

export const LANGUAGE_TITLE = 'Language · Язык · 语言';

const dictionaries: Record<Locale, Record<string, string>> = { ru: {}, en, zh };

export function isLocale(v: unknown): v is Locale {
  return v === 'ru' || v === 'en' || v === 'zh';
}

export function detectLocale(languages?: readonly string[]): Locale {
  const list =
    languages ?? (typeof navigator !== 'undefined' ? (navigator.languages ?? [navigator.language]) : []);
  for (const raw of list) {
    const lang = String(raw ?? '').toLowerCase();
    if (lang.startsWith('ru') || lang.startsWith('kk') || lang.startsWith('be') || lang.startsWith('ky')) {
      return 'ru';
    }
    if (lang.startsWith('zh')) return 'zh';
    if (lang.startsWith('en')) return 'en';
  }
  return 'en';
}

function interpolate(text: string, params?: Params): string {
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (whole, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : whole
  );
}

export function translate(locale: Locale, key: string, params?: Params): string {
  if (locale === 'ru') return interpolate(key, params);
  const hit = dictionaries[locale][key];
  if (hit !== undefined) return interpolate(hit, params);
  if (!params) return translateMessage(locale, key);
  return interpolate(key, params);
}

interface Pattern {
  regex: RegExp;
  names: string[];
  key: string;
}

const patternCache = new Map<Locale, Pattern[]>();

function patternsFor(locale: Locale): Pattern[] {
  let list = patternCache.get(locale);
  if (list) return list;
  list = [];
  for (const key of Object.keys(dictionaries[locale])) {
    if (!/\{\w+\}/.test(key)) continue;
    const names: string[] = [];
    let source = '';
    let last = 0;
    for (const m of key.matchAll(/\{(\w+)\}/g)) {
      source += escapeRegex(key.slice(last, m.index));
      source += '([\\s\\S]*?)';
      names.push(m[1]);
      last = (m.index ?? 0) + m[0].length;
    }
    source += escapeRegex(key.slice(last));
    list.push({ regex: new RegExp(`^${source}$`), names, key });
  }
  list.sort((a, b) => b.key.length - a.key.length);
  patternCache.set(locale, list);
  return list;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Translate a finished message coming from outside the UI (Rust errors,
 * server reasons): exact key first, then keys with {placeholders} matched
 * as patterns. Unknown text is returned unchanged. */
export function translateMessage(locale: Locale, message: string): string {
  if (locale === 'ru' || !message) return message;
  const table = dictionaries[locale];
  const direct = table[message];
  if (direct !== undefined) return direct;
  for (const p of patternsFor(locale)) {
    const m = p.regex.exec(message);
    if (!m) continue;
    const params: Params = {};
    p.names.forEach((n, i) => {
      params[n] = translateMessage(locale, m[i + 1] ?? '');
    });
    return interpolate(table[p.key], params);
  }
  return message;
}

export function dictionaryKeys(locale: Exclude<Locale, 'ru'>): string[] {
  return Object.keys(dictionaries[locale]);
}

export const locale = writable<Locale>(DEFAULT_LOCALE);

function bind(l: Locale): TFn {
  return (key, params) => translate(l, key, params);
}

let current: TFn = bind(DEFAULT_LOCALE);
const subscribers = new Set<(fn: TFn) => void>();

/** Translate a UI string; the Russian source text is the key. Usable as a
 * plain function anywhere (reads the active language at call time) and as
 * a Svelte store (`$tr('...')`) so templates re-render on language change. */
export const tr: TFn & Readable<TFn> = Object.assign(
  (key: string, params?: Params): string => translate(locale.get(), key, params),
  {
    subscribe(run: (fn: TFn) => void): () => void {
      subscribers.add(run);
      run(current);
      return () => {
        subscribers.delete(run);
      };
    }
  }
);

export function trMessage(message: string): string {
  return translateMessage(locale.get(), message);
}

let applied: Locale | null = null;

export function setLocale(next: Locale): void {
  if (applied === next) return;
  applied = next;
  locale.set(next);
  current = bind(next);
  if (typeof document !== 'undefined') document.documentElement.lang = next;
  for (const run of [...subscribers]) run(current);
}

export function localeTag(l: Locale = locale.get()): string {
  return LOCALES.find((x) => x.id === l)?.tag ?? 'ru-RU';
}
