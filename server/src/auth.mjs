// Telegram identity checks. Each verifier returns { ok: true, user } or { ok: false, reason },
// where user = { id: number, name: string, username?: string, photo?: string }.
//
//  - verifyIdToken    OIDC "Log in with Telegram" (oauth.telegram.org): JWT signed with a key
//                     from Telegram's JWKS; checks alg, iss, aud (= bot id), exp, nonce.
//                     This is the primary web login (see sync.mjs for the code + PKCE flow).
//  - verifyInitData   Telegram Mini App `initData`: HMAC-SHA256 with
//                     secret = HMAC_SHA256(key "WebAppData", msg bot_token).
//  - verifyWidgetData Legacy Login Widget fields: HMAC-SHA256 with secret = SHA256(bot_token).
//
// The two HMAC checks also require a fresh auth_date (default: at most 1 day old).

import { createHash, createHmac, createPublicKey, timingSafeEqual, verify } from 'node:crypto';

export const TG_ISSUER = 'https://oauth.telegram.org';
const SKEW_S = 60;

const fail = (reason) => ({ ok: false, reason });

function safeHexEqual(a, b) {
  if (typeof a !== 'string' || !/^[0-9a-f]{64}$/i.test(a)) return false;
  return timingSafeEqual(Buffer.from(a.toLowerCase(), 'hex'), Buffer.from(b, 'hex'));
}

function checkAuthDate(raw, maxAgeS, nowS) {
  const t = Number(raw);
  if (!Number.isSafeInteger(t)) return 'bad_auth_date';
  if (t > nowS + SKEW_S) return 'bad_auth_date';
  if (nowS - t > maxAgeS) return 'stale';
  return null;
}

function cleanUser(u) {
  const id = Number(u.id);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const name = [u.first_name, u.last_name].filter((s) => typeof s === 'string' && s).join(' ') || u.username || `id${id}`;
  const out = { id, name: String(name).slice(0, 128) };
  if (typeof u.username === 'string' && u.username) out.username = u.username.slice(0, 64);
  if (typeof u.photo_url === 'string' && /^https:\/\//.test(u.photo_url)) out.photo = u.photo_url.slice(0, 512);
  return out;
}

/** HMAC check shared by the widget and Mini App: data-check-string = sorted `k=v` lines, `hash` excluded. */
function hmacCheck(entries, secret, { maxAgeS, now }) {
  const map = new Map(entries);
  const hash = map.get('hash');
  if (!hash) return fail('missing_hash');
  map.delete('hash');
  const dcs = [...map.keys()].sort().map((k) => `${k}=${map.get(k)}`).join('\n');
  const expected = createHmac('sha256', secret).update(dcs).digest('hex');
  if (!safeHexEqual(hash, expected)) return fail('bad_hash');
  const dateErr = checkAuthDate(map.get('auth_date'), maxAgeS, Math.floor(now / 1000));
  if (dateErr) return fail(dateErr);
  return { ok: true, fields: map };
}

/**
 * Legacy Login Widget payload ({ id, first_name, last_name?, username?, photo_url?, auth_date, hash }).
 * https://core.telegram.org/widgets/login-legacy#checking-authorization
 */
export function verifyWidgetData(data, botToken, { maxAgeS = 86400, now = Date.now() } = {}) {
  if (!botToken) return fail('not_configured');
  if (!data || typeof data !== 'object') return fail('bad_request');
  const entries = Object.entries(data)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => [k, String(v)]);
  const secret = createHash('sha256').update(botToken).digest();
  const r = hmacCheck(entries, secret, { maxAgeS, now });
  if (!r.ok) return r;
  const user = cleanUser(Object.fromEntries(r.fields));
  return user ? { ok: true, user } : fail('bad_user');
}

/**
 * Mini App `Telegram.WebApp.initData` (the raw query string).
 * https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
 */
export function verifyInitData(initData, botToken, { maxAgeS = 86400, now = Date.now() } = {}) {
  if (!botToken) return fail('not_configured');
  if (typeof initData !== 'string' || initData.length > 8192) return fail('bad_request');
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  const r = hmacCheck([...new URLSearchParams(initData)], secret, { maxAgeS, now });
  if (!r.ok) return r;
  let u;
  try {
    u = JSON.parse(r.fields.get('user') ?? 'null');
  } catch {
    return fail('bad_user');
  }
  const user = u && cleanUser(u);
  return user ? { ok: true, user } : fail('bad_user');
}

// ---------------------------------------------------------------- OIDC id_token

const b64url = (s) => Buffer.from(s, 'base64url');

// alg -> how to check a signature with node:crypto, and which JWK it needs.
const ALGS = {
  RS256: { hash: 'sha256', kty: 'RSA' },
  ES256: { hash: 'sha256', kty: 'EC', crv: 'P-256', p1363: true },
  ES256K: { hash: 'sha256', kty: 'EC', crv: 'secp256k1', p1363: true },
  EdDSA: { hash: null, kty: 'OKP', crv: 'Ed25519' },
};

