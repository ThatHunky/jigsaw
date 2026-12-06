// Anonymous stats: validation, rate limits, privacy (no IP on disk, day-salted device hash,
// threshold on time figures), aggregates, geo mapping, the bot's /stats.
// The real DB-IP file is only used if GEOIP_TEST_DB points at it (the test skips otherwise).

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { loadConfig } from '../src/config.mjs';
import { cleanIp, createGeo, isPrivateIp, placeFromRecord } from '../src/geo.mjs';
import { startApp } from '../src/main.mjs';
import { openStatsDb, utcDay } from '../src/stats-db.mjs';
import { summaryText } from '../src/stats-report.mjs';
import {
  dailyPieces, gpuFamily, limitKey, normalisePicture, publicAggregates, startStats, uaFamilies, validateEvent, validateSolve,
} from '../src/stats.mjs';
import { normaliseCity, regionCodeFromName, UA_REGION_CODES } from '../src/ua-regions.mjs';

const ORIGIN = 'https://jigsaw.example';
const quiet = { info() {}, warn() {}, error: (...a) => console.error(...a) };
const DAY = 86400_000;
const DEVICE = 'dev_AAAAAAAAAAAAAAAAAAAAAA';

/** A daily date close to `now` whose piece count is known. */
const todayKey = (now = Date.now()) => utcDay(now);

// Fake geo DB records, keyed by IP (shape of DB-IP City Lite).
const rec = (country, sub, city) => ({ country: { iso_code: country }, subdivisions: sub ? [{ names: { en: sub } }] : undefined, city: city ? { names: { en: city } } : undefined });
const FAKE_GEO = {
  '203.0.113.10': rec('UA', 'Lviv', 'Lviv (Halytskyi District)'),
  '203.0.113.11': rec('UA', 'Lviv', 'Stryi'),
  '203.0.113.20': rec('UA', 'Kyiv City', 'Kyiv'),
  '203.0.113.21': rec('UA', 'Kyiv', 'Brovary'),
  '203.0.113.30': rec('RU', 'Crimea', 'Simferopol'),
  '203.0.113.40': rec('PL', 'Mazovia', 'Warsaw'),
  '2001:db8::77': rec('UA', 'Odessa', 'Odessa (Prymors\'kyi district)'),
};
const fakeGeo = () => createGeo({ reader: { get: (ip) => FAKE_GEO[ip] ?? null }, log: quiet });

const solve = (over = {}) => ({ kind: 'free', pieces: 24, secs: 120, combo: 3, picture: 'pack:lofi-canal-dusk', hint: false, client: { device: DEVICE, lang: 'uk', tg: false, pwa: true }, ...over });

