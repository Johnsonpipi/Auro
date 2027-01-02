// Shared by Electron and the renderer. Only Auro's own messages belong in the
// catalog. Never look up user input, model output, file names or protocol keys.
import type { english as EnglishCatalog } from './locales/en';
import { loadSyncEnglish } from './locales/en-sync';

export type UiLocale = 'zh-CN' | 'en';
export type LanguagePreference = UiLocale | 'system';
export type Message = keyof typeof EnglishCatalog;

type EnglishMap = Record<Message, string>;

let englishCatalog: EnglishMap | null = loadSyncEnglish();

export function registerEnglishCatalog(catalog: EnglishMap): void {
  englishCatalog = catalog;
}

export function hasEnglishCatalog(): boolean {
  return englishCatalog !== null;
}

export function languagePreference(value: unknown): LanguagePreference {
  return value === 'en' || value === 'zh-CN' ? value : 'system';
}

export function resolveUiLocale(preference: LanguagePreference, systemLanguage?: string): UiLocale {
  if (preference !== 'system') return preference;
  return /^en(?:[-_]|$)/i.test(systemLanguage ?? '') ? 'en' : 'zh-CN';
}

let locale: UiLocale = 'zh-CN';
const listeners = new Set<() => void>();

export function uiLocale(): UiLocale {
  return locale;
}

export function setUiLocale(next: UiLocale): void {
  if (next === locale) return;
  locale = next;
  for (const listener of listeners) listener();
}

export function subscribeUiLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// Numbered slots let each language order its arguments independently.
// {0:s} and {0:es} add English plural suffixes. Replace in a single pass so
// braces and replacement patterns in user input always remain literal.
export function tr(message: Message, ...args: unknown[]): string {
  return translateFor(locale, message, ...args);
}

// Generated chart labels should stay in the deck's original language even
// when a later edit or export runs under a different UI preference.
export function translateFor(language: UiLocale, message: Message, ...args: unknown[]): string {
  const pattern = language === 'en' && englishCatalog ? englishCatalog[message] : message;
  if (!args.length) return pattern;
  return pattern.replace(/\{(\d+)(?::(e?s))?\}/g, (_, index, plural) =>
    plural ? (Math.abs(Number(args[index])) === 1 ? '' : plural) : String(args[index]),
  );
}

// For labels where the number is a separate element (e.g. animated counters).
export function countNoun(key: '页' | '个版式' | '版式' | '项' | '项素材' | '字' | '字符', count: number): string {
  if (locale !== 'en' || !englishCatalog) return key;
  return englishCatalog[key].toLowerCase() + (Math.abs(count) === 1 ? '' : 's');
}

// Legacy snapshots can contain built-in labels saved in either language.
export function matchesMessage(value: string | undefined, key: Message): boolean {
  if (value === key) return true;
  return englishCatalog ? value === englishCatalog[key] : false;
}
