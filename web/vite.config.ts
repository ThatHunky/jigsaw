import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';
import de from './src/lang/de.json' with { type: 'json' };
import en from './src/lang/en.json' with { type: 'json' };
import es from './src/lang/es.json' with { type: 'json' };
import fr from './src/lang/fr.json' with { type: 'json' };
import it from './src/lang/it.json' with { type: 'json' };
import ja from './src/lang/ja.json' with { type: 'json' };
import ko from './src/lang/ko.json' with { type: 'json' };
import pl from './src/lang/pl.json' with { type: 'json' };
import ptBR from './src/lang/pt-BR.json' with { type: 'json' };
import tr from './src/lang/tr.json' with { type: 'json' };
import uk from './src/lang/uk.json' with { type: 'json' };
import zhHans from './src/lang/zh-Hans.json' with { type: 'json' };
import { LANGS, langOfPath, langPath, type LangInfo } from './src/langs.ts';

// Same CSP as deploy/Caddyfile.jigsaw, so `pnpm preview` catches anything it would block.
const CSP =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: blob:; media-src 'self'; connect-src 'self'; manifest-src 'self'; " +
  "worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const SITE = 'https://jigsaw.dobrovolskyi.com.ua';
const OG_IMAGE = { path: '/og.jpg', w: 1200, h: 630 };

type Dict = { strings: Record<string, string> };
const dicts = new Map<string, Dict>(Object.entries({ en, uk, es, 'pt-BR': ptBR, fr, de, it, pl, tr, ja, ko, 'zh-Hans': zhHans }));
for (const l of LANGS) if (!dicts.has(l.code)) throw new Error(`no strings for ${l.code}`);

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const url = (l: LangInfo) => SITE + langPath(l.code);

function strings(l: LangInfo) {
  const d = dicts.get(l.code)!.strings, en = dicts.get('en')!.strings;
  return (key: string) => {
    const s = d[key] ?? en[key];
    if (s === undefined) throw new Error(`index.html uses unknown string "${key}"`);
    return s.replace(/\{name\}/g, l.name);
  };
}

/** <head> for one language: title, description, canonical, every alternate, Open Graph,
 *  Twitter card, icons, manifest and the JSON-LD description of the game. */
function head(l: LangInfo) {
  const t = strings(l);
  const img = SITE + OG_IMAGE.path;
  const ld = {
    '@context': 'https://schema.org',
    '@type': ['VideoGame', 'WebApplication'],
    name: t('title'),
    alternateName: 'Jigsaw',
    description: t('meta.description'),
    url: url(l),
    inLanguage: l.tag,
    genre: t('meta.genre'),
    gamePlatform: 'Web browser',
    operatingSystem: 'Any',
    applicationCategory: 'GameApplication',
    playMode: 'SinglePlayer',
    isAccessibleForFree: true,
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
    author: { '@type': 'Person', url: 'https://dobrovolskyi.com.ua' },
    image: img,
  };
  return [
    `<title>${esc(t('meta.title'))}</title>`,
    `<meta name="description" content="${esc(t('meta.description'))}">`,
    `<link rel="canonical" href="${url(l)}">`,
    ...LANGS.map((x) => `<link rel="alternate" hreflang="${x.tag}" href="${url(x)}">`),
    `<link rel="alternate" hreflang="x-default" href="${SITE}/">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="${esc(t('title'))}">`,
    `<meta property="og:title" content="${esc(t('meta.title'))}">`,
    `<meta property="og:description" content="${esc(t('meta.description'))}">`,
    `<meta property="og:url" content="${url(l)}">`,
    `<meta property="og:locale" content="${l.og}">`,
    ...LANGS.filter((x) => x !== l).map((x) => `<meta property="og:locale:alternate" content="${x.og}">`),
    `<meta property="og:image" content="${img}">`,
    `<meta property="og:image:width" content="${OG_IMAGE.w}">`,
    `<meta property="og:image:height" content="${OG_IMAGE.h}">`,
    `<meta property="og:image:alt" content="${esc(t('meta.imageAlt'))}">`,
    `<meta name="twitter:card" content="summary_large_image">`,
    `<meta name="twitter:title" content="${esc(t('meta.title'))}">`,
    `<meta name="twitter:description" content="${esc(t('meta.description'))}">`,
    `<meta name="twitter:image" content="${img}">`,
    `<meta name="twitter:image:alt" content="${esc(t('meta.imageAlt'))}">`,
    `<link rel="icon" href="/favicon.svg" type="image/svg+xml">`,
    `<link rel="icon" href="/icon-192.png" sizes="192x192" type="image/png">`,
    `<link rel="apple-touch-icon" href="/apple-touch-icon.png">`,
    `<link rel="manifest" href="/manifest.webmanifest">`,
    // Data, not script: never executed, so script-src does not apply.
    `<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>`,
  ].map((x) => `  ${x}`).join('\n');
}

/** The language menu: a real link per language page, each named in its own language. */
function langList(l: LangInfo) {
  const check = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';
  return LANGS.map((x) =>
    `\n        <li><a class="toggle" href="${langPath(x.code)}" hreflang="${x.tag}" lang="${x.tag}" data-lang="${x.code}"` +
    `${x === l ? ' aria-current="true"' : ''}><span>${esc(x.name)}</span>${check}</a></li>`).join('') + '\n      ';
}

/** One language's page from the (built) index.html: <html lang>, <head>, every [data-t]
 *  text and [data-t-label] aria-label already in that language before any script runs. */