// ---------------------------------------------------------------- pure functions
describe('validation', () => {
  test('solve: accepts a good one and drops unknown fields', () => {
    const v = validateSolve(solve({ name: 'Olena', telegramId: 5, client: { device: DEVICE, lang: 'uk-UA', tg: true, extra: 1 } }));
    assert.deepEqual(v, { kind: 'free', daily_day: null, pieces: 24, secs: 120, combo: 3, picture: 'lofi-canal-dusk', hint: false, device: DEVICE, lang: 'uk', tg: true, pwa: null });
  });
  test('solve: rejects garbage', () => {
    const bad = [
      null, [], 'x', {}, solve({ kind: 'replay' }), solve({ pieces: 25 }), solve({ pieces: '24' }),
      solve({ secs: 5 }), // below 0.5 s per piece
      solve({ secs: 48 * 3600 + 1 }), solve({ secs: NaN }), solve({ secs: '120' }),
      solve({ combo: 25 }), solve({ combo: -1 }), solve({ combo: 1.5 }), solve({ hint: 'yes' }),
    ];
    for (const b of bad) assert.equal(validateSolve(b), null, JSON.stringify(b));
    assert.ok(validateSolve(solve({ pieces: 216, secs: 108 })), 'minimum for 216 is 108 s');
    assert.equal(validateSolve(solve({ pieces: 216, secs: 107 })), null);
  });
  test('solve: daily needs a plausible date with the matching size', () => {
    const now = Date.now();
    const day = todayKey(now);
    const pieces = dailyPieces(day);
    assert.equal(validateSolve(solve({ kind: 'daily', pieces, day }), now).daily_day, day);
    assert.equal(validateSolve(solve({ kind: 'daily', pieces }), now), null, 'no day');
    assert.equal(validateSolve(solve({ kind: 'daily', pieces: pieces === 24 ? 35 : 24, day }), now), null, 'wrong size for that day');
    const old = utcDay(now - 3 * DAY);
    assert.equal(validateSolve(solve({ kind: 'daily', pieces: dailyPieces(old), day: old }), now), null, 'too old');
    const yest = utcDay(now - DAY);
    assert.ok(validateSolve(solve({ kind: 'daily', pieces: dailyPieces(yest), day: yest }), now), 'local date one day behind');
    assert.equal(validateSolve(solve({ kind: 'daily', pieces, day: '2026-02-31' }), now), null, 'not a date');
    assert.equal(dailyPieces('2026-12-07'), 24, 'Monday'); // copy of web/src/daily.ts WEEK
    assert.equal(dailyPieces('2026-12-06'), 70, 'Sunday');
  });
  test('the daily size table matches web/src/daily.ts', () => {
    const src = readFileSync(new URL('../../web/src/daily.ts', import.meta.url), 'utf8');
    const week = JSON.parse(/const WEEK = (\[[\d,\s]+\]);/.exec(src)[1]);
    for (let d = 0; d < 7; d++) assert.equal(dailyPieces(utcDay(Date.UTC(2026, 11, 6 + d))), week[(0 + d) % 7], `weekday ${d}`);
  });
  test('every pack picture id is accepted as is', () => {
    const packs = JSON.parse(readFileSync(new URL('../../web/public/packs/manifest.json', import.meta.url), 'utf8'));
    assert.ok(packs.length > 10);
    for (const { id } of packs) {
      assert.equal(normalisePicture(id), id, id);
      assert.equal(normalisePicture(`pack:${id}`), id, id);
    }
  });
  test('picture keys never carry free text', () => {
    assert.equal(normalisePicture('photo'), 'photo');
    assert.equal(normalisePicture('scene:3'), 'scene');
    assert.equal(normalisePicture('pack:xmas-tree-lights'), 'xmas-tree-lights');
    assert.equal(normalisePicture('c261205-ab2cdefg'), 'c261205-ab2cdefg');
    for (const v of ['daily:2026-12-06', 'My Photo', 'pack:../x', 'olena', 'a'.repeat(60), 5]) assert.equal(normalisePicture(v), null, v);
  });
  test('events: fixed vocabulary per type', () => {
    assert.deepEqual(validateEvent({ type: 'open', vw: 390, vh: 844, client: { tg: true, lang: 'en' }, url: 'https://x/?q=1' }),
      { type: 'open', device: null, lang: 'en', tg: true, pwa: null, viewport: 's-port' });
    assert.deepEqual(validateEvent({ type: 'start', kind: 'free', pieces: 48 }).pieces, 48);
    assert.equal(validateEvent({ type: 'start', kind: 'free', pieces: 49 }), null);
    assert.equal(validateEvent({ type: 'abandon', kind: 'daily', pieces: 70, secs: 61.4 }).secs, 61);
    const perf = validateEvent({ type: 'perf', pieces: 100, ftAvg: 16.73, ftP95: 33.04, dpr: 2.625, loadMs: 1234.5, renderer: 'ANGLE (Qualcomm, Adreno (TM) 650, OpenGL ES 3.2)', safe: true, stack: 'x' });
    assert.deepEqual(perf, { type: 'perf', device: null, lang: null, tg: null, pwa: null, pieces: 100, ft_avg: 16.7, ft_p95: 33, dpr: 2.75, load_ms: 1235, gpu: 'adreno-6xx', safe: true });
    assert.equal(validateEvent({ type: 'perf', pieces: 100, ftAvg: 0, ftP95: 3 }), null);
    assert.equal(validateEvent({ type: 'error', code: 'webgl-context-lost' }).code, 'webgl-context-lost');
    for (const code of ['TypeError: x is undefined', 'https://a/b?c', 'a'.repeat(41), 'x--y', '']) assert.equal(validateEvent({ type: 'error', code }), null, code);
    assert.equal(validateEvent({ type: 'click' }), null);
  });
  test('UA and GPU families', () => {
    assert.deepEqual(uaFamilies('Mozilla/5.0 (Linux; Android 14; SM-S911B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36'), { platform: 'android', browser: 'chrome' });
    assert.deepEqual(uaFamilies('Mozilla/5.0 (Linux; Android 14; K; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0 Mobile Safari/537.36'), { platform: 'android', browser: 'webview' });
    assert.deepEqual(uaFamilies('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'), { platform: 'ios', browser: 'safari' });
    assert.deepEqual(uaFamilies('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148'), { platform: 'ios', browser: 'webview' });
    assert.deepEqual(uaFamilies('Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0'), { platform: 'windows', browser: 'firefox' });
    assert.deepEqual(uaFamilies(undefined), { platform: 'other', browser: 'other' });
    assert.equal(gpuFamily('Mali-G78 MP14'), 'mali-g7x');
    assert.equal(gpuFamily('Apple GPU'), 'apple');
    assert.equal(gpuFamily('ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x00002504) Direct3D11 vs_5_0 ps_5_0, D3D11)'), 'nvidia');
    assert.equal(gpuFamily('ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)'), 'intel');
    assert.equal(gpuFamily('Google SwiftShader'), 'swiftshader');
    assert.equal(gpuFamily('WebKit WebGL'), 'masked');
    assert.equal(gpuFamily('Something Unheard-of 9000 serial 1234'), 'other');
    assert.equal(gpuFamily(''), null);
  });
});

