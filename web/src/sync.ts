// Optional Telegram login + cross-device progress sync (server: server/src/sync.mjs).
//
// Playing without logging in is unaffected: every call here fails soft (no server, offline,
// 5xx) and never throws, so local progress in localStorage stays the source of truth.
//
// Login is Telegram's OIDC "Log in with Telegram" (oauth.telegram.org), done as a full-page
// redirect (authorization code + PKCE, all on the server). It needs no third-party script,
// so the site CSP stays as it is. `login()` leaves the page: save local progress first.
// The server sends the player back to the page they left with `#tg-login=<result>`.
// initSync() reads and removes that fragment and exposes it as `loginResult`.
//
// Inside a Telegram Mini App, initSync() logs in silently from the launch data that Telegram
// puts in the URL fragment (`#tgWebAppData=...`). This needs no telegram-web-app.js script.
//
// Typical wiring:
//   const { user } = await initSync();          // at startup, before the menu shows progress
//   if (user) applyAndSave(await push(loadProgress()));   // push() returns the merged doc
//   ... after each local save (debounced): if (user) push(progress).then(applyAndSave)
//
// Apply push()'s result directly. Don't run your own "newer wins" on top of it: push() already
// stops a freshly logged-in or stale device from overwriting the account (see the bookkeeping
// below). The player's own photo puzzle never leaves the device, and sync never replaces it:
// push() always keeps it on the result.

import type { Progress } from './store';
export type { Progress, Current } from './store';

export type SyncUser = { id: number; name: string; username?: string; photo?: string };

/** Result of the last redirect login, if this page load came back from one. */
export type LoginResult = 'ok' | 'cancelled' | 'failed' | 'expired';

const API = '/api';
let user: SyncUser | null = null;
let available = false;
let loginResult: LoginResult | null = null;

async function call<T>(path: string, init?: RequestInit): Promise<{ status: number; body: T | null }> {
  try {
    const res = await fetch(API + path, {
      credentials: 'same-origin',
      cache: 'no-store',
      ...init,
      headers: { accept: 'application/json', ...(init?.body ? { 'content-type': 'application/json' } : {}), ...init?.headers },
    });
    let body: T | null = null;
    if ((res.headers.get('content-type') ?? '').includes('application/json')) body = (await res.json()) as T;
    return { status: res.status, body };
  } catch {
    return { status: 0, body: null }; // offline / no server / blocked
  }
}

