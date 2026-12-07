// Anonymous statistics: finished puzzles (public aggregates, map of Ukraine) and
// usage/performance events (owner only, via the bot's /stats). Mounted from main.mjs.
//
//   POST /api/stats/solve    a finished puzzle            -> 204
//   POST /api/stats/event    open/start/abandon/perf/error -> 204
//   GET  /api/stats/public   aggregates, cached ~60 s      -> 200 JSON
//
// The contract is documented in README.md ("Stats"). Bodies may be text/plain or
// application/json (navigator.sendBeacon / fetch keepalive). Invalid, duplicate and
// rate-limited posts are dropped silently with 204 too; the X-Stats header says which.
//
// Privacy: the client IP is used only for rate limiting (in memory) and for the geo lookup.
// The User-Agent is reduced to platform/browser families. Neither is stored or logged.

import { isIP } from 'node:net';
import { join } from 'node:path';
import { cleanIp, createGeo, GEO_ATTRIBUTION, geoDbPath } from './geo.mjs';
import { RateLimiter } from './http.mjs';
import { openStatsDb, utcDay, utcHour } from './stats-db.mjs';
import { summaryText } from './stats-report.mjs';
import { UA_REGIONS } from './ua-regions.mjs';

const HOUR = 3600_000;
const DAY = 24 * HOUR;
export const SIZES = [24, 35, 48, 70, 100, 150, 216, 300, 400, 500];
/** Copy of WEEK in web/src/daily.ts: the daily's piece count by UTC weekday of its date. Keep in sync. */
const DAILY_WEEK = [70, 24, 35, 35, 48, 48, 70];
export const MIN_SOLVES = 3; // privacy threshold for any time figure
export const MAX_BODY = 2048;
export const MAX_SECS = 48 * 3600;
export const minSecs = (pieces) => Math.ceil(pieces * 0.5);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** web/public/ua-regions.json is built from Natural Earth (public domain; credit is a courtesy). */
export const MAP_ATTRIBUTION = { text: 'Made with Natural Earth', url: 'https://www.naturalearthdata.com', licence: 'Public domain' };

/** Stats settings, read from the same env as config.mjs (see .env.example). */
export function loadStatsConfig(env = process.env, base) {
  const num = (k, d) => {
    const v = env[k];
    if (v === undefined || v === '') return d;
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error(`${k} must be a number, got ${JSON.stringify(v)}`);
    return n;
  };
  const dataDir = base ? join(base.pendingDir, '..') : 'data';
  return {
    dbPath: env.STATS_DB || join(dataDir, 'stats.db'),
    geoPath: geoDbPath(env, dataDir),
    allowedOrigins: base?.allowedOrigins ?? ['https://jigsaw.dobrovolskyi.com.ua'],
    ipHeader: base?.ipHeader ?? 'x-real-ip',
    solvesPerIpPerHour: num('STATS_SOLVES_PER_IP_PER_HOUR', 60),
    solvesPerIpPerDay: num('STATS_SOLVES_PER_IP_PER_DAY', 400),
    solvesPerDevicePerHour: num('STATS_SOLVES_PER_DEVICE_PER_HOUR', 30),
    eventsPerIpPerHour: num('STATS_EVENTS_PER_IP_PER_HOUR', 600),
    eventsPerDevicePerHour: num('STATS_EVENTS_PER_DEVICE_PER_HOUR', 200),
    globalPerHour: num('STATS_GLOBAL_PER_HOUR', 20000),
    eventRetentionDays: num('STATS_EVENT_RETENTION_DAYS', 180),
    solveRetentionDays: num('STATS_SOLVE_RETENTION_DAYS', 0),
    publicCacheMs: num('STATS_PUBLIC_CACHE_S', 60) * 1000,
  };
}

// ---------------------------------------------------------------- small validators
const isInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const isNum = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
const bool = (v) => (typeof v === 'boolean' ? v : null);
const round = (v, step) => Math.round(v / step) * step;

