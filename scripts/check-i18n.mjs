#!/usr/bin/env node
// Checks the language files in web/src/lang/ against English and the code:
//   - every language in web/src/langs.ts has a file, and no file is left over;
//   - each has exactly English's string keys (none missing, none extra), and uses no
//     {placeholder} English does not;
//   - plural forms cover exactly the CLDR categories of that language (Intl.PluralRules);
//   - picture titles for every picture in web/public/packs/manifest.json (English titles
//     equal to the manifest's), region names for every region in web/public/ua-regions.json;
//   - every English key is used somewhere (web/src/*.ts, web/index.html), and every key the
//     code uses exists.
// Exits 1 with a list of problems. Run: node scripts/check-i18n.mjs

import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
const read = (p) => readFileSync(join(WEB, p), 'utf8');
const problems = [];
const bad = (m) => problems.push(m);

const langs = [...read('src/langs.ts').matchAll(/\{ code: '([^']+)', slug: '[^']*', tag: '([^']+)'/g)].map((m) => ({ code: m[1], tag: m[2] }));
if (!langs.length) bad('no languages found in src/langs.ts');
const files = readdirSync(join(WEB, 'src/lang')).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5));
for (const f of files) if (!langs.some((l) => l.code === f)) bad(`src/lang/${f}.json: not a language in src/langs.ts`);

const en = JSON.parse(read('src/lang/en.json'));
const manifest = JSON.parse(read('public/packs/manifest.json'));
const regions = Object.keys(JSON.parse(read('public/ua-regions.json')).regions);
const ph = (s) => new Set(s.match(/\{\w+\}/g) ?? []);
/** What a translation may use: English's placeholders, plus {np} / {nd} wherever English has
 *  the bare count {n} / {d} (t() derives "24 pieces" / "3 days" from them). */
const allowed = (s) => {
  const a = ph(s);
  if (a.has('{n}')) a.add('{np}');
  if (a.has('{d}')) a.add('{nd}');
  return a;
};
const sameKeys = (name, got, want) => {
  for (const k of want) if (!(k in got)) bad(`${name}: missing "${k}"`);
  for (const k of Object.keys(got)) if (!want.includes(k)) bad(`${name}: unknown "${k}"`);
};

for (const { code, tag } of langs) {
  let d;
  try { d = JSON.parse(read(`src/lang/${code}.json`)); } catch (e) { bad(`src/lang/${code}.json: ${e.message}`); continue; }
  const f = `${code}.json`;
  sameKeys(`${f} strings`, d.strings ?? {}, Object.keys(en.strings));
  for (const [k, v] of Object.entries(d.strings ?? {})) {
    if (typeof v !== 'string' || !v.trim()) { bad(`${f}: "${k}" is empty`); continue; }
    if (!(k in en.strings)) continue;
    for (const p of ph(v)) if (!allowed(en.strings[k]).has(p)) bad(`${f}: "${k}" uses ${p}, which English does not`);
  }
  const cats = new Intl.PluralRules(tag).resolvedOptions().pluralCategories;
  for (const unit of ['piece', 'day']) {
    const forms = d.plural?.[unit] ?? {};
    sameKeys(`${f} plural.${unit}`, forms, cats);
    for (const [c, v] of Object.entries(forms)) if (!String(v).includes('#')) bad(`${f}: plural.${unit}.${c} has no #`);
  }
  sameKeys(`${f} pics`, d.pics ?? {}, manifest.map((m) => m.id));
  sameKeys(`${f} regions`, d.regions ?? {}, regions);
}
for (const m of manifest) {
  if (en.pics[m.id] !== undefined && en.pics[m.id] !== m.title) bad(`en.json pics: "${m.id}" is "${en.pics[m.id]}", the manifest says "${m.title}"`);
}

// Keys in use: quoted keys in the TypeScript, data-t / data-t-label in the page.
const src = readdirSync(join(WEB, 'src')).filter((f) => f.endsWith('.ts')).map((f) => read(`src/${f}`)).join('\n');
const html = read('index.html');
const used = new Set([
  ...[...src.matchAll(/['"`]([a-z]+\.[A-Za-z0-9]+)['"`]/g)].map((m) => m[1]),
  ...[...html.matchAll(/data-t(?:-label)?="([\w.]+)"/g)].map((m) => m[1]),
  // Written by vite.config.ts into each page's <head> and JSON-LD, and by setLang.
  'meta.title', 'meta.description', 'meta.imageAlt', 'meta.genre',
]);
for (const k of Object.keys(en.strings)) if (!used.has(k)) bad(`en.json: "${k}" is not used anywhere`);
for (const m of html.matchAll(/data-t(?:-label)?="([\w.]+)"/g)) if (!(m[1] in en.strings)) bad(`index.html: unknown key "${m[1]}"`);
for (const m of src.matchAll(/\bt\('([\w.]+)'/g)) if (!(m[1] in en.strings)) bad(`src: t('${m[1]}') is not a key`);

if (problems.length) {
  console.error(`i18n: ${problems.length} problem(s)\n  ${problems.join('\n  ')}`);
  process.exit(1);
}
console.log(`i18n: ${langs.length} languages, ${Object.keys(en.strings).length} strings, ${manifest.length} pictures, ${regions.length} regions: ok`);