/** Pops `key` out of the URL fragment (e.g. "#tg-login=ok&x=1") without a reload or history entry. */
function takeHashParam(key: string): string | null {
  const hash = location.hash.replace(/^#/, '');
  if (!hash) return null;
  const params = new URLSearchParams(hash);
  const value = params.get(key);
  if (value === null) return null;
  params.delete(key);
  const rest = params.toString();
  history.replaceState(history.state, '', location.pathname + location.search + (rest ? `#${rest}` : ''));
  return value;
}

/** Mini App launch data, if the game was opened inside Telegram. */
function takeMiniAppInitData(): string | null {
  const hash = location.hash.replace(/^#/, '');
  if (!hash.includes('tgWebAppData=')) return null;
  const params = new URLSearchParams(hash);
  const data = params.get('tgWebAppData');
  // Telegram's own keys stay in the fragment. telegram-web-app.js would read them if it is
  // ever added. The game itself does not route on the hash.
  return data || null;
}

/**
 * Call once at startup. Resolves to the logged-in user, or null. It never rejects.
 * `available` is false when the server is unreachable or web login is not configured (no
 * client secret yet): hide the login button then.
 */
export async function initSync(): Promise<{
  user: SyncUser | null;
  available: boolean;
  loginResult: LoginResult | null;
}> {
  const r = takeHashParam('tg-login');
  loginResult = r === 'ok' || r === 'cancelled' || r === 'failed' || r === 'expired' ? r : r ? 'failed' : null;

  const me = await call<{ user: SyncUser | null; login?: { web?: boolean; miniApp?: boolean } }>('/me');
  user = me.body?.user ?? null;
  // login() is the web (OIDC) redirect, so offer it only when that is configured. Mini App
  // login happens silently below, and only when the game was opened inside Telegram.
  available = Boolean(me.body?.login?.web);

  const initData = user ? null : takeMiniAppInitData();
  if (initData && me.body?.login?.miniApp) {
    const r2 = await call<{ user: SyncUser }>('/auth/telegram', { method: 'POST', body: JSON.stringify({ initData }) });
    if (r2.status === 200 && r2.body?.user) user = r2.body.user;
  }
  return { user, available, loginResult };
}

/** The user from the last initSync()/login state, without a request. */
export function currentUser(): SyncUser | null {
  return user;
}

/**
 * Starts "Log in with Telegram". This navigates away from the game, so save local progress
 * before calling it. The promise never resolves, because the page unloads. After login the
 * player lands back on the same path, and initSync() reports the result.
 */
export function login(returnTo: string = location.pathname + location.search): Promise<never> {
  location.assign(`${API}/auth/telegram/start?return=${encodeURIComponent(returnTo)}`);
  return new Promise<never>(() => {});
}

/** Ends the session on this device. Local progress is kept. */
export async function logout(): Promise<void> {
  await call('/logout', { method: 'POST', body: '{}' });
  user = null;
  writeMark(null);
}

// ---------------------------------------------------------------- push bookkeeping
//
// The server lets the copy with the newer updatedAt decide settings, size, current and dailyRun.
// store.ts stamps updatedAt = now on every save, even when the save only applies a merged doc,
// so the timestamp alone would let a stale device win. push() therefore claims an updatedAt
// only when those fields really changed since the last sync:
//   - First sync for this user on this device, when the account already has a copy:
//     updatedAt 0. The account copy decides, and counters, bests and daily still merge. A
//     local puzzle or daily run is kept if the account has none.
//   - Fields unchanged since the last sync: the timestamp of that sync.
//   - Otherwise: the real local timestamp.

const MARK_KEY = 'jigsaw.sync.v1';
type Mark = { user: number; lww: string; at: number };

function stable(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stable(o[k])}`)
    .join(',')}}`;
}

/** FNV-1a over the last-writer-wins fields (the puzzle state can be large; keep only a hash). */
function lwwKey(p: Progress): string {
  const s = stable([p.size, p.settings, p.current, p.dailyRun ?? null]);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return `${s.length}:${(h >>> 0).toString(36)}`;
}

function readMark(): Mark | null {
  try {
    const m = JSON.parse(localStorage.getItem(MARK_KEY) ?? 'null');
    return m && typeof m.user === 'number' ? (m as Mark) : null;
  } catch {
    return null;
  }
}

function writeMark(m: Mark | null) {
  try {
    if (m) localStorage.setItem(MARK_KEY, JSON.stringify(m));
    else localStorage.removeItem(MARK_KEY);
  } catch {
    /* storage blocked: next push counts as a first sync again, which is safe */
  }
}

// The server rejects a whole document over one bad value (a 0 or NaN time, a fractional
// counter). A copy saved by an older build must still upload on first login, so drop or fix
// such values before sending instead of failing the sync for good.
const count = (n: unknown, max: number) => (typeof n === 'number' && Number.isFinite(n) ? Math.min(max, Math.max(0, Math.floor(n))) : 0);
/** Times are clamped into the accepted range. A broken time drops a best, but a solved day keeps
 *  its date (with the worst time, which any real solve beats) so the streak survives. */
function times(rec: unknown, key: RegExp, limit: number, keepBroken: boolean): Record<string, number> {
  if (!rec || typeof rec !== 'object') return {};
  const out: [string, number][] = [];
  for (const [k, t] of Object.entries(rec as Record<string, unknown>)) {
    if (!key.test(k)) continue;
    if (typeof t === 'number' && Number.isFinite(t)) out.push([k, Math.min(1e7, Math.max(0.1, t))]);
    else if (keepBroken) out.push([k, 1e7]);
  }
  return Object.fromEntries(out.sort(([x], [y]) => (x < y ? -1 : 1)).slice(-limit));
}
const okRun = (c: unknown): boolean => {
  const r = c as Progress['current'];
  return !!r && Number.isSafeInteger(r.pieces) && r.pieces >= 1 && r.pieces <= 10_000 && Number.isSafeInteger(r.seed) &&
    typeof r.image === 'string' && /^[a-z]{1,16}(:[\w.-]{1,80})?$/.test(r.image) &&
    typeof r.state === 'string' && r.state.length <= 512 * 1024 && /^[A-Za-z0-9+/]*={0,2}$/.test(r.state) &&
    typeof r.elapsed === 'number' && Number.isFinite(r.elapsed) && r.elapsed >= 0;
};
export function sendable(p: Progress): Progress {
  return {
    ...p,
    v: 1,
    updatedAt: count(p.updatedAt, Number.MAX_SAFE_INTEGER),
    unlocked: count(p.unlocked, 1000),
    size: count(p.size, 1000),
    solved: count(p.solved, 1e9),
    tutorial: count(p.tutorial, 1000),
    bests: times(p.bests, /^[1-9]\d{0,4}$/, 64, false),
    daily: times(p.daily, /^\d{4}-\d{2}-\d{2}$/, 400, true),
    current: okRun(p.current) ? p.current : null,
    dailyRun: okRun(p.dailyRun) ? p.dailyRun : null,
  };
}

/** The server copy, or null when logged out, offline or nothing is stored yet. */
export async function pull(): Promise<Progress | null> {
  if (!user) return null;
  const r = await call<{ progress: Progress | null }>('/progress');
  if (r.status === 401) user = null;
  return r.status === 200 ? (r.body?.progress ?? null) : null;
}

/**
 * Sends local progress and returns the merged document. Apply it locally and save it.
 * When logged out or offline, or if the server rejects the push, it returns `p` unchanged.
 * `stillCurrent` is asked when the reply arrives: false (the caller saved something during the
 * request) returns `p` too, and leaves the bookkeeping as it was so the next push redoes it.
 */
export async function push(p: Progress, stillCurrent: () => boolean = () => true): Promise<Progress> {
  if (!user) return p;
  const me = user.id;
  const mark = readMark();
  const first = !mark || mark.user !== me;
  let sentAt = p.updatedAt;
  if (first) {
    // Defer to the account copy if there is one. If the account is empty, this device's copy
    // becomes the account copy, with its real timestamp.
    const remote = await call<{ progress: Progress | null }>('/progress');
    if (remote.status !== 200) {
      if (remote.status === 401) user = null;
      return p;
    }
    if (remote.body?.progress) sentAt = 0;
  } else if (lwwKey(p) === mark.lww) {
    sentAt = Math.min(p.updatedAt, mark.at);
  }

  // A photo puzzle goes up as a marker without its state. The server never stores it, and it
  // leaves the account's puzzle in place.
  const localPhoto = p.current?.image === 'photo' ? p.current : null;
  const body = sendable(p);
  // A local snapshot the server would refuse goes up as null; keep it here instead of letting
  // the merged copy erase it.
  const keepCurrent = !localPhoto && p.current && !body.current ? p.current : null;
  const keepRun = p.dailyRun && !body.dailyRun ? p.dailyRun : null;
  const r = await call<{ progress: Progress }>('/progress', {
    method: 'PUT',
    body: JSON.stringify({ ...body, updatedAt: sentAt, current: localPhoto ? { ...localPhoto, state: '' } : body.current }),
  });
  if (r.status === 401) user = null;
  const merged = r.status === 200 ? r.body?.progress : null;
  if (!merged || user?.id !== me || !stillCurrent()) return p;

  let out = merged;
  // A photo puzzle exists only on this device, so sync never replaces it. Any newer puzzle from
  // another device stays safe on the server, and this device picks it up once the photo puzzle
  // is finished or abandoned.
  if (localPhoto) out = { ...out, current: localPhoto };
  if (keepCurrent) out = { ...out, current: keepCurrent };
  if (keepRun) out = { ...out, dailyRun: keepRun };
  // On the first sync, keep the local puzzle if the account has none.
  if (first && out.current === null && p.current) out = { ...out, current: p.current };
  if (first && !out.dailyRun && p.dailyRun) out = { ...out, dailyRun: p.dailyRun };
  writeMark({ user: me, lww: lwwKey(out), at: out.updatedAt });
  return out;
}