const dayToUtc = (k) => {
  if (typeof k !== 'string' || !DAY_RE.test(k)) return NaN;
  const t = Date.parse(`${k}T00:00:00Z`);
  return Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== k ? NaN : t;
};
export const dailyPieces = (k) => DAILY_WEEK[new Date(dayToUtc(k)).getUTCDay()];

/** Date in Europe/Kyiv (the default "today" for the daily on the public page). */
export const kyivDay = (now = Date.now()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);

/** A daily date the server accepts now: within one day of the current UTC date. */
export function plausibleDailyDay(k, now = Date.now()) {
  const t = dayToUtc(k);
  const today = dayToUtc(utcDay(now));
  return Number.isFinite(t) && Math.abs(t - today) <= DAY;
}

const PACK_ID = /^[a-z0-9]+(?:-[a-z0-9]+){1,6}$/;
/** Picture key -> stored value. Never identifying: ids of public pictures, or 'photo'/'scene'. */
export function normalisePicture(v) {
  if (typeof v !== 'string' || v.length > 64) return null;
  if (v === 'photo') return 'photo';
  if (v === 'scene' || /^scene:\d{1,6}$/.test(v)) return 'scene';
  const id = v.startsWith('pack:') ? v.slice(5) : v;
  return id.length <= 48 && PACK_ID.test(id) ? id : null;
}

const DEVICE_RE = /^[A-Za-z0-9_-]{16,64}$/;
const LANG_RE = /^[a-z]{2}$/;
const ERROR_RE = /^[a-z0-9]+(?:-[a-z0-9]+){0,5}$/;

/** Coarse client facts shared by both POST bodies. */
function clientFacts(c) {
  if (!c || typeof c !== 'object' || Array.isArray(c)) return { device: null, lang: null, tg: null, pwa: null };
  const lang = typeof c.lang === 'string' ? c.lang.slice(0, 2).toLowerCase() : null;
  return {
    device: typeof c.device === 'string' && DEVICE_RE.test(c.device) ? c.device : null,
    lang: lang && LANG_RE.test(lang) ? lang : null,
    tg: bool(c.tg),
    pwa: bool(c.pwa),
  };
}

/** Platform and browser families from a User-Agent. The header itself is not kept. */
export function uaFamilies(ua) {
  const s = typeof ua === 'string' ? ua.slice(0, 512) : '';
  const platform = /Android/i.test(s) ? 'android'
    : /iPhone|iPad|iPod/.test(s) ? 'ios'
    : /CrOS/.test(s) ? 'chromeos'
    : /Windows/.test(s) ? 'windows'
    : /Macintosh|Mac OS X/.test(s) ? 'macos'
    : /Linux/.test(s) ? 'linux'
    : 'other';
  const browser = /YaBrowser/.test(s) ? 'yandex'
    : /SamsungBrowser/.test(s) ? 'samsung'
    : /OPR\/|Opera/.test(s) ? 'opera'
    : /Edg(A|iOS)?\//.test(s) ? 'edge'
    : /Firefox\/|FxiOS/.test(s) ? 'firefox'
    : /; wv\)/.test(s) ? 'webview'
    : /CriOS|Chrome\//.test(s) ? 'chrome'
    : /Safari\//.test(s) && /AppleWebKit/.test(s) ? 'safari'
    : /AppleWebKit/.test(s) && platform === 'ios' ? 'webview'
    : 'other';
  return { platform, browser };
}

/** WebGL renderer string -> coarse family ("adreno-6xx", "mali-g7x", "apple", ...). Not a fingerprint. */
export function gpuFamily(v) {
  if (typeof v !== 'string' || !v.trim()) return null;
  const s = v.slice(0, 200).toLowerCase();
  let m;
  if (/swiftshader/.test(s)) return 'swiftshader';
  if (/llvmpipe|softpipe|software|microsoft basic render/.test(s)) return 'software';
  if ((m = /adreno[^0-9]{0,8}(\d)/.exec(s))) return `adreno-${m[1]}xx`;
  if ((m = /mali[-\s]?([gt])?(\d)/.exec(s))) return `mali-${m[1] ?? ''}${m[2]}x`;
  if (/apple/.test(s)) return 'apple';
  if (/powervr|imagination/.test(s)) return 'powervr';
  if (/xclipse/.test(s)) return 'xclipse';
  if (/maleoon/.test(s)) return 'maleoon';
  if (/nvidia|geforce|quadro|rtx|gtx/.test(s)) return 'nvidia';
  if (/radeon|amd|ati /.test(s)) return 'amd';
  if (/intel|iris|uhd graphics|hd graphics/.test(s)) return 'intel';
  if (/videocore|v3d|broadcom/.test(s)) return 'videocore';
  if (/webkit webgl|^webgl|mozilla/.test(s)) return 'masked';
  return 'other';
}