function localize(html: string, l: LangInfo) {
  const t = strings(l);
  return html
    .replace(/<html lang="[^"]*"/, `<html lang="${l.tag}"`)
    .replace(/(<!-- head:start[^>]*-->)[\s\S]*?(\s*<!-- head:end -->)/, (_, a, b) => `${a}\n${head(l)}${b}`)
    .replace(/(<(\w+)\b[^>]*\sdata-t="([\w.]+)"[^>]*>)[^<]*(<\/\2>)/g, (_, open, _tag, key, close) => open + esc(t(key)) + close)
    .replace(/<\w+\b[^>]*\sdata-t-label="([\w.]+)"[^>]*>/g, (tag, key) =>
      tag.replace(/\saria-label="[^"]*"/, '').replace(/\sdata-t-label=/, ` aria-label="${esc(t(key))}" data-t-label=`))
    .replace(/(<ul[^>]*id="langList"[^>]*>)[\s\S]*?(<\/ul>)/, (_, a, b) => a + langList(l) + b);
}

function sitemap() {
  const day = new Date().toISOString().slice(0, 10);
  const alts = [...LANGS.map((x) => [x.tag, url(x)]), ['x-default', `${SITE}/`]]
    .map(([h, u]) => `    <xhtml:link rel="alternate" hreflang="${h}" href="${u}"/>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
${LANGS.map((l) => `  <url>\n    <loc>${url(l)}</loc>\n    <lastmod>${day}</lastmod>\n${alts}\n  </url>`).join('\n')}
</urlset>
`;
}

/** Per-language pages (/, /uk/, /pt-br/ …), sitemap.xml and robots.txt. */
function pages(): Plugin {
  const info = (code: string) => LANGS.find((l) => l.code === code)!;
  return {
    name: 'jigsaw-pages',
    // Dev: /uk/ and the rest are served from index.html, localized like the build.
    configureServer(server) {
      server.middlewares.use((req: { url?: string }, _res, next) => {
        const path = (req.url ?? '').split('?')[0];
        if (path !== '/' && langOfPath(path) && /^\/[\w-]+\/?$/.test(path)) req.url = '/index.html';
        next();
      });
    },
    transformIndexHtml: {
      order: 'pre',
      handler(html, ctx) {
        const original = (ctx.originalUrl ?? ctx.path).split('?')[0];
        return localize(html, info(langOfPath(original) ?? 'en'));
      },
    },
    generateBundle: {
      order: 'post',
      handler(_opts, bundle) {
        const index = bundle['index.html'];
        if (!index || index.type !== 'asset') return;
        const html = String(index.source);
        for (const l of LANGS) {
          if (!l.slug) continue;
          let out = localize(html, l);
          // Its strings chunk starts loading with the page, not after the main script.
          const chunk = Object.values(bundle).find((c) => c.type === 'chunk' && c.facadeModuleId?.endsWith(`/src/lang/${l.code}.json`));
          if (chunk) out = out.replace(/(\n\s*<!-- head:end -->)/, `\n  <link rel="modulepreload" crossorigin href="/${chunk.fileName}">$1`);
          this.emitFile({ type: 'asset', fileName: `${l.slug}/index.html`, source: out });
        }
        this.emitFile({ type: 'asset', fileName: 'sitemap.xml', source: sitemap() });
        this.emitFile({ type: 'asset', fileName: 'robots.txt', source: `User-agent: *\nDisallow: /api/\n\nSitemap: ${SITE}/sitemap.xml\n` });
      },
    },
  };
}

/** Files from public/ the installed app needs offline (pictures are cached as they are played). */
const SHELL_PUBLIC = [
  '/manifest.webmanifest', '/favicon.svg', '/icon-192.png', '/icon-512.png', '/icon-maskable-512.png',
  '/apple-touch-icon.png', '/theme-init.js', '/packs/manifest.json', '/packs/calendar.json',
];

/** dist/sw.js from sw.template.js: every page, the built assets and the public shell files,
 *  under a version that changes whenever any of them does. */
function serviceWorker(): Plugin {
  return {
    name: 'jigsaw-sw',
    apply: 'build',
    generateBundle: {
      order: 'post',
      handler(_opts, bundle) {
        const pagesList = ['/', ...LANGS.filter((l) => l.slug).map((l) => `/${l.slug}/`)];
        const built = Object.keys(bundle).filter((f) => f.startsWith('assets/')).sort().map((f) => `/${f}`);
        const shell = [...pagesList, ...built, ...SHELL_PUBLIC];
        const h = createHash('sha256');
        for (const f of Object.keys(bundle).sort()) {
          const out = bundle[f];
          h.update(f);
          if (out.type === 'asset' && f.endsWith('.html')) h.update(String(out.source));
        }
        for (const f of SHELL_PUBLIC) h.update(readFileSync(new URL(`./public${f}`, import.meta.url)));
        const template = readFileSync(new URL('./sw.template.js', import.meta.url), 'utf8');
        const source = template
          .replace("'__VERSION__'", JSON.stringify(h.digest('hex').slice(0, 12)))
          .replace('__SHELL__', JSON.stringify(shell, null, 2));
        this.emitFile({ type: 'asset', fileName: 'sw.js', source });
      },
    },
  };
}

export default defineConfig({
  plugins: [pages(), serviceWorker()],
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    target: 'es2022',
    assetsInlineLimit: 0,
  },
  server: { host: true },
  preview: { headers: { 'Content-Security-Policy': CSP } },
});