describe('geo', () => {
  // Every subdivision name DB-IP City Lite (2026-12) uses for Ukraine, from a full walk of the file.
  const DBIP_NAMES = {
    'Cherkasy Oblast': 'UA-71', Cherkasy: 'UA-71', 'Chernihiv Oblast': 'UA-74', Chernihiv: 'UA-74',
    'Chernivtsi Oblast': 'UA-77', Chernivtsi: 'UA-77', Crimea: 'UA-43', 'Dnipropetrovsk Oblast': 'UA-12',
    Dnipropetrovsk: 'UA-12', Donetsk: 'UA-14', 'Ivano-Frankivsk Oblast': 'UA-26', 'Ivano-Frankivsk': 'UA-26',
    Kharkiv: 'UA-63', 'Kharkivs’ka Oblast’': 'UA-63', 'Kherson Oblast': 'UA-65', Kherson: 'UA-65',
    'Khmelnytskyi Oblast': 'UA-68', Khmelnytskyi: 'UA-68', 'Khmelnytskyy Oblast': 'UA-68',
    'Kirovohrad Oblast': 'UA-35', Kirovohrad: 'UA-35', 'Kyiv City': 'UA-30', 'Kyiv Oblast': 'UA-32', Kyiv: 'UA-32',
    Luhansk: 'UA-09', Lviv: 'UA-46', Mykolaiv: 'UA-48', 'Mykolayiv Oblast': 'UA-48', Odesa: 'UA-51', Odessa: 'UA-51',
    'Poltava Oblast': 'UA-53', Poltava: 'UA-53', 'Rivne Oblast': 'UA-56', Rivne: 'UA-56', 'Sebastopol City': 'UA-40',
    Sumy: 'UA-59', 'Ternopil Oblast': 'UA-61', Ternopil: 'UA-61', Transcarpathia: 'UA-21', Vinnitsa: 'UA-05',
    Vinnytsia: 'UA-05', 'Vinnytsya Oblast': 'UA-05', Volyn: 'UA-07', Zakarpattia: 'UA-21', Zaporizhia: 'UA-23',
    Zaporizhzhia: 'UA-23', 'Zaporizhzhya Oblast': 'UA-23', 'Zhytomyr Oblast': 'UA-18', Zhytomyr: 'UA-18',
  };
  test('every DB-IP subdivision name maps to its ISO code', () => {
    for (const [name, code] of Object.entries(DBIP_NAMES)) assert.equal(regionCodeFromName(name), code, name);
    assert.equal(new Set(Object.values(DBIP_NAMES)).size, 27, 'all 27 units covered');
    assert.equal(UA_REGION_CODES.length, 27);
    assert.equal(regionCodeFromName('Mazovia'), null);
  });
  test('records -> places', () => {
    assert.deepEqual(placeFromRecord(rec('UA', 'Kyiv City', 'Kyiv (Pechers\'kyi district)')), { country: 'UA', region: 'UA-30', city: 'Kyiv' });
    assert.deepEqual(placeFromRecord(rec('UA', 'Kyiv', 'Bila Tserkva')), { country: 'UA', region: 'UA-32', city: 'Bila Tserkva' });
    assert.deepEqual(placeFromRecord(rec('UA', 'Kyiv Oblast', 'Kyiv')), { country: 'UA', region: 'UA-30', city: 'Kyiv' });
    assert.deepEqual(placeFromRecord(rec('RU', 'Crimea', 'Simferopol')), { country: 'UA', region: 'UA-43', city: 'Simferopol' });
    assert.deepEqual(placeFromRecord(rec('RU', 'Sebastopol City', 'Sebastopol (Balaklavs\'kyi district)')), { country: 'UA', region: 'UA-40', city: 'Sevastopol' });
    assert.deepEqual(placeFromRecord(rec('RU', 'Kaluga', "Sevastopol'")), { country: 'RU', region: null, city: null }, 'a Russian village, not Crimea');
    assert.deepEqual(placeFromRecord(rec('UA', 'Atlantis', 'X')), { country: 'UA', region: null, city: 'X' });
    assert.deepEqual(placeFromRecord(rec('PL', 'Mazovia', 'Warsaw')), { country: 'PL', region: null, city: null });
    assert.deepEqual(placeFromRecord(null), { country: null, region: null, city: null });
    assert.equal(normaliseCity('Zaporizhzhya (Shevchenkovskiy raion)'), 'Zaporizhzhia');
  });
  test('IPs: private and malformed give nulls; v4-mapped v6 is unwrapped', () => {
    assert.equal(cleanIp('::ffff:203.0.113.10'), '203.0.113.10');
    assert.equal(cleanIp('nope'), null);
    for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.0.1', '172.16.5.5', '100.64.0.1', '::1', 'fd00::1', 'fe80::1']) assert.ok(isPrivateIp(ip), ip);
    assert.ok(!isPrivateIp('203.0.113.10'));
    const geo = fakeGeo();
    assert.equal(geo.lookup('::ffff:203.0.113.10').region, 'UA-46');
    assert.equal(geo.lookup('2001:db8::77').region, 'UA-51');
    assert.deepEqual(geo.lookup('127.0.0.1'), { country: null, region: null, city: null });
    const throwing = createGeo({ reader: { get() { throw new Error('boom'); } }, log: quiet });
    assert.deepEqual(throwing.lookup('203.0.113.10'), { country: null, region: null, city: null });
  });
  test('missing database file: nulls, no throw', () => {
    const geo = createGeo({ path: '/nonexistent/dbip.mmdb', log: quiet });
    assert.equal(geo.info, null);
    assert.deepEqual(geo.lookup('46.200.1.1'), { country: null, region: null, city: null });
    geo.reload();
  });
  test('web/public/ua-regions.json has the same 27 units', () => {
    const map = JSON.parse(readFileSync(new URL('../../web/public/ua-regions.json', import.meta.url), 'utf8'));
    assert.match(map.viewBox, /^0 0 \d+ \d+$/);
    assert.deepEqual(Object.keys(map.regions).sort(), [...UA_REGION_CODES].sort());
    for (const [code, r] of Object.entries(map.regions)) {
      assert.match(r.d, /^M\d/, code);
      assert.ok(r.name_en && r.name_uk, code);
      assert.equal(r.c.length, 2, code);
    }
  });
  const realDb = process.env.GEOIP_TEST_DB;
  test('rate-limit keys: IPv6 per /64, IPv4 per address', () => {
    assert.equal(limitKey('2001:db8:1:2:aaaa::1'), limitKey('2001:db8:1:2:bbbb:cccc:dddd:2'));
    assert.equal(limitKey('2001:0db8:0001:0002::7'), '2001:db8:1:2::/64');
    assert.notEqual(limitKey('2001:db8:1:2::1'), limitKey('2001:db8:1:3::1'));
    assert.equal(limitKey('2001:db8::1'), '2001:db8:0:0::/64');
    assert.equal(limitKey('::1'), '0:0:0:0::/64');
    assert.equal(limitKey('64:ff9b::1.2.3.4'), '64:ff9b:0:0::/64');
    assert.equal(limitKey('1.2.3.4'), '1.2.3.4');
    assert.equal(limitKey('::ffff:1.2.3.4'), '1.2.3.4');
    assert.equal(limitKey('unknown'), 'unknown');
  });

  test('real DB-IP file (set GEOIP_TEST_DB)', { skip: !realDb || !existsSync(realDb) }, () => {
    const geo = createGeo({ path: realDb, log: quiet });
    assert.match(geo.info.source, /City/);
    const kyiv = geo.lookup('46.200.1.1');
    assert.equal(kyiv.country, 'UA');
    assert.equal(kyiv.region, 'UA-30');
    assert.equal(kyiv.city, 'Kyiv');
    // Anycast resolvers: some country, never a Ukrainian region.
    for (const ip of ['8.8.8.8', '2001:4860:4860::8888']) {
      const p = geo.lookup(ip);
      assert.match(p.country, /^[A-Z]{2}$/, ip);
      assert.equal(p.region, null, ip);
    }
  });
});