const viewportBucket = (w, h) => {
  if (!isNum(w, 1, 20000) || !isNum(h, 1, 20000)) return null;
  const s = Math.min(w, h);
  const size = s < 360 ? 'xs' : s < 480 ? 's' : s < 768 ? 'm' : s < 1080 ? 'l' : 'xl';
  return `${size}-${w >= h ? 'land' : 'port'}`;
};

/**
 * Rate-limit key for a client address: IPv4 as is, IPv6 by its /64 (one subscriber's block,
 * whose host part a client can rotate freely). Memory only, like the address itself.
 */
export function limitKey(raw) {
  const ip = cleanIp(raw);
  if (!ip || isIP(ip) !== 6) return ip ?? String(raw);
  const parts = ip.toLowerCase().split('::');
  const head = parts[0] ? parts[0].split(':') : [];
  const tail = parts.length > 1 && parts[1] ? parts[1].split(':') : [];
  const tailLen = tail.reduce((n, g) => n + (g.includes('.') ? 2 : 1), 0);
  const groups = parts.length > 1 ? [...head, ...Array(Math.max(0, 8 - head.length - tailLen)).fill('0'), ...tail] : head;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

// ---------------------------------------------------------------- body validation
/** A finished puzzle, or null if anything is off. */
export function validateSolve(b, now = Date.now()) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
  const { kind, pieces } = b;
  if (kind !== 'daily' && kind !== 'free') return null;
  if (!SIZES.includes(pieces)) return null;
  if (!isNum(b.secs, minSecs(pieces), MAX_SECS)) return null;
  const combo = b.combo ?? 0;
  if (!isInt(combo, 0, pieces)) return null;
  if (b.hint !== undefined && typeof b.hint !== 'boolean') return null;
  let dailyDay = null;
  if (kind === 'daily') {
    if (!plausibleDailyDay(b.day, now) || dailyPieces(b.day) !== pieces) return null;
    dailyDay = b.day;
  }
  return {
    kind,
    daily_day: dailyDay,
    pieces,
    secs: Math.round(b.secs),
    combo,
    picture: normalisePicture(b.picture),
    hint: b.hint === true,
    ...clientFacts(b.client),
  };
}

export const EVENT_TYPES = ['open', 'start', 'abandon', 'perf', 'error'];

/** A usage/perf event with only the fields of its type, or null. */
export function validateEvent(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b) || !EVENT_TYPES.includes(b.type)) return null;
  const e = { type: b.type, ...clientFacts(b.client) };
  const kindPieces = () => {
    if ((b.kind !== 'daily' && b.kind !== 'free') || !SIZES.includes(b.pieces)) return false;
    e.kind = b.kind;
    e.pieces = b.pieces;
    return true;
  };
  switch (b.type) {
    case 'open':
      e.viewport = viewportBucket(b.vw, b.vh);
      break;
    case 'start':
      if (!kindPieces()) return null;
      break;
    case 'abandon':
      if (!kindPieces()) return null;
      if (b.secs !== undefined) {
        if (!isNum(b.secs, 0, MAX_SECS)) return null;
        e.secs = Math.round(b.secs);
      }
      break;
    case 'perf':
      if (!SIZES.includes(b.pieces) || !isNum(b.ftAvg, 0.1, 1000) || !isNum(b.ftP95, 0.1, 2000)) return null;
      e.pieces = b.pieces;
      e.ft_avg = round(b.ftAvg, 0.1);
      e.ft_p95 = round(b.ftP95, 0.1);
      if (b.dpr !== undefined) {
        if (!isNum(b.dpr, 0.25, 8)) return null;
        e.dpr = round(b.dpr, 0.25);
      }
      if (b.loadMs !== undefined) {
        if (!isNum(b.loadMs, 0, 120_000)) return null;
        e.load_ms = Math.round(b.loadMs);
      }
      e.gpu = gpuFamily(b.renderer);
      e.safe = b.safe === true;
      break;
    case 'error':
      if (typeof b.code !== 'string' || b.code.length > 40 || !ERROR_RE.test(b.code)) return null;
      e.code = b.code;
      break;
  }
  return e;
}

