// End-to-end: real HTTP server + real sharp + a mock Telegram Bot API.
// Run: pnpm test  (or node --test test/)

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import sharp from 'sharp';
import { loadConfig } from '../src/config.mjs';
import { startApp } from '../src/main.mjs';

const TOKEN = 'TEST:token';
const ADMIN = 1001;
const ADMIN2 = 1002; // second review chat
const ORIGIN = 'https://jigsaw.example';
const quiet = { info() {}, warn() {}, error: (...a) => console.error(...a) };

// ---------------------------------------------------------------- mock Telegram
function mockTelegram() {
  const calls = [];
  const queue = [];
  const files = new Map(); // file_id -> bytes, for getFile + /file/bot<token>/<path>
  let nextMsg = 1;
  let nextUpdate = 1;
  const server = createServer(async (req, res) => {
    const f = /^\/file\/bot([^/]+)\/photos\/(\w+)\.jpg$/.exec(req.url);
    if (f) {
      const bytes = f[1] === TOKEN && files.get(f[2]);
      return bytes ? res.writeHead(200).end(bytes) : res.writeHead(404).end();
    }
    const m = /^\/bot([^/]+)\/(\w+)$/.exec(req.url);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    if (!m || m[1] !== TOKEN) return res.writeHead(404).end();
    const method = m[2];
    let params;
    if ((req.headers['content-type'] ?? '').startsWith('multipart/')) {
      const form = await new Request('http://x/', { method: 'POST', headers: { 'content-type': req.headers['content-type'] }, body }).formData();
      params = Object.fromEntries([...form.entries()].map(([k, v]) => [k, typeof v === 'string' ? v : `<file ${v.size}b>`]));
    } else {
      params = JSON.parse(body.toString() || '{}');
    }
    const reply = (result) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result }));
    if (method === 'getUpdates') {
      // Short long-poll: hand out queued updates, else wait a moment.
      for (let i = 0; i < 10 && !queue.length; i++) await new Promise((r) => setTimeout(r, 20));
      return reply(queue.splice(0));
    }
    if (method === 'getFile') {
      const bytes = files.get(params.file_id);
      calls.push({ method, params });
      if (!bytes) return res.writeHead(400, { 'content-type': 'application/json' }).end('{"ok":false,"description":"Bad Request: invalid file_id"}');
      return reply({ file_id: params.file_id, file_size: bytes.length, file_path: `photos/${params.file_id}.jpg` });
    }
    const result =
      method === 'sendPhoto' || method === 'sendMessage'
        ? { message_id: nextMsg++, chat: { id: Number(params.chat_id) }, caption: params.caption }
        : true;
    calls.push({ method, params, result });
    return reply(result);
  });
  return {
    calls,
    files,
    server,
    push: (u) => queue.push({ update_id: nextUpdate++, ...u }),
    callback(fromId, data, message) {
      const id = `cq${nextUpdate}`;
      this.push({ callback_query: { id, from: { id: fromId }, data, message } });
      return id;
    },
  };
}

// ---------------------------------------------------------------- fixtures
/** Random-noise photo (unique dHash) of the given size, optionally with EXIF. */
async function photo(w, h, { format = 'jpeg', exif } = {}) {
  const sw = 16;
  const sh = Math.max(1, Math.round((16 * h) / w));
  const raw = Buffer.alloc(sw * sh * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = Math.floor(Math.random() * 256);
  let img = sharp(raw, { raw: { width: sw, height: sh, channels: 3 } }).resize(w, h, { kernel: 'nearest' });
  if (exif) img = img.withExif(exif);
  return img[format]().toBuffer();
}

const waitFor = async (fn, ms = 15000) => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
};

let ipCounter = 0;
async function submit(url, { image, consent = 'yes', nickname, title, ip = `203.0.113.${++ipCounter}`, origin = ORIGIN, type = 'image/jpeg' } = {}) {
  const fd = new FormData();
  if (image) fd.set('image', new Blob([image], { type }), 'photo.jpg');
  if (consent) fd.set('consent', consent);
  if (nickname) fd.set('nickname', nickname);
  if (title) fd.set('title', title);
  const headers = { 'x-real-ip': ip };
  if (origin) headers.origin = origin;
  const res = await fetch(`${url}/api/submit`, { method: 'POST', body: fd, headers });
  return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
}

