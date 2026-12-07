// The languages the game ships, and every way each one is written: the code saved in
// settings and used for the file in src/lang/, the URL folder, <html lang> / hreflang,
// the Intl locale, Open Graph's locale and the name shown in the language menu.
// Shared by the app and the build (vite.config.ts makes one page per entry).

export type LangInfo = {
  /** Saved in progress.settings.lang; src/lang/<code>.json. */
  code: string;
  /** URL folder: '' for English at the site root (also the x-default page). */
  slug: string;
  /** BCP 47 tag for <html lang>, hreflang and Intl. */
  tag: string;
  /** Open Graph locale. */
  og: string;
  /** The language's own name. */
  name: string;
};

export const LANGS = [
  { code: 'en', slug: '', tag: 'en', og: 'en_US', name: 'English' },
  { code: 'uk', slug: 'uk', tag: 'uk', og: 'uk_UA', name: 'Українська' },
  { code: 'es', slug: 'es', tag: 'es', og: 'es_ES', name: 'Español' },
  { code: 'pt-BR', slug: 'pt-br', tag: 'pt-BR', og: 'pt_BR', name: 'Português (Brasil)' },
  { code: 'fr', slug: 'fr', tag: 'fr', og: 'fr_FR', name: 'Français' },
  { code: 'de', slug: 'de', tag: 'de', og: 'de_DE', name: 'Deutsch' },
  { code: 'it', slug: 'it', tag: 'it', og: 'it_IT', name: 'Italiano' },
  { code: 'pl', slug: 'pl', tag: 'pl', og: 'pl_PL', name: 'Polski' },
  { code: 'tr', slug: 'tr', tag: 'tr', og: 'tr_TR', name: 'Türkçe' },
  { code: 'ja', slug: 'ja', tag: 'ja', og: 'ja_JP', name: '日本語' },
  { code: 'ko', slug: 'ko', tag: 'ko', og: 'ko_KR', name: '한국어' },
  { code: 'zh-Hans', slug: 'zh-hans', tag: 'zh-Hans', og: 'zh_CN', name: '简体中文' },
] as const satisfies readonly LangInfo[];

export type Lang = (typeof LANGS)[number]['code'];

export const langInfo = (code: string): LangInfo | undefined => LANGS.find((l) => l.code === code);

/** The page's own path for a language: '/', '/uk/', '/pt-br/'. */
export const langPath = (code: string) => {
  const s = langInfo(code)?.slug ?? '';
  return s ? `/${s}/` : '/';
};

/** The language a URL path is for, or null at the root (and for unknown folders). */
export function langOfPath(path: string): Lang | null {
  const first = path.split('/')[1]?.toLowerCase() ?? '';
  if (!first) return null;
  const l = LANGS.find((x) => x.slug && x.slug === first);
  return l ? l.code : null;
}

/** Best shipped language for the browser's list: exact or base-language match, in the
 *  player's order. Chinese: only Simplified is shipped, so only zh-CN/SG/Hans map to it
 *  (Traditional-script locales fall through to English rather than get the wrong script). */
export function matchLang(prefs: readonly string[]): Lang {
  for (const raw of prefs) {
    const p = raw.toLowerCase();
    if (p.startsWith('zh')) {
      if (/^zh(-hans|-cn|-sg|$)/.test(p) && !/-hant/.test(p)) return 'zh-Hans';
      continue;
    }
    const base = p.split('-')[0];
    if (base === 'pt') return 'pt-BR';
    const hit = LANGS.find((l) => l.code.toLowerCase() === p || l.code.split('-')[0].toLowerCase() === base);
    if (hit) return hit.code;
  }
  return 'en';
}

export const isLang = (v: unknown): v is Lang => typeof v === 'string' && LANGS.some((l) => l.code === v);
