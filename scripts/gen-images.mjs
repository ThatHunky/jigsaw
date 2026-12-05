#!/usr/bin/env node
// Generates the curated jigsaw image pack by driving the `agy` CLI
// (Antigravity) and its `image-generator` subagent.
//
// Prompts live in scripts/gen-images.prompts.json. Raw output goes to
// assets/raw/<style>/<id>.<ext> (the generator's native JPEG, unconverted).
// Images that already exist are skipped, so the script is safe to re-run;
// delete a raw file (or pass --force) to regenerate it.
//
// Usage:
//   node scripts/gen-images.mjs                     # generate everything missing
//   node scripts/gen-images.mjs --only id1,id2      # just these ids
//   node scripts/gen-images.mjs --force --only id1  # regenerate even if present
//   node scripts/gen-images.mjs --concurrency 2     # parallel agy runs (default 3)
//   node scripts/gen-images.mjs --dry-run           # print what would run
//   node scripts/gen-images.mjs --print > prompts.md # all full prompts as Markdown
//   node scripts/gen-images.mjs --wait-quota        # on quota exhaustion, sleep
//                                                    # until the reset and continue
//
// Notes: agy's generator has no resolution option; it returns ~1200x896 JPEG
// at 4:3. Each image takes ~35-60 s. The image model's quota is roughly a dozen
// images per 5-hour window; when it runs out (HTTP 429 / RESOURCE_EXHAUSTED)
// the run stops cleanly, or with --wait-quota waits for the reset.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RAW = join(ROOT, 'assets', 'raw');
const EXT = /\.(jpe?g|png|webp)$/i;

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};
const only = opt('--only', '') ? new Set(opt('--only', '').split(',')) : null;
const concurrency = Math.max(1, Number(opt('--concurrency', 3)));
const force = flag('--force');
const dryRun = flag('--dry-run');
const waitQuota = flag('--wait-quota');
const QUOTA_RE = /RESOURCE_?EXHAUSTED|ResourceExhausted|\b429\b|quota is exhausted|exhausted your capacity/i;
let pauseUntil = 0; // shared across workers: don't start agy runs before this time
let quotaStop = false; // set when quota is exhausted and we're not waiting
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// "reset after 4h51m22s" -> ms (defaults to 30 min when unparseable).
function resetDelayMs(out) {
  const m = out.match(/reset(?:s)? after\s+`?((?:\d+h)?(?:\d+m)?(?:\d+s)?)/i);
  if (!m || !m[1]) return 30 * 60 * 1000;
  const [, h = 0, mi = 0, se = 0] = m[1].match(/(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/).map((x) => Number(x || 0));
  return ((h * 60 + mi) * 60 + se) * 1000;
}
const AGY = process.env.AGY || 'agy';
const TIMEOUT_S = Number(process.env.AGY_TIMEOUT || 360);

const spec = JSON.parse(readFileSync(join(ROOT, 'scripts', 'gen-images.prompts.json'), 'utf8'));

const findRaw = (style, id) => {
  const dir = join(RAW, style);
  if (!existsSync(dir)) return null;
  const hit = readdirSync(dir).find((f) => f.replace(EXT, '') === id && EXT.test(f));
  return hit ? join(dir, hit) : null;
};

function buildPrompt(img) {
  const dir = join(RAW, img.style);
  const medium = spec.mediums[img.medium ?? spec.styleMedium[img.style]];
  if (!medium) throw new Error(`No medium for ${img.id}`);
  const imagePrompt = `${medium} Subject: ${img.prompt} ${spec.suffix}`;
  return [
    'Use the image-generator subagent to generate exactly ONE image.',
    'Use aspect ratio 4:3.',
    `Image prompt: """${imagePrompt}"""`,
    `Then copy the generated image file byte-for-byte (do NOT convert or re-encode it) into the directory ${dir}`,
    `with the file name ${img.id} plus the generated file's original extension (for example ${img.id}.jpg).`,
    'Do not create any other files. Reply with the final absolute path only.',
  ].join('\n');
}