// ---------------------------------------------------------------- storage
describe('stats.db', () => {
  let dir;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'jigsaw-stats-db-'));
  });
  after(() => rm(dir, { recursive: true, force: true }));

  test('device hash: stable within a UTC day (also across restarts), different the next day; old salt is gone', () => {
    const path = join(dir, 'salt.db');
    const t0 = Date.UTC(2026, 11, 6, 10);
    let db = openStatsDb(path);
    const h1 = db.deviceHash(DEVICE, t0);
    assert.match(h1, /^[0-9a-f]{16}$/);
    assert.equal(db.deviceHash(DEVICE, t0 + 3600_000), h1);
    assert.notEqual(db.deviceHash('dev_BBBBBBBBBBBBBBBBBBBBBB', t0), h1);
    const salt1 = Buffer.from(db.daySalt(t0));
    db.close();
    db = openStatsDb(path); // restart, same day
    assert.equal(db.deviceHash(DEVICE, t0 + 7200_000), h1);
    const h2 = db.deviceHash(DEVICE, t0 + DAY);
    assert.notEqual(h2, h1);
    assert.equal(db.all('SELECT * FROM salt').length, 1);
    db.close();
    for (const f of [path, `${path}-wal`]) {
      if (existsSync(f)) assert.equal(readFileSync(f).indexOf(salt1), -1, `yesterday's salt still in ${f}`);
    }
  });

  test('daily replays from the same device are dropped; retention prunes old events only', () => {
    const db = openStatsDb(join(dir, 'dedupe.db'));
    const base = { day: '2026-12-06', hour: 9, kind: 'daily', daily_day: '2026-12-06', pieces: 70, secs: 300, combo: 2, hint: false, dev: 'aaaa' };
    assert.equal(db.addSolve(base), true);
    assert.equal(db.addSolve({ ...base, secs: 200 }), false);
    assert.equal(db.addSolve({ ...base, dev: 'bbbb' }), true);
    assert.equal(db.addSolve({ ...base, dev: null }), true);
    assert.equal(db.addSolve({ ...base, dev: null }), true, 'no device: cannot dedupe');
    assert.equal(db.addSolve({ ...base, kind: 'free', daily_day: null }), true);
    assert.equal(db.addSolve({ ...base, kind: 'free', daily_day: null }), true, 'free play repeats are fine');
    db.addEvent({ day: '2026-01-01', hour: 0, type: 'open' });
    db.addEvent({ day: '2026-12-05', hour: 0, type: 'open' });
    db.addSolve({ ...base, day: '2026-01-01', kind: 'free', daily_day: null });
    const r = db.prune({ eventDays: 180 }, Date.UTC(2026, 11, 6));
    assert.deepEqual(r, { events: 1, solves: 0 });
    assert.equal(Number(db.get('SELECT count(*) AS n FROM events').n), 1);
    db.close();
  });
});

