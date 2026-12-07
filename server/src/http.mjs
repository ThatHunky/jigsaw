// POST /api/submit and GET /api/health.

import { createHmac, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { ImageError, normalizeUpload } from './images.mjs';

const HOUR = 3600_000;
const DAY = 24 * HOUR;

/** Sliding-window counter: key -> timestamps. */
export class RateLimiter {
  constructor(rules) {
    this.rules = rules; // [{ windowMs, max }]
    this.hits = new Map();
  }
  /** Seconds until `key` may try again, or 0. */
  retryAfter(key, now = Date.now()) {
    const ts = this.hits.get(key) ?? [];
    let wait = 0;
    for (const { windowMs, max } of this.rules) {
      const inWindow = ts.filter((t) => now - t < windowMs);
      if (inWindow.length >= max) wait = Math.max(wait, inWindow[inWindow.length - max] + windowMs - now);
    }
    return Math.ceil(wait / 1000);
  }
  record(key, now = Date.now()) {
    const longest = Math.max(...this.rules.map((r) => r.windowMs));
    const ts = (this.hits.get(key) ?? []).filter((t) => now - t < longest);
    ts.push(now);
    this.hits.set(key, ts);
  }
  prune(now = Date.now()) {
    const longest = Math.max(...this.rules.map((r) => r.windowMs));
    for (const [k, ts] of this.hits) if (!ts.some((t) => now - t < longest)) this.hits.delete(k);
  }
}

export class HttpError extends Error {
  constructor(status, code, headers = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

/** Strips control/format characters, collapses whitespace, caps code points. Keeps Cyrillic, emoji etc. */
export function cleanText(v, max) {
  if (typeof v !== 'string') return null;
  const s = v
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const capped = [...s].slice(0, max).join('').trim();
  return capped || null;
}

export async function readBody(req, max) {
  const declared = Number(req.headers['content-length']);
  if (declared > max) throw new HttpError(413, 'too_large');
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > max) throw new HttpError(413, 'too_large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function sendJson(res, status, body, headers = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  res.end(data);
}

/**
 * @param {object} opts
 * @param {(req, res, path: string) => Promise<boolean>} [opts.routes]
 *   Extra API routes, tried after /api/health and /api/submit and before the 404.
 *   Return true once the request is handled; throw HttpError for error replies.
 */
export function createHttpServer({ config, store, onSubmitted, routes, log = console }) {
  const perIp = new RateLimiter([
    { windowMs: HOUR, max: config.perIpPerHour },
    { windowMs: DAY, max: config.perIpPerDay },
  ]);
  const global = new RateLimiter([{ windowMs: HOUR, max: config.globalPerHour }]);
  const salt = randomBytes(16);
  const submitterTag = (ip) => createHmac('sha256', salt).update(ip).digest('hex').slice(0, 8);
  let decoding = 0;

  const clientIp = (req) => {
    const h = config.ipHeader && req.headers[config.ipHeader];
    return (Array.isArray(h) ? h[0] : h)?.split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
  };

  async function submit(req, res) {
    const origin = req.headers.origin;
    if (origin && !config.allowedOrigins.includes(origin)) throw new HttpError(403, 'bad_origin');
    if (!/^multipart\/form-data\b/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'expected_multipart');

    const ip = clientIp(req);
    const wait = Math.max(perIp.retryAfter(ip), global.retryAfter('*'));
    if (wait) throw new HttpError(429, 'rate_limited', { 'retry-after': String(wait) });
    if ((await store.countPending()) >= config.maxPending) throw new HttpError(503, 'queue_full', { 'retry-after': '3600' });
    if (decoding >= config.maxConcurrentDecodes) throw new HttpError(503, 'busy', { 'retry-after': '5' });
    perIp.record(ip); // every attempt that gets this far counts, valid or not

    const body = await readBody(req, config.maxBodyBytes);
    let form;
    try {
      form = await new Request('http://local/', { method: 'POST', headers: { 'content-type': req.headers['content-type'] }, body }).formData();
    } catch {
      throw new HttpError(400, 'bad_form');
    }
    if (!['yes', 'true', 'on', '1'].includes(String(form.get('consent') ?? '').toLowerCase())) {
      throw new HttpError(400, 'consent_required');
    }
    const file = form.get('image');
    if (!(file instanceof Blob) || file.size === 0) throw new HttpError(400, 'missing_image');
    const nickname = cleanText(form.get('nickname'), 32);
    const title = cleanText(form.get('title'), 60);

    let normalized;
    // Re-check after the upload: the check above ran before an await, so uploads that were
    // in flight together all passed it. This check and the increment run with no await between.
    if (decoding >= config.maxConcurrentDecodes) throw new HttpError(503, 'busy', { 'retry-after': '5' });
    decoding++;
    try {
      normalized = await normalizeUpload(Buffer.from(await file.arrayBuffer()));
    } catch (e) {
      if (e instanceof ImageError) throw new HttpError(422, e.code);
      throw e;
    } finally {
      decoding--;
    }

    const result = await store.addPending(normalized, { nickname, title, submitter: submitterTag(ip) }, config.maxPending);
    if (result.error === 'duplicate') throw new HttpError(409, 'duplicate');
    if (result.error === 'queue_full') throw new HttpError(503, 'queue_full', { 'retry-after': '3600' });
    global.record('*');
    log.info(`[submit] ${result.record.id} from ${result.record.submitter}`);
    onSubmitted?.(result.record);
    sendJson(res, 202, { status: 'pending', id: result.record.id });
  }

  const server = createServer(async (req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    try {
      if (path === '/api/health' && req.method === 'GET') return sendJson(res, 200, { ok: true });
      if (path === '/api/submit') {
        if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed', { allow: 'POST' });
        return await submit(req, res);
      }
      if (routes && (await routes(req, res, path))) return;
      throw new HttpError(404, 'not_found');
    } catch (e) {
      if (!(e instanceof HttpError)) {
        log.error(`[http] ${req.method} ${path}: ${e.stack ?? e}`);
        e = new HttpError(500, 'internal');
      }
      // Refused submissions leave a trace (status and reason only), so "my photo never arrived" can be answered.
      if (path === '/api/submit' && e.status !== 405) log.info(`[submit] refused ${e.status} ${e.code}`);
      if (res.headersSent) return res.destroy();
      // An unread request body (e.g. too large) must not be left on a keep-alive socket.
      const close = !req.complete;
      sendJson(res, e.status, { error: e.code }, { ...e.headers, ...(close ? { connection: 'close' } : {}) });
      if (close) res.on('finish', () => req.destroy());
    }
  });
  server.requestTimeout = 60_000;
  server.headersTimeout = 15_000;

  const pruner = setInterval(() => {
    perIp.prune();
    global.prune();
  }, HOUR).unref();
  server.on('close', () => clearInterval(pruner));
  return server;
}
