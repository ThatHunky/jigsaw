// Two simulated devices running the real web/src/sync.ts (Node 24 strips its types)
// against the real server: first sync of a fresh device, stale re-stamped copies, photo puzzles.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
const ROOT = resolve(import.meta.dirname, '../..');
const { loadConfig } = await import(`${ROOT}/server/src/config.mjs`);
const { startApp } = await import(`${ROOT}/server/src/main.mjs`);
const { startSync } = await import(`${ROOT}/server/src/sync.mjs`);
const { signInitData } = await import(`${ROOT}/server/test/tg-fixtures.mjs`);
const TOKEN = '123456789:AAH-test-token-not-real';
const quiet = { info() {}, warn() {}, error: console.error };
const dir = await mkdtemp(join(tmpdir(), 'jigsaw-client-'));
const env = { DATA_DIR: dir, PORT: '0', ALLOWED_ORIGINS: 'https://j.example', TG_LOGIN_BOT_TOKEN: TOKEN };
const config = loadConfig(env);
const sync = startSync(config, quiet, env);
const app = await startApp(config, quiet, { routes: sync.handle });

let dev; // current device
const realFetch = globalThis.fetch;
function device(name, hash = '') {
  const store = new Map();
  return {
    name, jar: '',
    localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    location: { pathname: '/', search: '', hash, assign() {} },
  };
}
Object.defineProperty(globalThis, 'localStorage', { get: () => dev.localStorage });
Object.defineProperty(globalThis, 'location', { get: () => dev.location });
globalThis.history = { state: null, replaceState: (_s, _t, url) => { dev.location.hash = url.includes('#') ? url.slice(url.indexOf('#')) : ''; } };
globalThis.fetch = async (path, init = {}) => {
  const d = dev;
  const res = await realFetch(app.url + path, { ...init, headers: { ...init.headers, origin: 'https://j.example', ...(d.jar ? { cookie: d.jar } : {}) } });
  const sc = res.headers.getSetCookie().find((c) => c.startsWith('__Host-jg_sid='));
  if (sc) d.jar = sc.split(';')[0];
  return res;
};