function runAgy(prompt, cwd) {
  return new Promise((done) => {
    const child = spawn(
      AGY,
      ['-p', prompt, '--dangerously-skip-permissions', '--print-timeout', `${TIMEOUT_S}s`],
      { cwd, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const killer = setTimeout(() => child.kill('SIGTERM'), (TIMEOUT_S + 60) * 1000);
    child.on('close', (code) => {
      clearTimeout(killer);
      done({ code, out });
    });
  });
}

async function generate(img) {
  const dir = join(RAW, img.style);
  mkdirSync(dir, { recursive: true });
  const existing = findRaw(img.style, img.id);
  if (existing && !force) return { id: img.id, status: 'skip', file: existing };
  if (existing && force) rmSync(existing);
  if (dryRun) return { id: img.id, status: 'dry-run' };

  for (let attempt = 1; attempt <= 2; attempt++) {
    while (Date.now() < pauseUntil) await sleep(Math.min(60_000, pauseUntil - Date.now()));
    if (quotaStop) return { id: img.id, status: 'quota' };
    const t0 = Date.now();
    const { code, out } = await runAgy(buildPrompt(img), dir);
    const secs = ((Date.now() - t0) / 1000).toFixed(0);
    const file = findRaw(img.style, img.id);
    if (file) {
      console.log(`✓ ${img.id} (${secs}s) → ${file}`);
      return { id: img.id, status: 'ok', file };
    }
    if (QUOTA_RE.test(out)) {
      const delay = resetDelayMs(out) + 2 * 60_000;
      if (!waitQuota) {
        if (!quotaStop) console.warn(`✗ image quota exhausted; resets in ~${Math.round(delay / 60000)} min. Stopping (use --wait-quota to wait).`);
        quotaStop = true;
        return { id: img.id, status: 'quota' };
      }
      const until = Date.now() + delay;
      if (until > pauseUntil + 5 * 60_000) {
        pauseUntil = until;
        console.warn(`… image quota exhausted at ${img.id}; waiting until ${new Date(until).toLocaleTimeString()}`);
      }
      attempt--; // quota waits don't count as attempts
      continue;
    }
    console.warn(`✗ ${img.id} attempt ${attempt} failed (exit ${code}, ${secs}s):\n${out.trim().slice(-600)}`);
  }
  return { id: img.id, status: 'failed' };
}

// Round-robin across styles so a quota-limited run yields a mix of every style.
const byStyle = Map.groupBy(
  spec.images.filter((img) => !only || only.has(img.id)),
  (img) => img.style,
);
const queue = [];
if (only) {
  // --only keeps the order the ids were given in (e.g. earliest date first).
  for (const id of only) {
    const img = spec.images.find((i) => i.id === id);
    if (img) queue.push(img);
  }
} else {
  for (let i = 0; queue.length < [...byStyle.values()].flat().length; i++)
    for (const list of byStyle.values()) if (list[i]) queue.push(list[i]);
}
if (only) {
  const unknown = [...only].filter((id) => !spec.images.some((i) => i.id === id));
  if (unknown.length) console.warn(`Unknown ids: ${unknown.join(', ')}`);
}
// --print: write every full prompt as Markdown (for generating by hand elsewhere).
if (flag('--print')) {
  const order = spec.images.filter((img) => !only || only.has(img.id));
  let md = `# Jigsaw image prompts (v${spec.version ?? 1})\n\n`;
  md += 'Generate each image as a 4:3 landscape, ideally 2048 px wide or more (at least 1600). ';
  md += 'Save it as `assets/raw/<style>/<id>.jpg` (or .png/.webp) using the names below, then run `pnpm images:process`.\n';
  let style = '';
  for (const img of order) {
    if (img.style !== style) md += `\n## ${(style = img.style)}\n`;
    const medium = spec.mediums[img.medium ?? spec.styleMedium[img.style]];
    md += `\n### ${img.title} → \`assets/raw/${img.style}/${img.id}.jpg\`\n\n\`\`\`text\n${medium} Subject: ${img.prompt} ${spec.suffix}\n\`\`\`\n`;
  }
  process.stdout.write(md);
  process.exit(0);
}

console.log(`${queue.length} images, concurrency ${concurrency}${force ? ', force' : ''}${dryRun ? ', dry run' : ''}`);

const results = [];
let next = 0;
await Promise.all(
  Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (next < queue.length && !quotaStop) results.push(await generate(queue[next++]));
  }),
);

const count = (s) => results.filter((r) => r.status === s).length;
const missing = queue.filter((img) => !findRaw(img.style, img.id)).map((img) => img.id);
console.log(`\nDone: ${count('ok')} generated, ${count('skip')} already present, ${count('failed')} failed, ${missing.length} still missing.`);
const failed = missing;
if (failed.length) {
  console.log(`Still missing; generate them with: node scripts/gen-images.mjs --only ${failed.join(',')}`);
  process.exitCode = 1;
}
