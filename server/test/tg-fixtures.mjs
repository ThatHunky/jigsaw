// Test fixtures: sign Telegram payloads the way Telegram does (widget, Mini App, OIDC id_token).

import { createHash, createHmac, generateKeyPairSync, sign } from 'node:crypto';

export const TOKEN = '123456789:AAH-test-token-not-real';
export const NOW = 1_765_000_000_000; // fixed clock
export const nowS = NOW / 1000;

export function signWidget(fields, token = TOKEN) {
  const dcs = Object.keys(fields).sort().map((k) => `${k}=${fields[k]}`).join('\n');
  const secret = createHash('sha256').update(token).digest();
  return { ...fields, hash: createHmac('sha256', secret).update(dcs).digest('hex') };
}

export function signInitData(params, token = TOKEN) {
  const dcs = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  const hash = createHmac('sha256', secret).update(dcs).digest('hex');
  return new URLSearchParams({ ...params, hash }).toString();
}

export const CLIENT_ID = '123456789';
export const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

export function makeKey(kind, kid) {
  const opts = { RS256: ['rsa', { modulusLength: 2048 }], ES256: ['ec', { namedCurve: 'P-256' }], ES256K: ['ec', { namedCurve: 'secp256k1' }], EdDSA: ['ed25519', {}] }[kind];
  const { privateKey, publicKey } = generateKeyPairSync(...opts);
  return { alg: kind, kid, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), alg: kind, kid, use: 'sig' } };
}

export function signJwt(key, payload, header = {}) {
  const h = b64u({ alg: key.alg, kid: key.kid, typ: 'JWT', ...header });
  const p = b64u(payload);
  const data = Buffer.from(`${h}.${p}`);
  const sig =
    key.alg === 'EdDSA'
      ? sign(null, data, key.privateKey)
      : sign('sha256', data, key.alg === 'RS256' ? key.privateKey : { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${h}.${p}.${sig.toString('base64url')}`;
}

export const claims = (over = {}) => ({
  iss: 'https://oauth.telegram.org',
  aud: CLIENT_ID,
  sub: 'opaque-subject',
  iat: nowS - 5,
  exp: nowS + 3600,
  id: 987654321,
  name: 'Олена К',
  preferred_username: 'olena',
  picture: 'https://t.me/i/userpic/320/olena.jpg',
  ...over,
});