// ---------------------------------------------------------------- aggregates
export function median(sorted) {
  const n = sorted.length;
  if (!n) return null;
  return n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
}
const asc = (a, b) => a - b;
const timeCell = (secs) => {
  const s = [...secs].sort(asc);
  const ok = s.length >= MIN_SOLVES;
  return { solves: s.length, median: ok ? Math.round(median(s)) : null, best: ok ? s[0] : null };
};

/**
 * Public aggregates. Every time figure (median, best, pace) is null when its bucket has
 * fewer than MIN_SOLVES solves; counts are always shown.
 */
export function publicAggregates(db, { now = Date.now(), dailyDay = kyivDay(now) } = {}) {
  const rows = db.all('SELECT kind, daily_day AS dd, pieces, secs, country, region, city FROM solves');
  const today = utcDay(now);
  const todayCount = Number(db.get('SELECT count(*) AS n FROM solves WHERE day = ?', today).n);

  const bySize = new Map(SIZES.map((p) => [p, []]));
  for (const r of rows) bySize.get(r.pieces)?.push(r.secs);
  const sizes = {};
  const sizeMedian = new Map();
  for (const [p, secs] of bySize) {
    const cell = timeCell(secs);
    sizes[p] = cell;
    if (cell.median !== null) sizeMedian.set(p, median([...secs].sort(asc)));
  }

  // pace = median of secs / (all-players median for that size): 1.0 typical, below 1 faster.
  const paceOf = (list) => {
    const ratios = list.filter((r) => sizeMedian.has(r.pieces)).map((r) => r.secs / sizeMedian.get(r.pieces)).sort(asc);
    return ratios.length >= MIN_SOLVES ? Math.round(median(ratios) * 100) / 100 : null;
  };

  // Ukraine without a mapped region counts as unknown, not abroad.
  const bucketOf = (r) => (r.country === 'UA' ? (r.region ?? 'unknown') : r.country ? 'outside' : 'unknown');
  const groups = new Map();
  for (const r of rows) {
    const k = bucketOf(r);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }

  const regions = {};
  for (const [k, list] of groups) {
    if (!UA_REGIONS[k]) continue;
    const perSize = {};
    for (const p of SIZES) {
      const secs = list.filter((r) => r.pieces === p).map((r) => r.secs);
      if (secs.length) {
        const c = timeCell(secs);
        perSize[p] = { solves: c.solves, median: c.median };
      }
    }
    const cityCount = new Map();
    for (const r of list) if (r.city) cityCount.set(r.city, (cityCount.get(r.city) ?? 0) + 1);
    const cities = [...cityCount]
      .filter(([, n]) => n >= MIN_SOLVES)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 5)
      .map(([name, n]) => ({ name, solves: n }));
    regions[k] = { solves: list.length, pace: paceOf(list), sizes: perSize, cities };
  }
  const plain = (k) => {
    const list = groups.get(k) ?? [];
    return { solves: list.length, pace: paceOf(list) };
  };

  // Today's daily, keyed on the puzzle's date.
  const dRows = rows.filter((r) => r.kind === 'daily' && r.dd === dailyDay);
  const dGroups = new Map();
  for (const r of dRows) {
    const k = bucketOf(r);
    if (!dGroups.has(k)) dGroups.set(k, []);
    dGroups.get(k).push(r.secs);
  }
  const dRegions = {};
  for (const [k, secs] of dGroups) if (UA_REGIONS[k]) dRegions[k] = timeCell(secs);
  const daily = {
    day: dailyDay,
    pieces: dailyPieces(dailyDay),
    ...timeCell(dRows.map((r) => r.secs)),
    regions: dRegions,
    outside: timeCell(dGroups.get('outside') ?? []),
    unknown: timeCell(dGroups.get('unknown') ?? []),
  };

  return {
    v: 1,
    generated: new Date(now).toISOString(),
    today,
    minSolves: MIN_SOLVES,
    attribution: [GEO_ATTRIBUTION, MAP_ATTRIBUTION],
    totals: { solves: rows.length, today: todayCount, daily: rows.filter((r) => r.kind === 'daily').length },
    sizes,
    regions,
    outside: plain('outside'),
    unknown: plain('unknown'),
    daily,
  };
}

