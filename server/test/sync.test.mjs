// End-to-end: login (OIDC code + PKCE against a mock oauth.telegram.org, and Mini App initData),
// sessions, and progress GET/PUT through the real HTTP server from main.mjs.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { loadConfig } from '../src/config.mjs';
import { startApp } from '../src/main.mjs';
import { startSync } from '../src/sync.mjs';
import { claims, makeKey, signInitData, signJwt } from './tg-fixtures.mjs';

const BOT_TOKEN = '123456789:AAH-test-token-not-real';
const CLIENT_ID = '123456789';
const SECRET = 'client-secret-xyz';
const ORIGIN = 'https://jigsaw.example';
const quiet = { info() {}, warn() {}, error: (...a) => console.error(...a) };

function mockOauth(key) {
  const codes = new Map(); // code -> { challenge, redirect_uri, claims }
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const url = new URL(req.url, 'http://x');
    const send = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (url.pathname === '/.well-known/jwks.json') return send(200, { keys: [key.jwk] });
    if (url.pathname === '/token' && req.method === 'POST') {
      const p = new URLSearchParams(Buffer.concat(chunks).toString());
      const auth = Buffer.from((req.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString();
      if (auth !== `${CLIENT_ID}:${SECRET}`) return send(401, { error: 'invalid_client' });
      const c = codes.get(p.get('code'));
      codes.delete(p.get('code'));
      if (!c || p.get('grant_type') !== 'authorization_code' || p.get('redirect_uri') !== c.redirect_uri) return send(400, { error: 'invalid_grant' });
      if (createHash('sha256').update(p.get('code_verifier') ?? '').digest('base64url') !== c.challenge) return send(400, { error: 'invalid_grant' });
      return send(200, { access_token: 'x', token_type: 'Bearer', expires_in: 3600, id_token: signJwt(key, c.claims) });
    }
    send(404, {});
  });
  return {
    server,
    /** What Telegram does after the user confirms: mint a code for this authorize URL. */
    approve(authorizeUrl, over = {}) {
      const u = new URL(authorizeUrl);
      const code = `code-${codes.size}-${Math.random().toString(36).slice(2)}`;
      const nowS = Math.floor(Date.now() / 1000);
      codes.set(code, {
        challenge: u.searchParams.get('code_challenge'),
        redirect_uri: u.searchParams.get('redirect_uri'),
        claims: claims({ aud: CLIENT_ID, iat: nowS, exp: nowS + 3600, ...over }),
      });
      return { code, state: u.searchParams.get('state'), redirect: u.searchParams.get('redirect_uri') };
    },
  };
}

const cookiesOf = (res) => Object.fromEntries(res.headers.getSetCookie().map((c) => c.split(';')[0].split('=')));

