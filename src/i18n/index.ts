import { vi } from './locales/vi.js';
import { zh } from './locales/zh.js';
import { ko } from './locales/ko.js';
import { ja } from './locales/ja.js';

/**
 * Interface translations. The English text is the message key (gettext style): `t('Start all')`.
 * A catalog maps that English text to the translation; a missing entry falls back to English.
 * Placeholders are written `{name}` in both the key and the translation, and filled from `vars`.
 */
export const locales = ['en', 'vi', 'zh', 'ko', 'ja'] as const;
export type Locale = typeof locales[number];
export type Messages = Readonly<Record<string, string>>;

/** Each language's own name, so a reader can find theirs whatever language the page is in. */
export const localeNames: Readonly<Record<Locale, string>> = { en: 'English', vi: 'Tiếng Việt', zh: '简体中文', ko: '한국어', ja: '日本語' };

const catalogs: Readonly<Record<Locale, Messages>> = { en: {}, vi, zh, ko, ja };

export function isLocale(value: unknown): value is Locale { return typeof value === 'string' && (locales as readonly string[]).includes(value); }

/** The catalog for a locale: English text to translated text. English has none. */
export function messagesFor(locale: Locale): Messages { return catalogs[locale]; }

/** Picks the first supported language from a preference list such as an Accept-Language header or `app.getLocale()`. */
export function matchLocale(preferences: string | readonly string[] | undefined): Locale {
  const list = typeof preferences === 'string'
    ? preferences.split(',').map(part => { const [tag, ...params] = part.trim().split(';'); const weight = params.map(p => p.trim()).find(p => p.startsWith('q=')); return { tag, q: weight ? Number(weight.slice(2)) || 0 : 1 }; })
      .filter(entry => entry.tag && entry.q > 0).sort((a, b) => b.q - a.q).map(entry => entry.tag)
    : [...(preferences ?? [])];
  for (const tag of list) {
    const base = tag.toLowerCase().split(/[-_]/)[0];
    if (isLocale(base)) return base;
  }
  return 'en';
}

/** The `language` setting wins; `auto` (or anything unknown) follows the browser or system preference. */
export function resolveLocale(setting: unknown, preferences?: string | readonly string[]): Locale {
  return isLocale(setting) ? setting : matchLocale(preferences);
}

export function format(text: string, vars?: Readonly<Record<string, unknown>>): string {
  return vars ? text.replace(/\{(\w+)\}/g, (match, name: string) => name in vars ? String(vars[name]) : match) : text;
}

export type Translate = (text: string, vars?: Readonly<Record<string, unknown>>) => string;
export function translator(locale: Locale): Translate {
  const messages = catalogs[locale];
  return (text, vars) => format(messages[text] ?? text, vars);
}
