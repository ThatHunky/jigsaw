// Telegram identity checks: legacy widget hash, Mini App initData, OIDC id_token.

import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { describe, test } from 'node:test';
import { verifyIdToken, verifyInitData, verifyWidgetData } from '../src/auth.mjs';
import { b64u, CLIENT_ID, claims, makeKey, NOW, nowS, signInitData, signJwt, signWidget, TOKEN } from './tg-fixtures.mjs';


// ---------------------------------------------------------------- legacy widget

describe('legacy Login Widget hash', () => {
  const base = { id: 42, first_name: 'Оля', username: 'olya', photo_url: 'https://t.me/i/userpic/320/olya.jpg', auth_date: nowS - 30 };

  test('valid data is accepted', () => {
    const r = verifyWidgetData(signWidget(base), TOKEN, { now: NOW });
    assert.deepEqual(r, { ok: true, user: { id: 42, name: 'Оля', username: 'olya', photo: base.photo_url } });
  });

  test('tampered field is rejected', () => {
    const d = signWidget(base);
    assert.equal(verifyWidgetData({ ...d, id: 43 }, TOKEN, { now: NOW }).reason, 'bad_hash');
    assert.equal(verifyWidgetData({ ...d, last_name: 'X' }, TOKEN, { now: NOW }).reason, 'bad_hash');
  });

  test('tampered hash / other bot token is rejected', () => {
    const d = signWidget(base);
    assert.equal(verifyWidgetData({ ...d, hash: d.hash.replace(/.$/, (c) => (c === '0' ? '1' : '0')) }, TOKEN, { now: NOW }).reason, 'bad_hash');
    assert.equal(verifyWidgetData(signWidget(base, '999:other'), TOKEN, { now: NOW }).reason, 'bad_hash');
    assert.equal(verifyWidgetData({ ...d, hash: 'zz' }, TOKEN, { now: NOW }).reason, 'bad_hash');
    assert.equal(verifyWidgetData({ ...base }, TOKEN, { now: NOW }).reason, 'missing_hash');
  });

  test('stale auth_date is rejected (correctly signed)', () => {
    const d = signWidget({ ...base, auth_date: nowS - 86400 - 1 });
    assert.equal(verifyWidgetData(d, TOKEN, { now: NOW }).reason, 'stale');
    assert.equal(verifyWidgetData(d, TOKEN, { now: NOW, maxAgeS: 2 * 86400 }).ok, true);
  });

  test('auth_date from the future is rejected', () => {
    const d = signWidget({ ...base, auth_date: nowS + 3600 });
    assert.equal(verifyWidgetData(d, TOKEN, { now: NOW }).reason, 'bad_auth_date');
  });

  test('no bot token configured', () => {
    assert.equal(verifyWidgetData(signWidget(base), '', { now: NOW }).reason, 'not_configured');
  });
});

// ---------------------------------------------------------------- Mini App initData

describe('Mini App initData hash', () => {
  const user = JSON.stringify({ id: 777, first_name: 'Max', last_name: 'P', language_code: 'uk' });
  const base = { query_id: 'AAE1', user, auth_date: String(nowS - 10), signature: 'sig-ed25519-ignored-by-hmac' };

  test('valid initData is accepted', () => {
    assert.deepEqual(verifyInitData(signInitData(base), TOKEN, { now: NOW }), { ok: true, user: { id: 777, name: 'Max P' } });
  });

  test('tampered user is rejected', () => {
    const p = new URLSearchParams(signInitData(base));
    p.set('user', JSON.stringify({ id: 1, first_name: 'Max' }));
    assert.equal(verifyInitData(p.toString(), TOKEN, { now: NOW }).reason, 'bad_hash');
  });

  test('widget-style secret (SHA256(token)) does not pass as initData', () => {
    const dcs = Object.keys(base).sort().map((k) => `${k}=${base[k]}`).join('\n');
    const hash = createHmac('sha256', createHash('sha256').update(TOKEN).digest()).update(dcs).digest('hex');
    assert.equal(verifyInitData(new URLSearchParams({ ...base, hash }).toString(), TOKEN, { now: NOW }).reason, 'bad_hash');
  });

  test('stale auth_date is rejected', () => {
    assert.equal(verifyInitData(signInitData({ ...base, auth_date: String(nowS - 90000) }), TOKEN, { now: NOW }).reason, 'stale');
  });
});

// ---------------------------------------------------------------- OIDC id_token

describe('OIDC id_token', () => {
  const rsa = makeKey('RS256', 'oidc-1');
  const es = makeKey('ES256', 'oidc-es256-1');
  const ed = makeKey('EdDSA', 'oidc-eddsa-1');
  const k1 = makeKey('ES256K', 'oidc-es256k-1');
  const keys = [rsa.jwk, es.jwk, ed.jwk, k1.jwk];
  const v = (jwt, over = {}) => verifyIdToken(jwt, { keys, clientId: CLIENT_ID, now: NOW, ...over });

  test('valid RS256 token -> numeric Telegram id, not sub', () => {
    assert.deepEqual(v(signJwt(rsa, claims())), {
      ok: true,
      user: { id: 987654321, name: 'Олена К', username: 'olena', photo: 'https://t.me/i/userpic/320/olena.jpg' },
    });
  });

  test('ES256, EdDSA and ES256K tokens verify', () => {
    for (const k of [es, ed, k1]) assert.equal(v(signJwt(k, claims({ name: undefined }))).ok, true, k.alg);
  });

  test('tampered payload is rejected', () => {
    const [h, , s] = signJwt(rsa, claims()).split('.');
    assert.equal(v(`${h}.${b64u(claims({ id: 1 }))}.${s}`).reason, 'bad_signature');
  });

  test('expired token is rejected', () => {
    assert.equal(v(signJwt(rsa, claims({ exp: nowS - 120 }))).reason, 'expired');
  });

  test('wrong audience / issuer / nonce are rejected', () => {
    assert.equal(v(signJwt(rsa, claims({ aud: '555' }))).reason, 'bad_aud');
    assert.equal(v(signJwt(rsa, claims({ iss: 'https://evil.example' }))).reason, 'bad_iss');
    assert.equal(v(signJwt(rsa, claims({ nonce: 'a' })), { nonce: 'b' }).reason, 'bad_nonce');
    assert.equal(v(signJwt(rsa, claims({ nonce: 'a' })), { nonce: 'a' }).ok, true);
  });

  test('alg confusion: header alg must match the key', () => {
    const jwt = signJwt(rsa, claims(), { kid: es.kid }); // RS256 signature, points at the EC key
    assert.equal(v(jwt).reason, 'bad_alg');
    const none = `${b64u({ alg: 'none', kid: 'oidc-1' })}.${b64u(claims())}.`;
    assert.equal(v(none).reason, 'bad_alg');
  });

  test('unknown kid and a key not in the JWKS are rejected', () => {
    assert.equal(v(signJwt(rsa, claims(), { kid: 'nope' })).reason, 'unknown_kid');
    const other = makeKey('RS256', 'oidc-1'); // same kid, different key
    assert.equal(v(signJwt(other, claims())).reason, 'bad_signature');
  });

  test('a token without a numeric id claim is rejected', () => {
    assert.equal(v(signJwt(rsa, claims({ id: undefined }))).reason, 'no_user_id');
  });

  test('garbage is rejected', () => {
    assert.equal(v('a.b').reason, 'bad_token');
    assert.equal(v('###.###.###').reason, 'bad_token');
  });
});