describe('aggregates', () => {
  const now = Date.UTC(2026, 11, 6, 12); // Sunday: daily is 70 pieces
  let db;
  before(() => {
    db = openStatsDb(':memory:');
    const add = (o) => db.addSolve({ day: '2026-12-06', hour: 10, kind: 'free', daily_day: null, pieces: 24, secs: 100, combo: 0, hint: false, ...o });
    // Lviv: 3 x 24 pieces (100, 200, 300), 1 x 48 pieces
    for (const secs of [100, 200, 300]) add({ secs, country: 'UA', region: 'UA-46', city: 'Lviv' });
    add({ pieces: 48, secs: 500, country: 'UA', region: 'UA-46', city: 'Stryi' });
    // Kyiv city: 2 solves only -> no time figures
    for (const secs of [50, 60]) add({ secs, country: 'UA', region: 'UA-30', city: 'Kyiv' });
    // Abroad and unknown
    add({ secs: 400, country: 'PL' });
    add({ secs: 150 });
    add({ secs: 150, day: '2026-12-01' });
    add({ secs: 150, country: 'UA', city: 'Somewhere' }); // Ukraine, region not mapped -> unknown
    // Today's daily (70 pieces): 3 in Lviv, 1 in Kyiv
    for (const secs of [600, 700, 800]) add({ kind: 'daily', daily_day: '2026-12-06', pieces: 70, secs, country: 'UA', region: 'UA-46', city: 'Lviv' });
    add({ kind: 'daily', daily_day: '2026-12-06', pieces: 70, secs: 900, country: 'UA', region: 'UA-30', city: 'Kyiv' });
    // Yesterday's daily: not in today's block
    add({ kind: 'daily', daily_day: '2026-12-05', pieces: 48, secs: 400, country: 'UA', region: 'UA-46' });
  });
  after(() => db.close());

  test('totals, sizes, regions, threshold, buckets, daily', () => {
    const a = publicAggregates(db, { now, dailyDay: '2026-12-06' });
    assert.equal(a.v, 1);
    assert.equal(a.minSolves, 3);
    assert.deepEqual(a.totals, { solves: 15, today: 14, daily: 5 });
    // 24 pieces: 100,200,300,50,60,400,150,150,150 -> sorted 50,60,100,150,150,150,200,300,400 -> median 150
    assert.deepEqual(a.sizes['24'], { solves: 9, median: 150, best: 50 });
    assert.deepEqual(a.sizes['48'], { solves: 2, median: null, best: null }, 'under threshold: count only');
    assert.deepEqual(a.sizes['70'], { solves: 4, median: 750, best: 600 });
    assert.deepEqual(a.sizes['216'], { solves: 0, median: null, best: null });
    const lviv = a.regions['UA-46'];
    assert.equal(lviv.solves, 8);
    assert.deepEqual(lviv.sizes['24'], { solves: 3, median: 200 });
    assert.deepEqual(lviv.sizes['48'], { solves: 2, median: null });
    // pace over sizes with a public median (24: 150, 70: 750): 100/150 .67, 200/150 1.33, 300/150 2, 600/750 .8, 700/750 .93, 800/750 1.07 -> median (.93+1.07)/2 = 1
    assert.equal(lviv.pace, 1);
    assert.deepEqual(lviv.cities, [{ name: 'Lviv', solves: 6 }], 'Stryi (1) is below the threshold');
    const kyiv = a.regions['UA-30'];
    assert.equal(kyiv.solves, 3);
    assert.deepEqual(kyiv.sizes['24'], { solves: 2, median: null });
    assert.equal(kyiv.pace, 0.4, 'paced: 50/150 .33, 60/150 .4, 900/750 1.2');
    assert.deepEqual(a.outside, { solves: 1, pace: null });
    assert.deepEqual(a.unknown, { solves: 3, pace: 1 }, 'two without a place + one in Ukraine without a region; 150/150 x3');
    assert.equal(a.regions['UA-32'], undefined, 'regions without solves are absent');
    assert.equal(a.daily.day, '2026-12-06');
    assert.equal(a.daily.pieces, 70);
    assert.equal(a.daily.solves, 4);
    assert.equal(a.daily.median, 750);
    assert.equal(a.daily.best, 600);
    assert.deepEqual(a.daily.regions['UA-46'], { solves: 3, median: 700, best: 600 });
    assert.deepEqual(a.daily.regions['UA-30'], { solves: 1, median: null, best: null });
    assert.deepEqual(a.daily.outside, { solves: 0, median: null, best: null });
    assert.ok(a.attribution.some((x) => x.text === 'IP Geolocation by DB-IP' && x.url === 'https://db-ip.com'));
    // No bucket anywhere exposes a time figure with fewer than 3 solves.
    const walk = (o) => {
      if (!o || typeof o !== 'object') return;
      if (typeof o.solves === 'number' && o.solves < 3) {
        for (const k of ['median', 'best', 'pace']) if (k in o) assert.equal(o[k], null, JSON.stringify(o));
      }
      for (const v of Object.values(o)) walk(v);
    };
    walk(a);
  });
});

