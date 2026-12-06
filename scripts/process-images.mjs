#!/usr/bin/env node
// Turns raw images in assets/raw/<style>/<id>.{jpg,png,webp,...} into the
// jigsaw pack in assets/packs/<style>/ and writes assets/packs/manifest.json
// (every processed image, approved or not; not shipped).
//
// Per image: centre-crop to 4:3, then
//   <id>-2048.avif, <id>-2048.webp   (2048x1536)
//   <id>-1024.avif, <id>-1024.webp   (1024x768)
//   <id>-thumb.webp                  (320x240)
// Up-to-date outputs are skipped (by mtime); --force rebuilds everything.
// Outputs whose raw file was deleted are removed.
//
// Review and approval:
//   A numbered contact sheet of the images still awaiting approval is written
//   to assets/raw/contact-sheet.jpg (--sheet-all: every image).
//   --approve id1,id2 | --approve all   add processed images to assets/approved.json
//   --reject id1,id2                    delete their raw files (and unapprove them)
//
// Publishing:
//   --publish mirrors only APPROVED images into web/public/packs/ (served at
//   /packs/) and writes web/public/packs/manifest.json. Other top-level files
//   there (e.g. calendar.json) are left alone.
//
// Usage: node scripts/process-images.mjs [--force] [--no-sheet] [--sheet-all]
//          [--approve ids|all] [--reject ids] [--publish]

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RAW = join(ROOT, 'assets', 'raw');
const PACKS = join(ROOT, 'assets', 'packs');
const APPROVED = join(ROOT, 'assets', 'approved.json');
const PUBLIC_PACKS = join(ROOT, 'web', 'public', 'packs');
const SHEET = join(RAW, 'contact-sheet.jpg');
const PROMPTS = join(ROOT, 'scripts', 'gen-images.prompts.json');
const STYLE_ORDER = ['lofi', 'cozy', 'landscape', 'ukrainian', 'xmas'];
const RAW_EXT = /\.(jpe?g|png|webp|avif|tiff?)$/i;

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null;
};
const force = flag('--force');
const makeSheet = !flag('--no-sheet');
const sheetAll = flag('--sheet-all');
const publish = flag('--publish');
const approveArg = opt('--approve');
const rejectArg = opt('--reject');
const idList = (s) => (s ? s.split(',').map((x) => x.trim()).filter(Boolean) : []);

const SIZES = [
  { key: '2048', w: 2048 },
  { key: '1024', w: 1024 },
];
const THUMB_W = 320;
const AVIF = { quality: 55, effort: 4, chromaSubsampling: '4:2:0' };
const WEBP = { quality: 82, effort: 5, smartSubsample: true };