test('two devices sync through web/src/sync.ts', async () => {
  const initData = (id) => signInitData({ user: JSON.stringify({ id, first_name: 'P' }), auth_date: String(Math.floor(Date.now() / 1000)) }, TOKEN);
  const A = device('A', `#tgWebAppData=${encodeURIComponent(initData(42))}&tgWebAppVersion=8.0`);
  const B = device('B', `#tgWebAppData=${encodeURIComponent(initData(42))}`);
  const mA = await import(`${ROOT}/web/src/sync.ts?A`);
  const mB = await import(`${ROOT}/web/src/sync.ts?B`);
  const on = (d) => { dev = d; };
  const prog = (o) => ({ v: 1, updatedAt: Date.now(), unlocked: 0, size: 0, solved: 0, bests: {}, settings: { sound: true, haptics: true }, tutorial: 0, current: null, daily: {}, dailyRun: null, ...o });
  const cur = (image, state = 'AAAA') => ({ pieces: 35, seed: 1, image, state, elapsed: 5 });
  const tick = () => new Promise((r) => setTimeout(r, 5));

  // A has played for a while, logs in (Mini App path), first push to an empty account.
  on(A);
  let a = prog({ daily: { '2026-12-03': 90, '2026-12-04': 80 }, dailyRun: cur('daily:2026-12-05'), unlocked: 3, size: 2, solved: 7, bests: { 24: 80 }, settings: { sound: false, haptics: true, lang: 'uk' }, tutorial: 3, current: cur('scene:7') });
  assert.equal((await mA.initSync()).user.id, 42);
  assert.match(A.location.hash, /tgWebAppData=/); // Telegram's own keys are left alone
  a = await mA.push(a);
  assert.equal(a.current.image, 'scene:7');
  a = { ...a, updatedAt: Date.now() }; // main session re-saves the merged doc (re-stamp)
  await tick();

  // B: brand-new browser, fresh() defaults stamped *now* (newer than A), logs in, first push.
  on(B);
  let b = prog({ bests: { 24: 70 }, solved: 1, daily: { '2026-12-04': 75, '2026-12-01': 60 } });
  assert.equal((await mB.initSync()).user.id, 42);
  b = await mB.push(b);
  assert.equal(b.current?.image, 'scene:7', 'fresh device must not wipe the account puzzle');
  assert.deepEqual(b.settings, { sound: false, haptics: true, lang: 'uk' }, 'fresh device must not reset settings');
  assert.deepEqual([b.unlocked, b.size, b.solved, b.bests[24]], [3, 2, 7, 70]);
  assert.deepEqual(b.daily, { '2026-12-01': 60, '2026-12-03': 90, '2026-12-04': 75 }, 'daily history is a union');
  assert.equal(b.dailyRun?.image, 'daily:2026-12-05', 'fresh device must not wipe the daily run');
  b = { ...b, updatedAt: Date.now() };
  await tick();

  // B re-pushes unchanged (just re-stamped): A then changes settings and must win.
  b = await mB.push(b);
  on(A);
  await tick();
  a = await mA.push({ ...a, settings: { ...a.settings, lang: 'en' }, updatedAt: Date.now() });
  assert.equal(a.settings.lang, 'en');
  on(B);
  b = await mB.push({ ...b, updatedAt: Date.now() + 1 }); // stale, re-stamped copy
  assert.equal(b.settings.lang, 'en', 'stale re-stamped device must not roll back A');

  // B starts a photo puzzle: it stays on B, A's scene puzzle stays on the server.
  await tick();
  b = await mB.push({ ...b, current: cur('photo', 'PHOTOSTATE'), updatedAt: Date.now() });
  assert.equal(b.current.image, 'photo');
  assert.equal(b.current.state, 'PHOTOSTATE');
  on(A);
  const remote = await mA.pull();
  assert.equal(remote.current.image, 'scene:7');
  assert.equal(JSON.stringify(remote).includes('PHOTOSTATE'), false);

  // A moves on in its scene puzzle. B still has its photo puzzle: B keeps it (it exists
  // nowhere else), and the server keeps A's newer puzzle.
  await tick();
  a = await mA.push({ ...a, current: cur('scene:7', 'BBBB'), updatedAt: Date.now() });
  on(B);
  const b2 = await mB.push({ ...b, updatedAt: Date.now() + 1 });
  assert.equal(b2.current.image, 'photo', 'local photo puzzle is never replaced');
  assert.equal(b2.current.state, 'PHOTOSTATE');
  assert.equal((await mB.pull()).current.state, 'BBBB', 'server keeps A puzzle');

  // Logout clears the session and the mark; logged-out calls fail soft.
  await mB.logout();
  assert.equal(mB.currentUser(), null);
  assert.equal(await mB.pull(), null);
  const same = prog({});
  assert.equal(await mB.push(same), same);
});

test('first login uploads a local copy with broken values instead of failing', async () => {
  const initData = signInitData({ user: JSON.stringify({ id: 77, first_name: 'Q' }), auth_date: String(Math.floor(Date.now() / 1000)) }, TOKEN);
  const C = device('C', `#tgWebAppData=${encodeURIComponent(initData)}`);
  dev = C;
  const mC = await import(`${ROOT}/web/src/sync.ts?C`);
  assert.equal((await mC.initSync()).user.id, 77);
  // Months of local play from an older build: a 0 time, a NaN (saved as null), a fractional
  // counter, a junk key and a bad puzzle snapshot. Each one alone used to get the PUT refused.
  const local = {
    v: 1, updatedAt: Date.now(), unlocked: 4, size: 3, solved: 12.5, tutorial: 4,
    bests: { 24: 61.2, 35: 0, 48: null, junk: 5 },
    settings: { sound: true, haptics: false, lang: 'uk' },
    daily: { '2026-12-03': 0, '2026-12-04': null, '2026-12-05': 88.4 },
    current: { pieces: 35, seed: 1.5, image: 'scene:3', state: 'AAAA', elapsed: 9 },
    dailyRun: null,
  };
  const merged = await mC.push(local);
  assert.notEqual(merged, local, 'the push must reach the server');
  const remote = await mC.pull();
  assert.ok(remote, 'the account now has the local progress');
  assert.deepEqual([remote.unlocked, remote.size, remote.solved, remote.tutorial], [4, 3, 12, 4]);
  assert.deepEqual(remote.bests, { 24: 61.2, 35: 0.1 });
  assert.deepEqual(Object.keys(remote.daily), ['2026-12-03', '2026-12-04', '2026-12-05'], 'every solved day survives (streak)');
  assert.equal(remote.daily['2026-12-05'], 88.4);
  assert.equal(remote.settings.lang, 'uk');
  assert.equal(remote.current, null, 'an unreadable puzzle snapshot is dropped, not the whole upload');

  // Later pushes keep a local snapshot the server refuses, instead of erasing it.
  await new Promise((r) => setTimeout(r, 5));
  const again = await mC.push({ ...merged, current: local.current, updatedAt: Date.now() });
  assert.deepEqual(again.current, local.current, 'the local puzzle stays on the device');
});

