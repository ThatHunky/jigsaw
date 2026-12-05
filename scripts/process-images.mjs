#!/usr/bin/env node
// Turns raw images in assets/raw/<style>/<id>.{jpg,png,webp,...} into the
// shipped jigsaw pack in assets/packs/<style>/ and writes
// assets/packs/manifest.json.
//
// Per image: centre-crop to 4:3, then
//   <id>-2048.avif, <id>-2048.webp   (2048x1536)
//   <id>-1024.avif, <id>-1024.webp   (1024x768)
//   <id>-thumb.webp                  (320x240)
// Up-to-date outputs are skipped (by mtime); --force rebuilds everything.
// Outputs whose raw file was deleted are removed, so rejecting an image is
// just: delete its raw file and re-run.
//
// Also writes a numbered contact sheet of all thumbnails to
// assets/raw/contact-sheet.jpg (not shipped) for review.
//
// --publish: after processing, mirror assets/packs/ into web/public/packs/
// (served at /packs/), replacing its manifest.json and removing files that
// are no longer in the pack. Run it only once the contact sheet is approved.
//
// Usage: node scripts/process-images.mjs [--force] [--no-sheet] [--publish]

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RAW = join(ROOT, 'assets', 'raw');
const PACKS = join(ROOT, 'assets', 'packs');
const SHEET = join(RAW, 'contact-sheet.jpg');
const PROMPTS = join(ROOT, 'scripts', 'gen-images.prompts.json');
const STYLE_ORDER = ['lofi', 'cozy', 'landscape', 'ukrainian'];
const RAW_EXT = /\.(jpe?g|png|webp|avif|tiff?)$/i;

const force = process.argv.includes('--force');
const makeSheet = !process.argv.includes('--no-sheet');
const publish = process.argv.includes('--publish');
const PUBLIC_PACKS = join(ROOT, 'web', 'public', 'packs');

const SIZES = [
  { key: '2048', w: 2048 },
  { key: '1024', w: 1024 },
];
const THUMB_W = 320;
const AVIF = { quality: 55, effort: 4, chromaSubsampling: '4:2:0' };
const WEBP = { quality: 82, effort: 5, smartSubsample: true };