// Titles and dates come from the generator prompt list when available.
const meta = new Map();
if (existsSync(PROMPTS)) {
  for (const img of JSON.parse(readFileSync(PROMPTS, 'utf8')).images) meta.set(img.id, img);
}
const humanize = (id, style) =>
  id
    .replace(new RegExp(`^${style}-`), '')
    .split(/[-_]+/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');

// approved.json: { "<id>": "YYYY-MM-DD approved" }
const approved = existsSync(APPROVED) ? JSON.parse(readFileSync(APPROVED, 'utf8')) : {};
const saveApproved = () => writeFileSync(APPROVED, JSON.stringify(approved, null, 2) + '\n');
const today = new Date().toLocaleDateString('sv-SE'); // YYYY-MM-DD, local time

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

// Painted-on-paper media often come with a ragged cream paper margin, which
// makes a featureless jigsaw edge. Find it by scanning in from each side while
// most of a row/column is paper-coloured (light, low chroma), then add a small
// extra inset for the ragged edge. Only used for media listed in
// `trimPaperMediums` in the prompts file.
const spec = existsSync(PROMPTS) ? JSON.parse(readFileSync(PROMPTS, 'utf8')) : {};
const TRIM_MEDIA = new Set(spec.trimPaperMediums ?? []);
const needsPaperTrim = (style, id) => {
  const m = meta.get(id);
  const medium = m?.medium ?? spec.styleMedium?.[m?.style ?? style];
  return TRIM_MEDIA.has(medium);
};
async function paperBounds(buf, width, height) {
  const SW = 400;
  const sh = Math.round((height * SW) / width);
  const { data } = await sharp(buf).resize(SW, sh, { fit: 'fill' }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const paper = (x, y) => {
    const i = (y * SW + x) * 3;
    const r = data[i], g = data[i + 1], b = data[i + 2];
    return Math.min(r, g, b) > 205 && Math.max(r, g, b) - Math.min(r, g, b) < 30;
  };
  const rowPaper = (y) => { let n = 0; for (let x = 0; x < SW; x++) n += paper(x, y); return n / SW; };
  const colPaper = (x) => { let n = 0; for (let y = 0; y < sh; y++) n += paper(x, y); return n / sh; };
  const scan = (len, frac, from, step) => {
    let i = from, k = 0;
    while (k < len * 0.15 && frac(i) > 0.5) { i += step; k++; }
    return k;
  };
  let top = scan(sh, rowPaper, 0, 1), bottom = scan(sh, rowPaper, sh - 1, -1);
  let left = scan(SW, colPaper, 0, 1), right = scan(SW, colPaper, SW - 1, -1);
  // A real painted-on-paper border runs all the way round: every outer edge line is almost
  // all paper, and the four margins are of similar width. Snow, pale sky or a vignette
  // fading into white is patchy and lopsided; trimming those cuts the scene, so skip them.
  const sides = [top, bottom, left, right];
  const edges = [rowPaper(0), rowPaper(sh - 1), colPaper(0), colPaper(SW - 1)];
  if (sides.some((k) => !k) || edges.some((f) => f < 0.9) || Math.max(...sides) > 2.5 * Math.min(...sides)) return null;
  const pad = 0.015; // ragged brush edge past the detected margin
  const l = Math.round((left / SW + (left ? pad : 0)) * width);
  const t = Math.round((top / sh + (top ? pad : 0)) * height);
  const r = Math.round((right / SW + (right ? pad : 0)) * width);
  const b = Math.round((bottom / sh + (bottom ? pad : 0)) * height);
  return { left: l, top: t, width: width - l - r, height: height - t - b };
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
    let inner = { left: 0, top: 0, width, height };
    if (needsPaperTrim(style, id)) {
      const upright = await base.clone().png().toBuffer();
      const found = await paperBounds(upright, width, height);
      if (found) {
        inner = found;
        console.log(`  trimmed paper margin on ${id}: ${width}x${height} → ${inner.width}x${inner.height}`);
      }
    }
    const c = crop43(inner.width, inner.height);
    const rect = { ...c, left: inner.left + c.left, top: inner.top + c.top };
    const cropped = await base.extract(rect).toColourspace('srgb').png().toBuffer();

    for (const { key, w } of SIZES) {
      let img = sharp(cropped).resize(w, (w * 3) / 4, { kernel: 'lanczos3' });
      // Light sharpening when upscaling (agy output is ~1200 px wide).
      if (w > rect.width) img = img.sharpen({ sigma: 0.6 });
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

  const m = meta.get(id);
  return {
    id,
    style,
    title: m?.title ?? humanize(id, style),
    ...(m?.date ? { date: m.date } : {}),
    w: SIZES[0].w,
    h: (SIZES[0].w * 3) / 4,
    files: Object.fromEntries(Object.entries(names).map(([k, n]) => [k, `${style}/${n}`])),
  };
}

// --reject: delete raw files first, so the run below drops their outputs.
const findRaw = (id) => {
  if (!existsSync(RAW)) return null;
  for (const d of readdirSync(RAW, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const f = readdirSync(join(RAW, d.name)).find((f) => RAW_EXT.test(f) && f.replace(RAW_EXT, '') === id);
    if (f) return join(RAW, d.name, f);
  }
  return null;
};
for (const id of idList(rejectArg)) {
  const src = findRaw(id);
  if (src) {
    rmSync(src);
    console.log(`✗ rejected ${id} (deleted ${src})`);
  } else console.warn(`! reject: no raw image for ${id}`);
  delete approved[id];
}
if (rejectArg) saveApproved();

// Collect raw inputs.
if (!existsSync(RAW)) {
  console.error(`No raw images: ${RAW} does not exist.`);
  process.exit(1);
}
// Raw images saved straight into assets/raw/ (not a style folder) would be skipped. Move
// the ones the prompts file knows into their style folder; warn about the rest.
for (const f of readdirSync(RAW)) {
  if (!RAW_EXT.test(f) || f.startsWith('contact-sheet')) continue;
  const id = f.replace(RAW_EXT, '');
  const style = meta.get(id)?.style;
  if (!style) {
    console.warn(`! ${f} is loose in assets/raw/ and not in the prompts file: put it in assets/raw/<style>/`);
    continue;
  }
  mkdirSync(join(RAW, style), { recursive: true });
  const to = join(RAW, style, f);
  if (existsSync(to)) {
    console.warn(`! ${f} is loose in assets/raw/ but ${style}/${f} already exists: left as is`);
    continue;
  }
  renameSync(join(RAW, f), to);
  console.log(`→ moved ${f} into ${style}/`);
}

const styleRank = (s) => STYLE_ORDER.indexOf(s) + 1 || 99;
const styles = readdirSync(RAW, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort((a, b) => styleRank(a) - styleRank(b) || a.localeCompare(b));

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
// Dated images (e.g. the advent calendar) sort by date within their style.
manifest.sort(
  (a, b) => styleRank(a.style) - styleRank(b.style) || (a.date ?? '').localeCompare(b.date ?? '') || a.id.localeCompare(b.id),
);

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
const present = new Set(manifest.map((m) => m.id));

// --approve
if (approveArg) {
  const ids = approveArg === 'all' ? [...present] : idList(approveArg);
  for (const id of ids) {
    if (!present.has(id)) console.warn(`! approve: ${id} is not processed`);
    else if (!approved[id]) {
      approved[id] = today;
      console.log(`✓ approved ${id}`);
    }
  }
  saveApproved();
}
const pending = manifest.filter((m) => !approved[m.id]);
console.log(
  `manifest.json: ${manifest.length} images (${styles.map((s) => `${s} ${manifest.filter((m) => m.style === s).length}`).join(', ')}); ` +
    `${manifest.length - pending.length} approved, ${pending.length} awaiting review`,
);

// Contact sheet: grouped by style, wrapped at 8 per row, numbered for review.
const sheetItems = sheetAll ? manifest : pending;
if (makeSheet && sheetItems.length) {
  const TW = THUMB_W, TH = (THUMB_W * 3) / 4, GAP = 12, LABEL = 26, HEAD = 36, MAXC = 8;
  const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const groups = styles.map((s) => [s, sheetItems.filter((m) => m.style === s)]).filter(([, l]) => l.length);
  const cols = Math.min(MAXC, Math.max(...groups.map(([, l]) => l.length)));
  const width = GAP + cols * (TW + GAP);
  const cellH = TH + LABEL;
  const height = GAP + groups.reduce((h, [, l]) => h + HEAD + Math.ceil(l.length / MAXC) * (cellH + GAP), 0);
  const composites = [];
  let svgText = '';
  let n = 0;
  let y = GAP;
  for (const [style, list] of groups) {
    svgText += `<text x="${GAP}" y="${y + 26}" font-size="24" font-weight="bold" fill="#fff">${esc(style)}</text>`;
    y += HEAD;
    list.forEach((m, i) => {
      n++;
      const x = GAP + (i % MAXC) * (TW + GAP);
      const top = y + Math.floor(i / MAXC) * (cellH + GAP);
      composites.push({ input: join(PACKS, m.files.thumb), left: x, top });
      const label = `${n}. ${m.date ? m.date.slice(5) + ' · ' : ''}${m.title}`;
      svgText += `<text x="${x}" y="${top + TH + 19}" font-size="15" fill="#ddd">${esc(label)}</text>`;
    });
    y += Math.ceil(list.length / MAXC) * (cellH + GAP);
  }
  const svg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" font-family="DejaVu Sans, sans-serif">${svgText}</svg>`,
  );
  await sharp({ create: { width, height, channels: 3, background: '#1b1b1f' } })
    .composite([...composites, { input: svg, left: 0, top: 0 }])
    .jpeg({ quality: 85 })
    .toFile(SHEET);
  console.log(`contact sheet (${sheetAll ? 'all' : 'awaiting review'}, ${sheetItems.length}): ${SHEET}`);
} else if (makeSheet) {
  console.log('contact sheet: nothing awaiting review');
}

// --publish: approved images only; leaves other files in web/public/packs alone.
if (publish) {
  const live = manifest.filter((m) => approved[m.id]).map(({ style, ...m }) => ({ ...m, style, added: approved[m.id] }));
  if (!live.length) {
    console.error('Nothing to publish: no approved images.');
    process.exit(1);
  }
  const liveFiles = new Set(live.flatMap((m) => Object.values(m.files)));
  mkdirSync(PUBLIC_PACKS, { recursive: true });
  // Drop image files (in style subdirectories) that are no longer approved.
  for (const d of readdirSync(PUBLIC_PACKS, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    for (const f of readdirSync(join(PUBLIC_PACKS, d.name))) {
      if (!liveFiles.has(`${d.name}/${f}`)) rmSync(join(PUBLIC_PACKS, d.name, f), { recursive: true });
    }
    if (readdirSync(join(PUBLIC_PACKS, d.name)).length === 0) rmSync(join(PUBLIC_PACKS, d.name), { recursive: true });
  }
  for (const rel of liveFiles) {
    const to = join(PUBLIC_PACKS, rel);
    mkdirSync(dirname(to), { recursive: true });
    const from = join(PACKS, rel);
    if (!existsSync(to) || statSync(to).mtimeMs < statSync(from).mtimeMs) copyFileSync(from, to);
  }
  writeFileSync(join(PUBLIC_PACKS, 'manifest.json'), JSON.stringify(live, null, 2) + '\n');
  console.log(`published ${live.length} approved images to ${PUBLIC_PACKS}`);
}