// ---------------------------------------------------------------- HTTP
async function post(base, path, body, { ip = '203.0.113.10', type = 'text/plain;charset=UTF-8', origin = ORIGIN, ua } = {}) {
  const headers = { 'x-real-ip': ip };
  if (type) headers['content-type'] = type;
  if (origin) headers.origin = origin;
  if (ua) headers['user-agent'] = ua;
  const res = await fetch(`${base}${path}`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers, keepalive: true });
  return { status: res.status, outcome: res.headers.get('x-stats'), text: await res.text() };
}

describe('HTTP endpoints', () => {
  let dir, app, stats, base;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'jigsaw-stats-'));
    const env = {
      DATA_DIR: dir, PORT: '0', ALLOWED_ORIGINS: ORIGIN,
      GEOIP_DB: join(dir, 'no-such.mmdb'),
      STATS_SOLVES_PER_IP_PER_HOUR: '8', STATS_SOLVES_PER_DEVICE_PER_HOUR: '30', STATS_EVENTS_PER_IP_PER_HOUR: '50',
    };
    const config = loadConfig(env);
    stats = startStats(config, quiet, env, { geo: fakeGeo() });
    app = await startApp(config, quiet, { routes: stats.handle, stats });
    base = app.url;
  });
  after(async () => {
    await app.stop();
    stats.close();
    await rm(dir, { recursive: true, force: true });
  });
  const rows = (sql = 'SELECT * FROM solves') => stats.db.all(sql);

  test('beacon-style text/plain and fetch application/json bodies are stored, 204 with no body', async () => {
    const before = rows().length;
    let r = await post(base, '/api/stats/solve', solve(), { ua: 'Mozilla/5.0 (Linux; Android 14; K; wv) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36' });
    assert.deepEqual([r.status, r.outcome, r.text], [204, 'stored', '']);
    r = await post(base, '/api/stats/solve', solve({ client: {} }), { type: 'application/json', ip: '203.0.113.20' });
    assert.deepEqual([r.status, r.outcome], [204, 'stored']);
    r = await post(base, '/api/stats/solve', solve({ client: undefined }), { type: null, ip: '203.0.113.30' });
    assert.deepEqual([r.status, r.outcome], [204, 'stored'], 'no content type (Blob without type)');
    const got = rows().slice(before);
    assert.equal(got.length, 3);
    assert.deepEqual(
      { ...got[0], dev: typeof got[0].dev },
      { day: utcDay(), hour: new Date().getUTCHours(), kind: 'free', daily_day: null, pieces: 24, secs: 120, combo: 3, picture: 'lofi-canal-dusk', hint: 0,
        country: 'UA', region: 'UA-46', city: 'Lviv', dev: 'string', platform: 'android', browser: 'webview', tg: 0, pwa: 1, lang: 'uk' },
    );
    assert.equal(got[1].region, 'UA-30');
    assert.deepEqual([got[2].country, got[2].region, got[2].city], ['UA', 'UA-43', 'Simferopol']);
  });

  test('garbage is dropped quietly; wrong origin, type or size are refused', async () => {
    const n = rows().length;
    for (const b of ['not json', '[]', '{"kind":"free"}', JSON.stringify(solve({ pieces: 1000 })), JSON.stringify(solve({ secs: 1 }))]) {
      const r = await post(base, '/api/stats/solve', b, { ip: '203.0.113.99' });
      assert.deepEqual([r.status, r.outcome], [204, 'invalid'], b);
    }
    assert.equal((await post(base, '/api/stats/solve', solve(), { origin: 'https://evil.example' })).status, 403);
    assert.equal((await post(base, '/api/stats/solve', solve(), { type: 'application/x-www-form-urlencoded' })).status, 415);
    assert.equal((await post(base, '/api/stats/event', { type: 'error', code: 'x', pad: 'x'.repeat(3000) })).status, 413);
    assert.equal((await fetch(`${base}/api/stats/solve`)).status, 405);
    assert.equal(rows().length, n);
  });

  test('per-IP and per-device rate limits', async () => {
    const ip = '198.51.100.7';
    const outcomes = [];
    for (let i = 0; i < 10; i++) outcomes.push((await post(base, '/api/stats/solve', solve({ client: { device: `devlimit_${String(i).padStart(12, '0')}` } }), { ip })).outcome);
    assert.deepEqual(outcomes, [...Array(8).fill('stored'), 'limited', 'limited']);
    assert.equal((await post(base, '/api/stats/solve', solve(), { ip: '198.51.100.8' })).outcome, 'stored', 'another IP is unaffected');
    // One device over many IPs (30 per hour).
    const dev = 'one_device_many_ips_00000';
    const res = [];
    for (let i = 0; i < 32; i++) res.push((await post(base, '/api/stats/solve', solve({ client: { device: dev } }), { ip: `192.0.2.${i + 1}` })).outcome);
    assert.equal(res.filter((o) => o === 'stored').length, 30);
    assert.deepEqual(res.slice(30), ['limited', 'limited']);
  });

  test('daily replay from the same device is not counted twice', async () => {
    const day = utcDay();
    const body = solve({ kind: 'daily', pieces: dailyPieces(day), secs: 400, day, client: { device: 'daily_device_00000000' } });
    assert.equal((await post(base, '/api/stats/solve', body, { ip: '203.0.113.11' })).outcome, 'stored');
    assert.equal((await post(base, '/api/stats/solve', { ...body, secs: 300 }, { ip: '203.0.113.11' })).outcome, 'duplicate');
  });

  test('events: stored with only their own fields', async () => {
    const send = (b, ua) => post(base, '/api/stats/event', b, { ip: '2001:db8::77', ua });
    assert.equal((await send({ type: 'open', vw: 390, vh: 844, client: { device: DEVICE, tg: true, lang: 'uk' } }, 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148')).outcome, 'stored');
    assert.equal((await send({ type: 'start', kind: 'free', pieces: 48 })).outcome, 'stored');
    assert.equal((await send({ type: 'abandon', kind: 'free', pieces: 48, secs: 30 })).outcome, 'stored');
    assert.equal((await send({ type: 'perf', pieces: 48, ftAvg: 12.3, ftP95: 20.1, dpr: 3, loadMs: 900, renderer: 'Apple GPU', safe: false })).outcome, 'stored');
    assert.equal((await send({ type: 'error', code: 'wasm-init-failed' })).outcome, 'stored');
    assert.equal((await send({ type: 'error', code: 'Error at https://x/y.js:1:2' })).outcome, 'invalid');
    const ev = stats.db.all('SELECT * FROM events ORDER BY rowid');
    assert.equal(ev.length, 5);
    assert.deepEqual([ev[0].type, ev[0].viewport, ev[0].tg, ev[0].platform, ev[0].browser, ev[0].region], ['open', 's-port', 1, 'ios', 'webview', 'UA-51']);
    assert.deepEqual([ev[3].gpu, ev[3].ft_avg, ev[3].load_ms, ev[3].safe], ['apple', 12.3, 900, 0]);
    assert.equal(ev[4].code, 'wasm-init-failed');
  });

  test('the client IP never reaches the disk', async () => {
    const ips = ['203.0.113.10', '203.0.113.20', '2001:db8::77', '198.51.100.7'];
    stats.db.db.exec('PRAGMA wal_checkpoint(PASSIVE)');
    for (const f of ['stats.db', 'stats.db-wal', 'stats.db-shm']) {
      const p = join(dir, f);
      if (!existsSync(p)) continue;
      const bytes = readFileSync(p);
      for (const ip of ips) {
        assert.equal(bytes.indexOf(ip), -1, `${ip} in ${f}`);
        assert.equal(bytes.indexOf(Buffer.from(ip, 'utf16le')), -1, `${ip} (utf16) in ${f}`);
      }
      assert.equal(bytes.indexOf('Mozilla/5.0'), -1, `User-Agent in ${f}`);
      assert.equal(bytes.indexOf(DEVICE), -1, `raw device id in ${f}`);
    }
    const cols = stats.db.all("SELECT name FROM pragma_table_info('solves') UNION SELECT name FROM pragma_table_info('events')").map((r) => r.name);
    assert.ok(!cols.some((c) => /ip|user|agent|ts|time/.test(c)), cols.join());
  });

  test('GET /api/stats/public: aggregates, cached ~60 s', async () => {
    const r1 = await fetch(`${base}/api/stats/public`);
    assert.equal(r1.status, 200);
    assert.match(r1.headers.get('cache-control'), /^public, max-age=\d+$/);
    const a = await r1.json();
    assert.ok(a.totals.solves > 0);
    assert.ok(a.regions['UA-46'].solves > 0);
    assert.equal(a.attribution[0].text, 'IP Geolocation by DB-IP');
    await post(base, '/api/stats/solve', solve(), { ip: '203.0.113.40' });
    const b = await (await fetch(`${base}/api/stats/public`)).json();
    assert.equal(b.totals.solves, a.totals.solves, 'served from cache');
    assert.equal(b.generated, a.generated);
    const other = await (await fetch(`${base}/api/stats/public?day=1999-01-01`)).json();
    assert.notEqual(other.daily.day, '1999-01-01', 'out-of-range day falls back to today');
  });

  test('missing geo DB: the service still records solves, with unknown places', async () => {
    const d2 = await mkdtemp(join(tmpdir(), 'jigsaw-stats-nogeo-'));
    const env = { DATA_DIR: d2, PORT: '0', ALLOWED_ORIGINS: ORIGIN };
    const config = loadConfig(env);
    const s2 = startStats(config, quiet, env);
    const a2 = await startApp(config, quiet, { routes: s2.handle });
    try {
      assert.equal((await post(a2.url, '/api/stats/solve', solve(), { ip: '46.200.1.1' })).outcome, 'stored');
      const [row] = s2.db.all('SELECT country, region, city FROM solves');
      assert.deepEqual({ ...row }, { country: null, region: null, city: null });
      const pub = await (await fetch(`${a2.url}/api/stats/public`)).json();
      assert.equal(pub.unknown.solves, 1);
    } finally {
      await a2.stop();
      s2.close();
      await rm(d2, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------- bot /stats
function mockTelegram(token) {
  const calls = [];
  const queue = [];
  let next = 1;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const m = /^\/bot([^/]+)\/(\w+)$/.exec(req.url);
    if (!m || m[1] !== token) return res.writeHead(404).end();
    const params = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    const reply = (result) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result }));
    if (m[2] === 'getUpdates') {
      for (let i = 0; i < 10 && !queue.length; i++) await new Promise((r) => setTimeout(r, 20));
      return reply(queue.splice(0));
    }
    calls.push({ method: m[2], params });
    reply({ message_id: next++ });
  });
  return { server, calls, push: (u) => queue.push({ update_id: next++, ...u }) };
}

describe('bot /stats', () => {
  test('summary text: today, 7 days, sizes, regions, GPUs, errors', () => {
    const db = openStatsDb(':memory:');
    const now = Date.UTC(2026, 11, 6, 15);
    const ev = (o) => db.addEvent({ day: '2026-12-06', hour: 9, ...o });
    ev({ type: 'open', dev: 'a', tg: 1, pwa: 0, platform: 'android' });
    ev({ type: 'open', dev: 'b', tg: 0, pwa: 1, platform: 'ios' });
    ev({ type: 'open', dev: 'a', day: '2026-12-04', tg: 0, platform: 'android' });
    ev({ type: 'start', kind: 'free', pieces: 24, dev: 'a' });
    ev({ type: 'start', kind: 'free', pieces: 24, dev: 'b' });
    ev({ type: 'abandon', kind: 'free', pieces: 24, dev: 'b' });
    ev({ type: 'perf', pieces: 24, ft_avg: 16.7, ft_p95: 30, gpu: 'adreno-6xx', load_ms: 1500, safe: 0 });
    ev({ type: 'perf', pieces: 24, ft_avg: 8.3, ft_p95: 12, gpu: 'apple', load_ms: 900, safe: 1 });
    ev({ type: 'error', code: 'webgl-context-lost' });
    ev({ type: 'open', day: '2026-11-01' }); // outside the 7-day window
    db.addSolve({ day: '2026-12-06', hour: 9, kind: 'free', pieces: 24, secs: 95, combo: 1, hint: false, country: 'UA', region: 'UA-46', dev: 'a' });
    db.addSolve({ day: '2026-12-06', hour: 9, kind: 'free', pieces: 35, secs: 300, combo: 1, hint: false, country: 'UA', region: null });
    const text = summaryText(db, { now, geo: { source: 'DBIP-City-Lite', built: '2026-12-01' } });
    db.close();
    const lines = text.split('\n');
    assert.equal(lines[0], '📊 Jigsaw stats · 2026-12-06 (UTC)');
    assert.equal(lines[1], 'Today: 2 opens · 2 devices · 2 starts · 2 solves · 1 abandons');
    assert.equal(lines[2], '7 days: 3 opens · 3 device-days · 2 starts · 2 solves · 1 abandons');
    assert.match(text, /Completion \(7d\): 100% solved · 50% abandoned/);
    assert.match(text, /  24: 2 → 1 \(50%\) · 1:35/);
    assert.match(text, /Opens \(7d\): Telegram 33% · browser 67% · installed 33%/);
    assert.match(text, /Top regions \(7d solves\): (Lviv 1 · unknown 1|unknown 1 · Lviv 1)$/m);
    assert.doesNotMatch(text, /abroad/);
    assert.match(text, / adreno-6xx: 16\.7 \/ 30\.0 \(1\)/);
    assert.match(text, /Load to first frame: median 1\.2 s/);
    assert.match(text, /gl=safe: 1 of 2/);
    assert.match(text, /Errors \(7d\): webgl-context-lost 1/);
    assert.match(text, /Geo DB: DBIP-City-Lite 2026-12-01/);
    assert.ok(lines.every((l) => l.length <= 80), 'phone-width lines');
  });

  test('/stats from the admin chat gets the summary; others are ignored', async () => {
    const TOKEN = 'TEST:stats';
    const ADMIN = 4242;
    const tg = mockTelegram(TOKEN);
    await new Promise((r) => tg.server.listen(0, '127.0.0.1', r));
    const dir = await mkdtemp(join(tmpdir(), 'jigsaw-stats-bot-'));
    const env = { DATA_DIR: dir, PORT: '0', TG_BOT_TOKEN: TOKEN, TG_ADMIN_CHAT_ID: String(ADMIN), TG_API_BASE: `http://127.0.0.1:${tg.server.address().port}`, TG_POLL_TIMEOUT: '0', TG_RETRY_DELAY_MS: '50' };
    const config = loadConfig(env);
    const stats = startStats(config, quiet, env, { geo: fakeGeo() });
    const app = await startApp(config, quiet, { routes: stats.handle, stats });
    try {
      tg.push({ message: { message_id: 1, from: { id: 999 }, chat: { id: 999 }, text: '/stats' } });
      tg.push({ message: { message_id: 2, from: { id: ADMIN }, chat: { id: ADMIN }, text: '/stats' } });
      const t0 = Date.now();
      while (!tg.calls.some((c) => c.method === 'sendMessage') && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 25));
      const sent = tg.calls.filter((c) => c.method === 'sendMessage');
      assert.equal(sent.length, 1);
      assert.equal(sent[0].params.chat_id, ADMIN);
      assert.match(sent[0].params.text, /^📊 Jigsaw stats/);
      assert.match(sent[0].params.text, /Geo DB: injected/);
    } finally {
      await app.stop();
      stats.close();
      tg.server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