// ---------------------------------------------------------------- tests
describe('submit → pending → review → published manifest', () => {
  let tg, app, dataDir, config;
  const pendingFiles = () => readdir(config.pendingDir);
  const manifest = async () => JSON.parse(await readFile(join(config.communityDir, 'manifest.json'), 'utf8'));
  const photoMsg = (id, chat = ADMIN) =>
    tg.calls.find((c) => c.method === 'sendPhoto' && c.params.chat_id === String(chat) && c.params.caption.includes(id));
  const answers = (cqId) => tg.calls.find((c) => c.method === 'answerCallbackQuery' && c.params.callback_query_id === cqId);
  // The review message as Telegram would hand it back in a callback.
  const msgFor = (id, chat = ADMIN) => photoMsg(id, chat).result;
  const editsFor = (id) => tg.calls.filter((c) => c.method === 'editMessageCaption' && c.params.caption.includes(id));

  before(async () => {
    tg = mockTelegram();
    await new Promise((r) => tg.server.listen(0, '127.0.0.1', r));
    dataDir = await mkdtemp(join(tmpdir(), 'jigsaw-pool-'));
    config = loadConfig({
      PORT: '0',
      DATA_DIR: dataDir,
      ALLOWED_ORIGINS: ORIGIN,
      MAX_BODY_BYTES: String(3 * 1024 * 1024),
      PER_IP_PER_HOUR: '4',
      TG_BOT_TOKEN: TOKEN,
      TG_ADMIN_CHAT_ID: `${ADMIN}, ${ADMIN2}`,
      TG_API_BASE: `http://127.0.0.1:${tg.server.address().port}`,
      TG_POLL_TIMEOUT: '0',
      TG_RETRY_DELAY_MS: '50',
    });
    app = await startApp(config, quiet);
  });

  after(async () => {
    await app.stop();
    tg.server.closeAllConnections();
    await new Promise((r) => tg.server.close(r));
    await rm(dataDir, { recursive: true, force: true });
  });

  test('health', async () => {
    const res = await fetch(`${app.url}/api/health`);
    assert.equal(res.status, 200);
  });

  let approvedId;
  test('a valid submission is queued without metadata and sent for review', async () => {
    const image = await photo(1600, 1200, { exif: { IFD0: { Artist: 'SECRET-ARTIST', ImageDescription: 'SECRET-GPS 50.45N 30.52E' } } });
    assert.ok((await sharp(image).metadata()).exif, 'fixture carries EXIF');
    const r = await submit(app.url, { image, nickname: '  Оля​\u0007 🌻  ', title: 'Київ  навесні' });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    assert.equal(r.body.status, 'pending');
    approvedId = r.body.id;
    assert.match(approvedId, /^c\d{6}-[a-z2-7]{8}$/);

    const pendingImg = await readFile(join(config.pendingDir, `${approvedId}.webp`));
    const meta = await sharp(pendingImg).metadata();
    assert.equal(meta.exif, undefined);
    assert.equal(meta.format, 'webp');
    assert.equal(meta.width, 1600);
    assert.equal(meta.height, 1200);
    assert.ok(!pendingImg.includes('SECRET'));

    const rec = JSON.parse(await readFile(join(config.pendingDir, `${approvedId}.json`), 'utf8'));
    assert.equal(rec.nickname, 'Оля 🌻');
    assert.equal(rec.title, 'Київ навесні');
    assert.ok(!JSON.stringify(rec).includes('203.0.113'), 'raw IP is not stored');

    const msg = await waitFor(() => photoMsg(approvedId));
    assert.equal(msg.params.chat_id, String(ADMIN));
    assert.match(msg.params.caption, /by: Оля 🌻/);
    assert.deepEqual(
      JSON.parse(msg.params.reply_markup).inline_keyboard[0].map((b) => b.callback_data),
      [`a:${approvedId}`, `r:${approvedId}`],
    );
    assert.ok(await waitFor(() => photoMsg(approvedId, ADMIN2)), 'second admin chat gets it too');
    await waitFor(async () => JSON.parse(await readFile(join(config.pendingDir, `${approvedId}.json`), 'utf8')).tgMessages?.length === 2);
  });

  test('rejects: no consent, not an image, wrong aspect, too small, bad origin, oversize, wrong content type', async () => {
    const good = await photo(1200, 900);
    assert.deepEqual((await submit(app.url, { image: good, consent: null })).body, { error: 'consent_required' });
    assert.deepEqual((await submit(app.url, { image: good, consent: 'no' })).body, { error: 'consent_required' });

    const fake = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('<?php system($_GET[c]); ?>'.repeat(50))]);
    let r = await submit(app.url, { image: fake });
    assert.equal(r.status, 422);
    assert.equal(r.body.error, 'bad_image');

    // Truncated JPEG: header parses, pixel data does not.
    r = await submit(app.url, { image: good.subarray(0, Math.floor(good.length / 3)) });
    assert.equal(r.status, 422);
    assert.equal(r.body.error, 'bad_image');

    r = await submit(app.url, { image: await photo(1600, 900) });
    assert.equal(r.status, 422);
    assert.equal(r.body.error, 'wrong_aspect');

    r = await submit(app.url, { image: await photo(600, 450) });
    assert.equal(r.body.error, 'too_small');

    r = await submit(app.url, { image: good, origin: 'https://evil.example' });
    assert.equal(r.status, 403);

    r = await submit(app.url, { image: Buffer.alloc(4 * 1024 * 1024, 1) });
    assert.equal(r.status, 413);
    assert.equal(r.body.error, 'too_large');

    const res = await fetch(`${app.url}/api/submit`, { method: 'POST', body: good, headers: { 'content-type': 'image/jpeg' } });
    assert.equal(res.status, 415);

    assert.equal((await fetch(`${app.url}/api/submit`)).status, 405);
    assert.deepEqual(await pendingFiles(), [`${approvedId}.json`, `${approvedId}.webp`].sort());
  });

  test('the same photo cannot be submitted twice', async () => {
    const image = await photo(1200, 900);
    const first = await submit(app.url, { image });
    assert.equal(first.status, 202);
    // Re-encoded differently, same picture.
    const again = await sharp(image).webp({ quality: 70 }).toBuffer();
    const r = await submit(app.url, { image: again, type: 'image/webp' });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'duplicate');
    await waitFor(() => photoMsg(first.body.id));
    tg.callback(ADMIN, `r:${first.body.id}`, msgFor(first.body.id));
    await waitFor(async () => !(await pendingFiles()).some((f) => f.startsWith(first.body.id)));
  });

  test('per-IP rate limit answers 429 with Retry-After', async () => {
    const ip = '198.51.100.7';
    const fake = Buffer.from('not an image');
    for (let i = 0; i < 4; i++) assert.equal((await submit(app.url, { image: fake, ip })).status, 422);
    const r = await submit(app.url, { image: fake, ip });
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers.get('retry-after')) > 0);
    // Another IP is unaffected.
    assert.equal((await submit(app.url, { image: fake, ip: '198.51.100.8' })).status, 422);
  });

  test('callbacks from anyone but the admin, and malformed ids, do nothing', async () => {
    const cq1 = tg.callback(4242, `a:${approvedId}`, msgFor(approvedId));
    await waitFor(() => answers(cq1));
    assert.equal(answers(cq1).params.text, 'Not allowed.');

    const cq2 = tg.callback(ADMIN, 'a:../../../etc/passwd', msgFor(approvedId));
    await waitFor(() => answers(cq2));
    assert.equal(answers(cq2).params.text, 'Unknown action.');

    assert.ok(existsSync(join(config.pendingDir, `${approvedId}.webp`)));
    assert.deepEqual(await manifest(), []);
  });

  test('approve publishes pack-shaped renditions; a second tap is harmless', async () => {
    tg.callback(ADMIN, `a:${approvedId}`, msgFor(approvedId));
    tg.callback(ADMIN, `a:${approvedId}`, msgFor(approvedId)); // double tap
    await waitFor(async () => (await manifest()).length === 1);
    await waitFor(() => editsFor(approvedId).some((c) => /Already published/.test(c.params.caption)));

    const [entry] = await manifest();
    assert.equal(entry.id, approvedId);
    assert.equal(entry.style, 'community');
    assert.equal(entry.title, 'Київ навесні');
    assert.equal(entry.by, 'Оля 🌻');
    assert.equal(entry.w, 2048);
    assert.equal(entry.h, 1536);
    assert.deepEqual(Object.keys(entry.files).sort(), ['avif1024', 'avif2048', 'thumb', 'webp1024', 'webp2048']);
    const sizes = { avif2048: [2048, 1536], webp2048: [2048, 1536], avif1024: [1024, 768], webp1024: [1024, 768], thumb: [320, 240] };
    for (const [k, f] of Object.entries(entry.files)) {
      const m = await sharp(join(config.communityDir, f)).metadata();
      assert.deepEqual([m.width, m.height], sizes[k], k);
      assert.equal(m.exif, undefined, `${k} has no EXIF`);
    }
    assert.ok(!existsSync(join(config.pendingDir, `${approvedId}.webp`)), 'pending copy removed');
    // Both admins' copies are marked approved, each exactly once; the double tap only re-marks the pressed one.
    const approvedEdits = editsFor(approvedId).filter((c) => /✅ Approved/.test(c.params.caption));
    assert.deepEqual(approvedEdits.map((c) => [Number(c.params.chat_id), c.params.message_id]).sort(), [
      [ADMIN, msgFor(approvedId).message_id],
      [ADMIN2, msgFor(approvedId, ADMIN2).message_id],
    ].map(([c, m]) => [Number(c), m]).sort());
    assert.equal(approvedEdits[0].params.reply_markup.inline_keyboard[0][0].callback_data, `u:${approvedId}`);
  });

  test('reject deletes the submission immediately', async () => {
    const r = await submit(app.url, { image: await photo(2048, 1536, { format: 'png' }), type: 'image/png' });
    assert.equal(r.status, 202);
    await waitFor(() => photoMsg(r.body.id));
    tg.callback(ADMIN, `r:${r.body.id}`, msgFor(r.body.id));
    await waitFor(async () => !(await pendingFiles()).some((f) => f.startsWith(r.body.id)));
    // Approving it afterwards finds nothing.
    tg.callback(ADMIN, `a:${r.body.id}`, msgFor(r.body.id));
    await waitFor(() => tg.calls.some((c) => c.method === 'editMessageCaption' && /No longer pending/.test(c.params.caption) && c.params.caption.includes(r.body.id)));
    assert.equal((await manifest()).length, 1);
  });

  test('unpublish takes an image down from the manifest and disk', async () => {
    tg.callback(ADMIN, `u:${approvedId}`, msgFor(approvedId));
    await waitFor(async () => (await manifest()).length === 0);
    const left = (await readdir(config.communityDir)).filter((f) => f.startsWith(approvedId));
    assert.deepEqual(left, []);
  });

  test('an admin adds a picture by sending it to the bot: published at once, any aspect', async () => {
    const before = (await manifest()).length;
    tg.files.set('own1', await photo(1600, 900)); // 16:9: centre-cropped to 4:3
    tg.push({ message: { message_id: 500, from: { id: ADMIN }, chat: { id: ADMIN }, caption: 'Kyiv at dusk', photo: [
      { file_id: 'thumb', width: 90, height: 51 },
      { file_id: 'own1', width: 1600, height: 900 },
    ] } });
    const added = await waitFor(() => tg.calls.find((c) => c.method === 'sendPhoto' && /Added to the pool/.test(c.params.caption ?? '')));
    const m = await manifest();
    assert.equal(m.length, before + 1);
    const [e] = m;
    assert.equal(e.title, 'Kyiv at dusk');
    assert.equal(e.style, 'curated');
    assert.ok(added.params.caption.includes(e.id));
    assert.ok(added.params.reply_markup.includes(`u:${e.id}`), 'offers Unpublish');
    const meta = await sharp(join(config.communityDir, e.files.webp2048)).metadata();
    assert.deepEqual([meta.width, meta.height], [2048, 1536]);
    assert.equal((await pendingFiles()).filter((f) => f.includes(e.id)).length, 0, 'never queued for review');

    // The same picture again is refused; so is one too small, and one from a non-admin.
    tg.push({ message: { message_id: 501, from: { id: ADMIN }, chat: { id: ADMIN }, document: { file_id: 'own1', mime_type: 'image/jpeg' } } });
    await waitFor(() => tg.calls.some((c) => c.method === 'sendMessage' && /Already in the pool/.test(c.params.text)));
    tg.files.set('tiny', await photo(600, 450));
    tg.push({ message: { message_id: 502, from: { id: ADMIN }, chat: { id: ADMIN }, photo: [{ file_id: 'tiny', width: 600, height: 450 }] } });
    await waitFor(() => tg.calls.some((c) => c.method === 'sendMessage' && /Too small/.test(c.params.text)));
    tg.files.set('stranger', await photo(1600, 1200));
    tg.push({ message: { message_id: 503, from: { id: 4242 }, chat: { id: 4242 }, photo: [{ file_id: 'stranger', width: 1600, height: 1200 }] } });
    tg.push({ message: { message_id: 504, from: { id: ADMIN }, chat: { id: ADMIN }, text: '/help' } }); // a marker after it
    await waitFor(() => tg.calls.some((c) => c.method === 'sendMessage' && /Send a photo/.test(c.params.text)));
    assert.ok(!tg.calls.some((c) => c.method === 'getFile' && c.params.file_id === 'stranger'), 'non-admin photo ignored');
    assert.equal((await manifest()).length, before + 1);
  });

  test('a submission that never reached Telegram is re-sent after a restart', async () => {
    await app.stop();
    const offline = { ...config, tg: { ...config.tg, token: '' } };
    app = await startApp(offline, quiet);
    const r = await submit(app.url, { image: await photo(1200, 900) });
    assert.equal(r.status, 202);
    await app.stop();
    assert.equal(photoMsg(r.body.id), undefined);
    app = await startApp(config, quiet);
    await waitFor(() => photoMsg(r.body.id));
  });
});