describe('sync API', () => {
  let dir, app, sync, oauth, base;
  const key = makeKey('RS256', 'oidc-1');

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'jigsaw-sync-'));
    oauth = mockOauth(key);
    await new Promise((r) => oauth.server.listen(0, '127.0.0.1', r));
    const env = {
      DATA_DIR: dir,
      PORT: '0',
      ALLOWED_ORIGINS: ORIGIN,
      TG_LOGIN_BOT_TOKEN: BOT_TOKEN,
      TG_LOGIN_CLIENT_SECRET: SECRET,
      TG_OAUTH_BASE: `http://127.0.0.1:${oauth.server.address().port}`,
    };
    const config = loadConfig(env);
    sync = startSync(config, quiet, env);
    app = await startApp(config, quiet, { routes: sync.handle });
    base = app.url;
  });
  after(async () => {
    await app.stop();
    sync.close();
    oauth.server.close();
    await rm(dir, { recursive: true, force: true });
  });

  const api = (path, { cookie, body, method = body ? 'PUT' : 'GET', headers = {} } = {}) =>
    fetch(base + path, {
      method,
      redirect: 'manual',
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json', origin: ORIGIN } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  async function oidcLogin(over, ret = '/play?x=1') {
    const start = await api(`/api/auth/telegram/start?return=${encodeURIComponent(ret)}`);
    assert.equal(start.status, 302);
    const loc = start.headers.get('location');
    assert.match(loc, /\/auth\?client_id=123456789&redirect_uri=https%3A%2F%2Fjigsaw\.example%2Fapi%2Fauth%2Ftelegram%2Fcallback&response_type=code&scope=openid\+profile&state=.+&code_challenge=.+&code_challenge_method=S256$/);
    const stateCookie = start.headers.getSetCookie()[0];
    assert.match(stateCookie, /^__Host-jg_oauth=[\w-]+; Path=\/; Max-Age=600; HttpOnly; Secure; SameSite=Lax$/);
    const { code, state } = oauth.approve(loc, over);
    return { res: await api(`/api/auth/telegram/callback?code=${code}&state=${state}`, { cookie: stateCookie.split(';')[0] }), state, code, stateCookie };
  }

  const progress = (over = {}) => ({
    v: 1, updatedAt: Date.now() - 1000, unlocked: 2, size: 1, solved: 5, bests: { 24: 74.2 },
    settings: { sound: true, haptics: true, lang: 'uk' }, tutorial: 3, current: null, ...over,
  });

  test('logged out: /api/me is null, progress is 401', async () => {
    const me = await (await api('/api/me')).json();
    assert.deepEqual(me, { user: null, login: { web: true, miniApp: true } });
    assert.equal((await api('/api/progress')).status, 401);
    assert.equal((await api('/api/progress', { body: progress() })).status, 401);
  });

  test('OIDC login -> session cookie -> sync -> logout', async () => {
    const { res } = await oidcLogin();
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/play?x=1#tg-login=ok');
    const setCookies = res.headers.getSetCookie();
    const sid = setCookies.find((c) => c.startsWith('__Host-jg_sid='));
    assert.match(sid, /^__Host-jg_sid=[\w-]{43}; Path=\/; Max-Age=15552000; HttpOnly; Secure; SameSite=Lax$/);
    const cookie = sid.split(';')[0];

    const me = await (await api('/api/me', { cookie })).json();
    assert.deepEqual(me.user, { id: 987654321, name: 'Олена К', username: 'olena', photo: 'https://t.me/i/userpic/320/olena.jpg' });

    assert.deepEqual(await (await api('/api/progress', { cookie })).json(), { progress: null });
    const p1 = await (await api('/api/progress', { cookie, body: progress({ current: { pieces: 35, seed: 1, image: 'scene:7', state: 'AAAA', elapsed: 3 } }) })).json();
    assert.equal(p1.progress.current.image, 'scene:7');

    // Second device: older timestamp, better time on 24, more solved, a photo puzzle.
    const p2 = await (await api('/api/progress', {
      cookie,
      body: progress({ updatedAt: Date.now() - 60_000, solved: 9, bests: { 24: 60, 48: 300 }, current: { pieces: 48, seed: 2, image: 'photo', state: 'BBBB', elapsed: 1 } }),
    })).json();
    assert.deepEqual(p2.progress.bests, { 24: 60, 48: 300 });
    assert.equal(p2.progress.solved, 9);
    assert.equal(p2.progress.current.image, 'scene:7'); // older copy does not win current

    const got = await (await api('/api/progress', { cookie })).json();
    assert.deepEqual(got, p2);

    const out = await api('/api/logout', { cookie, method: 'POST', body: {} });
    assert.equal(out.status, 200);
    assert.match(out.headers.getSetCookie()[0], /^__Host-jg_sid=; Path=\/; Max-Age=0/);
    assert.equal((await api('/api/progress', { cookie })).status, 401);
  });

  test('callback: state must match the cookie and is single use', async () => {
    const start = await api('/api/auth/telegram/start');
    const { code, state } = oauth.approve(start.headers.get('location'));
    // No / wrong state cookie (login CSRF): rejected.
    const noCookie = await api(`/api/auth/telegram/callback?code=${code}&state=${state}`);
    assert.equal(noCookie.headers.get('location'), '/#tg-login=expired');
    assert.equal(noCookie.headers.getSetCookie().some((c) => c.startsWith('__Host-jg_sid=')), false);
    // Matching cookie, but the state was already consumed above? No: it was not (cookie check comes first).
    const ok = await api(`/api/auth/telegram/callback?code=${code}&state=${state}`, { cookie: `__Host-jg_oauth=${state}` });
    assert.equal(ok.headers.get('location'), '/#tg-login=ok');
    const replay = await api(`/api/auth/telegram/callback?code=${code}&state=${state}`, { cookie: `__Host-jg_oauth=${state}` });
    assert.equal(replay.headers.get('location'), '/#tg-login=expired');
  });

  test('callback: token for another bot / user cancelled', async () => {
    const { res } = await oidcLogin({ aud: '555' }, '/');
    assert.equal(res.headers.get('location'), '/#tg-login=failed');
    assert.equal(res.headers.getSetCookie().some((c) => c.startsWith('__Host-jg_sid=')), false);

    const start = await api('/api/auth/telegram/start?return=//evil.example');
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    const cancel = await api(`/api/auth/telegram/callback?error=access_denied&state=${state}`, { cookie: `__Host-jg_oauth=${state}` });
    assert.equal(cancel.headers.get('location'), '/#tg-login=cancelled'); // open redirect -> "/"
  });

  test('Mini App initData login; stale and tampered are refused', async () => {
    const nowS = Math.floor(Date.now() / 1000);
    const user = JSON.stringify({ id: 987654321, first_name: 'Olena' });
    const good = signInitData({ user, auth_date: String(nowS), query_id: 'q' }, BOT_TOKEN);
    const r = await api('/api/auth/telegram', { method: 'POST', body: { initData: good } });
    assert.equal(r.status, 200);
    assert.deepEqual((await r.json()).user, { id: 987654321, name: 'Olena' });
    const cookie = cookiesOf(r);
    // Same Telegram id as the OIDC login above -> same progress document.
    const p = await (await api('/api/progress', { cookie: `__Host-jg_sid=${cookie['__Host-jg_sid']}` })).json();
    assert.equal(p.progress.solved, 9);

    const stale = signInitData({ user, auth_date: String(nowS - 2 * 86400) }, BOT_TOKEN);
    const s = await api('/api/auth/telegram', { method: 'POST', body: { initData: stale } });
    assert.deepEqual([s.status, await s.json()], [401, { error: 'stale_auth' }]);
    const t = await api('/api/auth/telegram', { method: 'POST', body: { initData: good.replace('Olena', 'Eve') } });
    assert.deepEqual([t.status, await t.json()], [401, { error: 'bad_auth' }]);
  });

  test('cross-origin writes, bad bodies and wrong methods are refused', async () => {
    const { res } = await oidcLogin(undefined, '/');
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith('__Host-jg_sid=')).split(';')[0];
    const evil = await api('/api/progress', { cookie, body: progress(), headers: { origin: 'https://evil.example' } });
    assert.equal(evil.status, 403);
    const form = await fetch(`${base}/api/progress`, { method: 'PUT', headers: { cookie, 'content-type': 'text/plain' }, body: '{}' });
    assert.equal(form.status, 415);
    const bad = await api('/api/progress', { cookie, body: progress({ v: 2 }) });
    assert.deepEqual([bad.status, await bad.json()], [400, { error: 'bad_progress' }]);
    const big = await api('/api/progress', { cookie, body: progress({ current: { pieces: 1, seed: 1, image: 'scene:1', state: 'A'.repeat(2 * 1024 * 1024), elapsed: 0 } }) });
    assert.equal(big.status, 413);
    assert.equal((await api('/api/me', { method: 'DELETE' })).status, 405);
    // The photo pool's own routes are untouched.
    assert.deepEqual(await (await api('/api/health')).json(), { ok: true });
  });
});