/**
 * Verifies a Telegram OIDC id_token.
 * @param {string} jwt
 * @param {{ keys: object[], clientId: string|number, nonce?: string, now?: number, issuer?: string }} opts
 */
export function verifyIdToken(jwt, { keys, clientId, nonce, now = Date.now(), issuer = TG_ISSUER }) {
  if (typeof jwt !== 'string' || jwt.length > 16384) return fail('bad_token');
  const parts = jwt.split('.');
  if (parts.length !== 3) return fail('bad_token');
  let header, payload;
  try {
    header = JSON.parse(b64url(parts[0]).toString('utf8'));
    payload = JSON.parse(b64url(parts[1]).toString('utf8'));
  } catch {
    return fail('bad_token');
  }
  const spec = ALGS[header?.alg];
  if (!spec) return fail('bad_alg');
  const jwk = (keys ?? []).find((k) => k.kid === header.kid);
  if (!jwk) return fail('unknown_kid');
  // The key decides the algorithm: header.alg must match it (no alg confusion).
  if ((jwk.alg && jwk.alg !== header.alg) || jwk.kty !== spec.kty || (spec.crv && jwk.crv !== spec.crv)) {
    return fail('bad_alg');
  }
  let ok = false;
  try {
    const key = createPublicKey({ key: jwk, format: 'jwk' });
    const data = Buffer.from(`${parts[0]}.${parts[1]}`);
    ok = verify(spec.hash, data, spec.p1363 ? { key, dsaEncoding: 'ieee-p1363' } : key, b64url(parts[2]));
  } catch {
    ok = false;
  }
  if (!ok) return fail('bad_signature');

  const nowS = Math.floor(now / 1000);
  if (payload.iss !== issuer) return fail('bad_iss');
  const aud = Array.isArray(payload.aud) ? payload.aud.map(String) : [String(payload.aud)];
  if (!aud.includes(String(clientId))) return fail('bad_aud');
  if (typeof payload.exp !== 'number' || payload.exp + SKEW_S < nowS) return fail('expired');
  if (typeof payload.iat === 'number' && payload.iat - SKEW_S > nowS) return fail('bad_iat');
  if (nonce !== undefined && payload.nonce !== nonce) return fail('bad_nonce');

  // Telegram puts the numeric user id in `id` (with scope `profile`); `sub` is opaque.
  // Keying on `id` keeps OIDC, Mini App and widget logins on the same account.
  const id = Number(payload.id ?? NaN);
  if (!Number.isSafeInteger(id) || id <= 0) return { ok: false, reason: 'no_user_id', claims: Object.keys(payload) };
  const user = cleanUser({
    id,
    first_name: payload.name ?? [payload.given_name, payload.family_name].filter(Boolean).join(' '),
    username: payload.preferred_username,
    photo_url: payload.picture,
  });
  return user ? { ok: true, user } : fail('bad_user');
}

/**
 * Talks to oauth.telegram.org: builds the authorize URL, exchanges a code, caches the JWKS.
 * https://core.telegram.org/widgets/login
 */
export function createOidcClient({
  clientId,
  clientSecret,
  redirectUri,
  base = TG_ISSUER,
  issuer = TG_ISSUER,
  fetchImpl = fetch,
  scope = 'openid profile',
}) {
  let jwks = null;
  let jwksAt = 0;

  async function loadKeys(force = false) {
    // Refetch at most once a minute (e.g. when a token names a kid we have not seen).
    if (jwks && (!force || Date.now() - jwksAt < 60_000) && Date.now() - jwksAt < 6 * 3600_000) return jwks;
    const res = await fetchImpl(`${base}/.well-known/jwks.json`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`jwks: HTTP ${res.status}`);
    const body = await res.json();
    if (!Array.isArray(body?.keys)) throw new Error('jwks: no keys');
    jwks = body.keys;
    jwksAt = Date.now();
    return jwks;
  }

  return {
    configured: Boolean(clientId && clientSecret && redirectUri),

    authorizeUrl({ state, codeChallenge }) {
      const u = new URL(`${base}/auth`);
      u.search = new URLSearchParams({
        client_id: String(clientId),
        redirect_uri: redirectUri,
        response_type: 'code',
        scope,
        state,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
      }).toString();
      return u.toString();
    },

    /** Exchanges an authorization code; returns a verifier result ({ ok, user } | { ok:false, reason }). */
    async exchange({ code, codeVerifier }) {
      const res = await fetchImpl(`${base}/token`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          client_id: String(clientId),
          code_verifier: codeVerifier,
        }).toString(),
        signal: AbortSignal.timeout(15_000),
      });
      let body = null;
      try {
        body = await res.json();
      } catch {
        /* not JSON */
      }
      if (!res.ok || typeof body?.id_token !== 'string') return fail('token_exchange_failed');
      let r = verifyIdToken(body.id_token, { keys: await loadKeys(), clientId, issuer });
      if (!r.ok && r.reason === 'unknown_kid') r = verifyIdToken(body.id_token, { keys: await loadKeys(true), clientId, issuer });
      return r;
    },
  };
}