// ---------------------------------------------------------------- HTTP
function send(res, status, body, headers = {}) {
  const data = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, {
    ...(data ? { 'content-type': 'application/json; charset=utf-8' } : {}),
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  res.end(data);
}

class StatsError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

async function readSmallJson(req) {
  const ct = (req.headers['content-type'] ?? '').toLowerCase();
  if (ct && !/^(text\/plain|application\/json)\b/.test(ct)) throw new StatsError(415, 'expected_json');
  if (Number(req.headers['content-length']) > MAX_BODY) throw new StatsError(413, 'too_large');
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > MAX_BODY) throw new StatsError(413, 'too_large');
    chunks.push(c);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return undefined;
  }
}

/**
 * @param {object} opts
 * @param {ReturnType<typeof import('./stats-db.mjs').openStatsDb>} opts.db
 * @param {{lookup(ip: string): {country, region, city}}} opts.geo
 */
export function createStatsRoutes({ config, db, geo, log = console, now = () => Date.now() }) {
  const solveIp = new RateLimiter([
    { windowMs: HOUR, max: config.solvesPerIpPerHour },
    { windowMs: DAY, max: config.solvesPerIpPerDay },
  ]);
  const solveDev = new RateLimiter([{ windowMs: HOUR, max: config.solvesPerDevicePerHour }]);
  const eventIp = new RateLimiter([{ windowMs: HOUR, max: config.eventsPerIpPerHour }]);
  const eventDev = new RateLimiter([{ windowMs: HOUR, max: config.eventsPerDevicePerHour }]);
  const global = new RateLimiter([{ windowMs: HOUR, max: config.globalPerHour }]);
  const limiters = [solveIp, solveDev, eventIp, eventDev, global];
  const prune = setInterval(() => {
    for (const l of limiters) l.prune();
  }, HOUR).unref();

  const clientIp = (req) => {
    const h = config.ipHeader && req.headers[config.ipHeader];
    return (Array.isArray(h) ? h[0] : h)?.split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
  };
  const checkOrigin = (req) => {
    const origin = req.headers.origin;
    if (origin && !config.allowedOrigins.includes(origin)) throw new StatsError(403, 'bad_origin');
  };
  /** 204 with the outcome in X-Stats: stored | invalid | duplicate | limited. */
  const done = (res, outcome) => send(res, 204, undefined, { 'x-stats': outcome });

  /** Shared path of both POSTs: limits, validation, place + UA families, then `store(row)`. */
  async function ingest(req, res, { ipLimiter, devLimiter, validate, store }) {
    checkOrigin(req);
    const t = now();
    const ip = clientIp(req);
    const ipKey = limitKey(ip);
    const body = await readSmallJson(req);
    if (ipLimiter.retryAfter(ipKey, t) || global.retryAfter('*', t)) return done(res, 'limited');
    ipLimiter.record(ipKey, t);
    const v = validate(body, t);
    if (!v) return done(res, 'invalid');
    const dev = v.device ? db.deviceHash(v.device, t) : null;
    if (dev) {
      if (devLimiter.retryAfter(dev, t)) return done(res, 'limited');
      devLimiter.record(dev, t);
    }
    global.record('*', t);
    const { device, ...fields } = v;
    const place = geo.lookup(ip);
    const row = { ...fields, ...uaFamilies(req.headers['user-agent']), ...place, dev, day: utcDay(t), hour: utcHour(t) };
    done(res, store(row) === false ? 'duplicate' : 'stored');
  }

  const cache = new Map(); // daily date -> { at, body }
  function publicStats(req, res, url) {
    const t = now();
    const want = url.searchParams.get('day');
    const kyiv = kyivDay(t);
    // A client may ask for its own local date's daily: allowed within a day of Kyiv's date.
    const day = want && DAY_RE.test(want) && Math.abs(dayToUtc(want) - dayToUtc(kyiv)) <= DAY ? want : kyiv;
    let hit = cache.get(day);
    if (!hit || t - hit.at >= config.publicCacheMs) {
      for (const [k, v] of cache) if (t - v.at >= config.publicCacheMs) cache.delete(k);
      hit = { at: t, body: JSON.stringify(publicAggregates(db, { now: t, dailyDay: day })) };
      cache.set(day, hit);
    }
    const age = Math.floor((t - hit.at) / 1000);
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(hit.body),
      'cache-control': `public, max-age=${Math.max(0, Math.round(config.publicCacheMs / 1000) - age)}`,
      'x-content-type-options': 'nosniff',
    });
    res.end(hit.body);
  }

  const routes = {
    'POST /api/stats/solve': (req, res) =>
      ingest(req, res, { ipLimiter: solveIp, devLimiter: solveDev, validate: validateSolve, store: (r) => db.addSolve(r) }),
    'POST /api/stats/event': (req, res) =>
      ingest(req, res, { ipLimiter: eventIp, devLimiter: eventDev, validate: validateEvent, store: (r) => db.addEvent(r) }),
    'GET /api/stats/public': (req, res, url) => publicStats(req, res, url),
  };
  const paths = new Set(Object.keys(routes).map((k) => k.split(' ')[1]));

  async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://local');
    if (!paths.has(url.pathname)) return false;
    try {
      const fn = routes[`${req.method} ${url.pathname}`];
      if (!fn) throw new StatsError(405, 'method_not_allowed');
      await fn(req, res, url);
    } catch (e) {
      if (!(e instanceof StatsError)) {
        // Message only: never the request (it could carry an IP header).
        log.error(`[stats] ${req.method} ${url.pathname}: ${e.message}`);
        e = new StatsError(500, 'internal');
      }
      if (res.headersSent) {
        res.destroy();
        return true;
      }
      const close = !req.complete;
      send(res, e.status, { error: e.code }, close ? { connection: 'close' } : {});
      if (close) res.on('finish', () => req.destroy());
    }
    return true;
  }

  return { handle, close: () => clearInterval(prune) };
}

/**
 * Opens stats.db and the geo DB; returns { handle, summary, close } for main.mjs.
 * `handle` goes into startApp's routes; `summary()` is the bot's /stats reply.
 */
export function startStats(baseConfig, log = console, env = process.env, opts = {}) {
  const config = loadStatsConfig(env, baseConfig);
  const db = openStatsDb(config.dbPath);
  const geo = opts.geo ?? createGeo({ path: config.geoPath, log });
  const routes = createStatsRoutes({ config, db, geo, log, now: opts.now });
  const housekeeping = () => {
    try {
      const n = db.prune({ eventDays: config.eventRetentionDays, solveDays: config.solveRetentionDays });
      if (n.events || n.solves) log.info(`[stats] pruned ${n.events} events, ${n.solves} solves`);
      geo.reload?.();
    } catch (e) {
      log.error(`[stats] housekeeping: ${e.message}`);
    }
  };
  housekeeping();
  const timer = setInterval(housekeeping, HOUR).unref();
  return {
    config,
    db,
    geo,
    handle: routes.handle,
    summary: (now = Date.now()) => summaryText(db, { now, geo: geo.info }),
    close() {
      clearInterval(timer);
      routes.close();
      db.close();
    },
  };
}
