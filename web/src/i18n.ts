// UI strings. English is built in; every other language is its own chunk
// (src/lang/<code>.json), fetched once before it is shown. A key missing from a
// language falls back to English (scripts/check-i18n.mjs keeps the files complete).

import en from './lang/en.json';
import { langInfo, type Lang } from './langs';

export type { Lang };
export type Key = keyof typeof en.strings;
type Forms = Partial<Record<Intl.LDMLPluralRule, string>>;
type Dict = {
  strings: Partial<Record<Key, string>>;
  plural: { piece: Forms; day: Forms };
  /** Pack picture titles by picture id. */
  pics: Record<string, string>;
  /** Stats map region names by ISO 3166-2 code. */
  regions: Record<string, string>;
};

const loaders = import.meta.glob<Dict>(['./lang/*.json', '!./lang/en.json'], { import: 'default' });
const dicts = new Map<Lang, Dict>([['en', en]]);

let lang: Lang = 'en';
let dict: Dict = en;
let plural = new Intl.PluralRules('en');
let numbers = new Intl.NumberFormat('en');

/** Fetches a language's strings (no-op once loaded, and for English). */
export async function loadLang(l: Lang): Promise<void> {
  if (dicts.has(l)) return;
  const load = loaders[`./lang/${l}.json`];
  if (load) dicts.set(l, await load());
}

/** Switches to a loaded language and relabels every [data-t] / [data-t-label] node. */
export function setLang(l: Lang) {
  lang = dicts.has(l) ? l : 'en';
  dict = dicts.get(lang)!;
  const tag = langTag();
  plural = new Intl.PluralRules(tag);
  numbers = new Intl.NumberFormat(tag);
  document.documentElement.lang = tag;
  document.title = t('meta.title');
  document.querySelector('meta[name="description"]')?.setAttribute('content', t('meta.description'));
  document.querySelectorAll<HTMLElement>('[data-t]').forEach((el) => {
    el.textContent = t(el.dataset.t as Key);
  });
  document.querySelectorAll<HTMLElement>('[data-t-label]').forEach((el) => {
    el.setAttribute('aria-label', t(el.dataset.tLabel as Key));
  });
}

export const getLang = () => lang;
/** BCP 47 tag of the current language, for Intl and lang attributes. */
export const langTag = () => langInfo(lang)?.tag ?? 'en';
/** A number written the current language's way. */
export const num = (n: number) => numbers.format(n);

function count(forms: Forms, fallback: Forms, n: number) {
  const f = forms[plural.select(n)] ?? forms.other ?? fallback[n === 1 ? 'one' : 'other']!;
  return f.replace('#', num(n));
}
/** "24 pieces" / "24 шматки" / "24ピース". */
export const pieces = (n: number) => count(dict.plural.piece, en.plural.piece, n);
/** "3 days" / "3 дні". */
export const days = (n: number) => count(dict.plural.day, en.plural.day, n);

/** A pack picture's title in the current language; `fallback` is the manifest's (English) one. */
export const picTitle = (id: string, fallback?: string) =>
  (lang === 'en' ? fallback : dict.pics[id]) || fallback || en.pics[id as keyof typeof en.pics];
/** A stats map region's name in the current language. */
export const regionTitle = (code: string, fallback: string) => dict.regions[code] || fallback;

export function t(key: Key, vars: Record<string, string | number> = {}) {
  const v: Record<string, string | number> = { ...vars };
  if (typeof v.n === 'number' && v.np === undefined) v.np = pieces(v.n);
  if (typeof v.d === 'number' && v.nd === undefined) v.nd = days(v.d);
  const s = dict.strings[key] ?? en.strings[key];
  return s.replace(/\{(\w+)\}/g, (_, k) => String(v[k] ?? ''));
}
