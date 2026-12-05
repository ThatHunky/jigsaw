// Telegram login + cross-device progress sync. Mounted into the HTTP server from http.mjs.
//
//   GET  /api/auth/telegram/start?return=/path   302 to oauth.telegram.org (code + PKCE)
//   GET  /api/auth/telegram/callback             code exchange, id_token check, session cookie,
//                                                302 back to <return>#tg-login=ok (or =<error>)
//   POST /api/auth/telegram                      { initData } (Mini App) or legacy widget fields
//   GET  /api/me                                 { user | null, login: { web, miniApp } }
//   POST /api/logout                             { ok: true }
//   GET  /api/progress                           { progress | null }            (401 if logged out)
//   PUT  /api/progress                           body: Progress -> { progress } (merged; 401 if logged out)
//
// The session cookie is `__Host-jg_sid`: HttpOnly, Secure, SameSite=Lax, Path=/.

import { createHash, randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { createOidcClient, TG_ISSUER, verifyInitData, verifyWidgetData } from './auth.mjs';
import { openSyncDb } from './db.mjs';
import { mergeProgress, normalizeProgress, ProgressError } from './progress.mjs';
import { RateLimiter } from './http.mjs';

export const SESSION_COOKIE = '__Host-jg_sid';
const STATE_COOKIE = '__Host-jg_oauth';
const STATE_TTL_MS = 10 * 60_000;
const MAX_OPEN_STATES = 5000;
const MAX_PROGRESS_BYTES = 1024 * 1024;
const MAX_AUTH_BYTES = 16 * 1024;

/** Sync settings, read from the same env as config.mjs (see .env.example). */
export function loadSyncConfig(env = process.env, base) {
  const num = (k, d) => (env[k] === undefined || env[k] === '' ? d : Number(env[k]));
  const botToken = (env.TG_LOGIN_BOT_TOKEN || env.TG_BOT_TOKEN || '').trim();
  const allowedOrigins = base?.allowedOrigins ?? ['https://jigsaw.dobrovolskyi.com.ua'];
  const publicOrigin = (env.PUBLIC_ORIGIN || allowedOrigins[0] || '').replace(/\/+$/, '');
  return {
    dbPath: env.SYNC_DB || join(base ? dirname(base.pendingDir) : 'data', 'sync.db'),
    allowedOrigins,
    publicOrigin,
    ipHeader: base?.ipHeader ?? 'x-real-ip',
    botToken,
    clientId: (env.TG_LOGIN_CLIENT_ID || botToken.split(':')[0] || '').trim(),
    clientSecret: (env.TG_LOGIN_CLIENT_SECRET || '').trim(),
    oauthBase: (env.TG_OAUTH_BASE || TG_ISSUER).replace(/\/+$/, ''),
    sessionTtlMs: num('SESSION_TTL_DAYS', 180) * 86400_000,
    authMaxAgeS: num('AUTH_MAX_AGE_S', 86400),
    authPerIpPerHour: num('AUTH_PER_IP_PER_HOUR', 30),
  };
}

class ApiError extends Error {
  constructor(status, code, headers = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

function json(res, status, body, headers = {}) {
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

function redirect(res, location, cookies = []) {
  res.writeHead(302, { location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'set-cookie': cookies });
  res.end();
}

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

const cookie = (name, value, maxAgeS) =>
  `${name}=${value}; Path=/; Max-Age=${maxAgeS}; HttpOnly; Secure; SameSite=Lax`;

async function readJson(req, max) {
  if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) throw new ApiError(415, 'expected_json');
  if (Number(req.headers['content-length']) > max) throw new ApiError(413, 'too_large');
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > max) throw new ApiError(413, 'too_large');
    chunks.push(c);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ApiError(400, 'bad_json');
  }
}

/** A same-site path to return to after login; anything else becomes "/". */
function safeReturn(v) {
  if (typeof v !== 'string' || v.length > 200 || !/^\/(?![/\\])[^\s#]*$/.test(v) || v.startsWith('/api/')) return '/';
  return v;
}

export function createSyncRoutes({ config, db, log = console, fetchImpl = fetch }) {
  const oidc = createOidcClient({
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    redirectUri: config.publicOrigin && `${config.publicOrigin}/api/auth/telegram/callback`,
    base: config.oauthBase,
    fetchImpl,
  });
  const limiter = new RateLimiter([{ windowMs: 3600_000, max: config.authPerIpPerHour }]);
  const prune = setInterval(() => {
    limiter.prune();
    db.prune();
  }, 3600_000).unref();

  const clientIp = (req) => {
    const h = config.ipHeader && req.headers[config.ipHeader];
    return (Array.isArray(h) ? h[0] : h)?.split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
  };
  const rateLimit = (req) => {
    const ip = clientIp(req);
    const wait = limiter.retryAfter(ip);
    if (wait) throw new ApiError(429, 'rate_limited', { 'retry-after': String(wait) });
    limiter.record(ip);
  };
  // State-changing calls must come from the site itself. Browsers always send Origin on
  // POST/PUT fetches; the JSON content type also forces a CORS preflight from other origins.
  const checkOrigin = (req) => {
    const origin = req.headers.origin;
    if (origin && !config.allowedOrigins.includes(origin)) throw new ApiError(403, 'bad_origin');
  };
  const sessionToken = (req) => parseCookies(req.headers.cookie)[SESSION_COOKIE];
  const currentUser = (req) => db.sessionUser(sessionToken(req));
  const requireUser = (req) => {
    const u = currentUser(req);
    if (!u) throw new ApiError(401, 'not_logged_in');
    return u;
  };
  const publicUser = (u) => u && { id: u.id, name: u.name, ...(u.username ? { username: u.username } : {}), ...(u.photo ? { photo: u.photo } : {}) };

  function login(user) {
    db.upsertUser(user);
    const token = db.createSession(user.id, config.sessionTtlMs);
    log.info(`[auth] login ${user.id}`);
    return cookie(SESSION_COOKIE, token, Math.floor(config.sessionTtlMs / 1000));
  }

  async function start(req, res, url) {
    if (!oidc.configured) throw new ApiError(503, 'login_not_configured');
    rateLimit(req);
    db.prune();
    if (db.countOauthStates() >= MAX_OPEN_STATES) throw new ApiError(503, 'busy', { 'retry-after': '60' });
    const state = randomBytes(24).toString('base64url');
    const verifier = randomBytes(48).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    db.addOauthState(state, verifier, safeReturn(url.searchParams.get('return')), STATE_TTL_MS);
    redirect(res, oidc.authorizeUrl({ state, codeChallenge: challenge }), [
      cookie(STATE_COOKIE, state, STATE_TTL_MS / 1000),
    ]);
  }

  async function callback(req, res, url) {
    const clearState = cookie(STATE_COOKIE, '', 0);
    const back = (returnTo, result, extra = []) => redirect(res, `${returnTo}#tg-login=${result}`, [clearState, ...extra]);

    const state = url.searchParams.get('state') ?? '';
    const code = url.searchParams.get('code');
    // The state must match the cookie set by /start in this same browser (login CSRF).
    const cookieState = parseCookies(req.headers.cookie)[STATE_COOKIE];
    const pending = state && cookieState === state ? db.takeOauthState(state) : null;
    if (!pending) return back('/', 'expired');
    if (!code) return back(pending.returnTo, url.searchParams.get('error') === 'access_denied' ? 'cancelled' : 'failed');

    let r;
    try {
      r = await oidc.exchange({ code, codeVerifier: pending.verifier });
    } catch (e) {
      log.error(`[auth] oidc exchange: ${e.message}`);
      return back(pending.returnTo, 'failed');
    }
    if (!r.ok) {
      log.warn(`[auth] oidc rejected: ${r.reason}${r.claims ? ` (claims: ${r.claims.join(',')})` : ''}`);
      return back(pending.returnTo, 'failed');
    }
    back(pending.returnTo, 'ok', [login(r.user)]);
  }

  async function postAuth(req, res) {
    checkOrigin(req);
    rateLimit(req);
    const body = await readJson(req, MAX_AUTH_BYTES);
    const opts = { maxAgeS: config.authMaxAgeS };
    const r =
      typeof body?.initData === 'string'
        ? verifyInitData(body.initData, config.botToken, opts)
        : verifyWidgetData(body, config.botToken, opts);
    if (!r.ok) {
      if (r.reason === 'not_configured') throw new ApiError(503, 'login_not_configured');
      throw new ApiError(401, r.reason === 'stale' ? 'stale_auth' : 'bad_auth');
    }
    json(res, 200, { user: publicUser(r.user) }, { 'set-cookie': login(r.user) });
  }

  const routes = {
    'GET /api/auth/telegram/start': start,
    'GET /api/auth/telegram/callback': callback,
    'POST /api/auth/telegram': postAuth,
    'GET /api/me': async (req, res) =>
      json(res, 200, {
        user: publicUser(currentUser(req)),
        login: { web: oidc.configured, miniApp: Boolean(config.botToken) },
      }),
    'POST /api/logout': async (req, res) => {
      checkOrigin(req);
      db.deleteSession(sessionToken(req));
      json(res, 200, { ok: true }, { 'set-cookie': cookie(SESSION_COOKIE, '', 0) });
    },
    'GET /api/progress': async (req, res) => {
      const u = requireUser(req);
      json(res, 200, { progress: db.getProgress(u.id) });
    },
    'PUT /api/progress': async (req, res) => {
      checkOrigin(req);
      const u = requireUser(req);
      const body = await readJson(req, MAX_PROGRESS_BYTES);
      let incoming;
      try {
        incoming = normalizeProgress(body);
      } catch (e) {
        if (e instanceof ProgressError) throw new ApiError(400, 'bad_progress', { 'x-bad-field': e.field.slice(0, 64) });
        throw e;
      }
      const merged = db.updateProgress(u.id, (stored) => mergeProgress(stored, incoming));
      json(res, 200, { progress: merged });
    },
  };
  const paths = new Set(Object.keys(routes).map((k) => k.split(' ')[1]));

  /** Handles a request if it is one of ours; returns false otherwise. */
  async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://local');
    if (!paths.has(url.pathname)) return false;
    try {
      const fn = routes[`${req.method} ${url.pathname}`];
      if (!fn) throw new ApiError(405, 'method_not_allowed');
      await fn(req, res, url);
    } catch (e) {
      if (!(e instanceof ApiError)) {
        log.error(`[sync] ${req.method} ${url.pathname}: ${e.stack ?? e}`);
        e = new ApiError(500, 'internal');
      }
      if (res.headersSent) {
        res.destroy();
        return true;
      }
      const close = !req.complete;
      json(res, e.status, { error: e.code }, { ...e.headers, ...(close ? { connection: 'close' } : {}) });
      if (close) res.on('finish', () => req.destroy());
    }
    return true;
  }

  return { handle, close: () => clearInterval(prune) };
}

/** Opens the sync DB and returns { handle, close } for startApp's `extra.routes`. */
export function startSync(baseConfig, log = console, env = process.env) {
  const config = loadSyncConfig(env, baseConfig);
  const db = openSyncDb(config.dbPath);
  db.prune();
  const routes = createSyncRoutes({ config, db, log });
  if (!config.clientId || !config.clientSecret) log.warn('[auth] TG_LOGIN_CLIENT_SECRET not set: web login is off');
  return {
    handle: routes.handle,
    close() {
      routes.close();
      db.close();
    },
  };
}