// Titles come from the generator prompt list when available.
const titles = new Map();
if (existsSync(PROMPTS)) {
  for (const img of JSON.parse(readFileSync(PROMPTS, 'utf8')).images) titles.set(img.id, img.title);
}
const humanize = (id, style) =>
  id
    .replace(new RegExp(`^${style}-`), '')
    .split(/[-_]+/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');

const outNames = (id) => ({
  avif2048: `${id}-2048.avif`,
  webp2048: `${id}-2048.webp`,
  avif1024: `${id}-1024.avif`,
  webp1024: `${id}-1024.webp`,
  thumb: `${id}-thumb.webp`,
});

// Centre crop rectangle for 4:3.
function crop43(w, h) {
  if (w * 3 > h * 4) {
    const cw = Math.round((h * 4) / 3);
    return { left: Math.floor((w - cw) / 2), top: 0, width: cw, height: h };
  }
  const ch = Math.round((w * 3) / 4);
  return { left: 0, top: Math.floor((h - ch) / 2), width: w, height: ch };
}

async function processOne({ style, id, src }) {
  const dir = join(PACKS, style);
  mkdirSync(dir, { recursive: true });
  const names = outNames(id);
  const srcTime = statSync(src).mtimeMs;
  const fresh = Object.values(names).every((n) => {
    const p = join(dir, n);
    return existsSync(p) && statSync(p).mtimeMs >= srcTime;
  });

  if (!fresh || force) {
    // Decode once, apply EXIF orientation, crop to 4:3 and keep the result in memory.
    const base = sharp(src).rotate();
    const { width, height } = await base.metadata().then((m) =>
      m.orientation >= 5 ? { width: m.height, height: m.width } : m,
    );
    const cropped = await base.extract(crop43(width, height)).toColourspace('srgb').png().toBuffer();
    const srcW = crop43(width, height).width;

    for (const { key, w } of SIZES) {
      let img = sharp(cropped).resize(w, (w * 3) / 4, { kernel: 'lanczos3' });
      // Light sharpening when upscaling (agy output is ~1200 px wide).
      if (w > srcW) img = img.sharpen({ sigma: 0.6 });
      const buf = await img.toBuffer();
      await sharp(buf).avif(AVIF).toFile(join(dir, names[`avif${key}`]));
      await sharp(buf).webp(WEBP).toFile(join(dir, names[`webp${key}`]));
    }
    await sharp(cropped)
      .resize(THUMB_W, (THUMB_W * 3) / 4, { kernel: 'lanczos3' })
      .webp({ quality: 78, effort: 5 })
      .toFile(join(dir, names.thumb));
    console.log(`✓ ${style}/${id}`);
  }

  return {
    id,
    style,
    title: titles.get(id) ?? humanize(id, style),
    w: SIZES[0].w,
    h: (SIZES[0].w * 3) / 4,
    files: Object.fromEntries(Object.entries(names).map(([k, n]) => [k, `${style}/${n}`])),
  };
}

// Collect raw inputs.
if (!existsSync(RAW)) {
  console.error(`No raw images: ${RAW} does not exist.`);
  process.exit(1);
}
const styles = readdirSync(RAW, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort((a, b) => (STYLE_ORDER.indexOf(a) + 1 || 99) - (STYLE_ORDER.indexOf(b) + 1 || 99) || a.localeCompare(b));

const inputs = [];
for (const style of styles) {
  const seen = new Set();
  for (const f of readdirSync(join(RAW, style)).sort()) {
    if (!RAW_EXT.test(f)) continue;
    const id = f.replace(RAW_EXT, '');
    if (seen.has(id)) {
      console.warn(`! duplicate raw for ${style}/${id}, using the first one`);
      continue;
    }
    seen.add(id);
    inputs.push({ style, id, src: join(RAW, style, f) });
  }
}

const manifest = [];
for (const input of inputs) manifest.push(await processOne(input));

// Remove outputs whose raw image is gone (rejected images).
const keep = new Set(manifest.flatMap((m) => Object.values(m.files)));
if (existsSync(PACKS)) {
  for (const d of readdirSync(PACKS, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    for (const f of readdirSync(join(PACKS, d.name))) {
      if (!keep.has(`${d.name}/${f}`)) {
        rmSync(join(PACKS, d.name, f));
        console.log(`- removed stale ${d.name}/${f}`);
      }
    }
    if (readdirSync(join(PACKS, d.name)).length === 0) rmSync(join(PACKS, d.name), { recursive: true });
  }
}

mkdirSync(PACKS, { recursive: true });
writeFileSync(join(PACKS, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(`manifest.json: ${manifest.length} images (${styles.map((s) => `${s} ${manifest.filter((m) => m.style === s).length}`).join(', ')})`);

// Contact sheet: one row per style, numbered labels so images can be rejected by number.
if (makeSheet && manifest.length) {
  const sheetStyles = styles.filter((s) => manifest.some((m) => m.style === s));
  const TW = THUMB_W, TH = (THUMB_W * 3) / 4, GAP = 12, LABEL = 26, HEAD = 36;
  const cols = Math.max(...sheetStyles.map((s) => manifest.filter((m) => m.style === s).length));
  const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const width = GAP + cols * (TW + GAP);
  const rowH = HEAD + TH + LABEL + GAP;
  const height = GAP + sheetStyles.length * rowH;
  const composites = [];
  let svgText = '';
  let n = 0;
  sheetStyles.forEach((style, r) => {
    const y0 = GAP + r * rowH;
    svgText += `<text x="${GAP}" y="${y0 + 26}" font-size="24" font-weight="bold" fill="#fff">${esc(style)}</text>`;
    manifest
      .filter((m) => m.style === style)
      .forEach((m, c) => {
        n++;
        const x = GAP + c * (TW + GAP);
        composites.push({ input: join(PACKS, m.files.thumb), left: x, top: y0 + HEAD });
        svgText += `<text x="${x}" y="${y0 + HEAD + TH + 19}" font-size="15" fill="#ddd">${n}. ${esc(m.title)}</text>`;
      });
  });
  const svg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" font-family="DejaVu Sans, sans-serif">${svgText}</svg>`,
  );
  await sharp({ create: { width, height, channels: 3, background: '#1b1b1f' } })
    .composite([...composites, { input: svg, left: 0, top: 0 }])
    .jpeg({ quality: 85 })
    .toFile(SHEET);
  console.log(`contact sheet: ${SHEET}`);
}

if (publish) {
  if (!manifest.length) {
    console.error('Nothing to publish: the manifest is empty.');
    process.exit(1);
  }
  rmSync(PUBLIC_PACKS, { recursive: true, force: true });
  cpSync(PACKS, PUBLIC_PACKS, { recursive: true });
  console.log(`published ${manifest.length} images to ${PUBLIC_PACKS}`);
}