test('picture hint, background and stats settings round-trip through sendable() and push', async () => {
  const initData = signInitData({ user: JSON.stringify({ id: 91, first_name: 'S' }), auth_date: String(Math.floor(Date.now() / 1000)) }, TOKEN);
  const D = device('D', `#tgWebAppData=${encodeURIComponent(initData)}`);
  const E = device('E', `#tgWebAppData=${encodeURIComponent(initData)}`);
  dev = D;
  const mD = await import(`${ROOT}/web/src/sync.ts?D`);
  const mE = await import(`${ROOT}/web/src/sync.ts?E`);
  assert.equal((await mD.initSync()).user.id, 91);
  const settings = { sound: true, haptics: false, lang: 'en', ghost: true, ghostDaily: false, bg: false, hintTip: true, stats: false };
  const local = { v: 1, updatedAt: Date.now(), unlocked: 0, size: 6, solved: 0, bests: {}, settings, tutorial: 4, current: null, daily: {}, dailyRun: null };
  assert.deepEqual(mD.sendable(local).settings, settings, 'sendable keeps every boolean setting');
  const merged = await mD.push(local);
  assert.deepEqual(merged.settings, settings);
  // Another device logs in to the same account and picks them up.
  dev = E;
  assert.equal((await mE.initSync()).user.id, 91);
  assert.deepEqual((await mE.pull()).settings, settings);
  const fresh = { ...local, updatedAt: Date.now() + 1, settings: { sound: true, haptics: true } };
  const onE = await mE.push(fresh);
  assert.deepEqual(onE.settings, settings, 'a fresh device does not reset them');
  // Turning the daily hint on later on E reaches D.
  await new Promise((r) => setTimeout(r, 5));
  await mE.push({ ...onE, settings: { ...onE.settings, ghostDaily: true }, updatedAt: Date.now() });
  dev = D;
  assert.equal((await mD.pull()).settings.ghostDaily, true);
});

test('a push overtaken by a local save is dropped and leaves the first-sync state alone', async () => {
  const initData = signInitData({ user: JSON.stringify({ id: 93, first_name: 'T' }), auth_date: String(Math.floor(Date.now() / 1000)) }, TOKEN);
  const F = device('F', `#tgWebAppData=${encodeURIComponent(initData)}`);
  const G = device('G', `#tgWebAppData=${encodeURIComponent(initData)}`);
  const base = { v: 1, unlocked: 0, solved: 0, bests: {}, tutorial: 0, current: null, daily: {}, dailyRun: null };
  // The account already has a copy (from F), with its own size.
  dev = F;
  const mF = await import(`${ROOT}/web/src/sync.ts?F`);
  assert.equal((await mF.initSync()).user.id, 93);
  await mF.push({ ...base, updatedAt: Date.now(), size: 4, settings: { sound: true, haptics: true } });
  // G logs in; its first push is overtaken by a local save, so the caller drops it.
  dev = G;
  const mG = await import(`${ROOT}/web/src/sync.ts?G`);
  assert.equal((await mG.initSync()).user.id, 93);
  const local = { ...base, updatedAt: Date.now() + 5, size: 1, settings: { sound: true, haptics: true }, daily: { '2026-12-08': 60 } };
  const dropped = await mG.push(local, () => false);
  assert.equal(dropped, local, 'the stale result is not handed back');
  // The retry is still a first sync: the account copy decides size, and the new solve merges in.
  const merged = await mG.push(local);
  assert.equal(merged.size, 4);
  assert.equal(merged.daily['2026-12-08'], 60);
});

test.after(async () => {
  await app.stop();
  sync.close();
  await rm(dir, { recursive: true, force: true });
});
