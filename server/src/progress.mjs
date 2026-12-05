// Progress document: validation and the merge rules applied on PUT /api/progress.
//
// Shape (owned by web/src/store.ts, key `jigsaw.progress.v1`):
//   { v: 1, updatedAt, unlocked, size, solved, bests: { "<pieces>": seconds },
//     settings: { sound, haptics, lang? }, tutorial, current: null | Current,
//     daily: { "YYYY-MM-DD": seconds }, dailyRun: null | Current }
//   Current = { pieces, seed, image: "scene:7" | "pack:<id>" | "daily:<YYYY-MM-DD>" | "photo",
//               state: base64, elapsed }
//
// Merge (server copy S, incoming copy I):
//   unlocked, solved, tutorial  max
//   bests                       per piece count, the lower time
//   daily                       union of dates, the lower time on a clash; only the newest
//                               DAILY_KEEP dates are kept (the client prunes to 400 as well)
//   settings, current, size,    from whichever has the newer updatedAt (a tie goes to I)
//   dailyRun
//   updatedAt                   max; I's is clamped to the server clock first, so a
//                               device with a fast clock cannot win every later merge
//   current.image === "photo"   never stored, and does not erase the stored puzzle: the
//                               player's own photo stays on the device
//
// Unknown fields are dropped.

export const MAX_STATE_CHARS = 512 * 1024;
export const DAILY_KEEP = 400; // dates kept after a merge
const DAILY_MAX_IN = 1000; // dates accepted in one PUT

export class ProgressError extends Error {
  constructor(field) {
    super(`bad progress field: ${field}`);
    this.field = field;
  }
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function int(v, field, max = 1e9) {
  if (v === undefined) return 0;
  if (!Number.isSafeInteger(v) || v < 0 || v > max) throw new ProgressError(field);
  return v;
}

function cleanBests(v) {
  if (v === undefined) return {};
  if (!isObj(v)) throw new ProgressError('bests');
  const keys = Object.keys(v);
  if (keys.length > 64) throw new ProgressError('bests');
  const out = {};
  for (const k of keys) {
    const t = v[k];
    if (!/^[1-9]\d{0,4}$/.test(k) || typeof t !== 'number' || !Number.isFinite(t) || t <= 0 || t > 1e7) {
      throw new ProgressError(`bests.${k}`);
    }
    out[k] = t;
  }
  return out;
}

function cleanDaily(v) {
  if (v === undefined) return {};
  if (!isObj(v)) throw new ProgressError('daily');
  const keys = Object.keys(v);
  if (keys.length > DAILY_MAX_IN) throw new ProgressError('daily');
  const out = {};
  for (const k of keys) {
    const t = v[k];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(k) || typeof t !== 'number' || !Number.isFinite(t) || t <= 0 || t > 1e7) {
      throw new ProgressError(`daily.${k}`);
    }
    out[k] = t;
  }
  return out;
}

/** Per-key minimum over the union of keys. */
function minMerge(a, b) {
  const out = { ...a };
  for (const [k, t] of Object.entries(b)) out[k] = k in out ? Math.min(out[k], t) : t;
  return out;
}

/** Keeps the newest `keep` dates ("YYYY-MM-DD" sorts by date). */
function pruneDaily(daily, keep = DAILY_KEEP) {
  const keys = Object.keys(daily);
  if (keys.length <= keep) return daily;
  return Object.fromEntries(keys.sort().slice(-keep).map((k) => [k, daily[k]]));
}

function cleanSettings(v) {
  if (v === undefined) return {};
  if (!isObj(v)) throw new ProgressError('settings');
  const keys = Object.keys(v);
  if (keys.length > 32) throw new ProgressError('settings');
  const out = {};
  for (const k of keys) {
    const s = v[k];
    const ok =
      /^[A-Za-z][\w]{0,31}$/.test(k) &&
      (typeof s === 'boolean' || (typeof s === 'number' && Number.isFinite(s)) || (typeof s === 'string' && s.length <= 64));
    if (!ok) throw new ProgressError(`settings.${k}`);
    out[k] = s;
  }
  return out;
}

function cleanCurrent(v, field = 'current') {
  if (v === undefined || v === null) return null;
  if (!isObj(v)) throw new ProgressError(field);
  try {
    return cleanCurrentObj(v);
  } catch (e) {
    if (e instanceof ProgressError) throw new ProgressError(e.field.replace(/^current/, field));
    throw e;
  }
}

function cleanCurrentObj(v) {
  const { pieces, seed, image, state, elapsed } = v;
  if (!Number.isSafeInteger(pieces) || pieces < 1 || pieces > 10_000) throw new ProgressError('current.pieces');
  if (!Number.isSafeInteger(seed)) throw new ProgressError('current.seed');
  if (typeof image !== 'string' || !/^[a-z]{1,16}(:[\w.-]{1,80})?$/.test(image)) throw new ProgressError('current.image');
  if (typeof state !== 'string' || state.length > MAX_STATE_CHARS || !/^[A-Za-z0-9+/]*={0,2}$/.test(state)) {
    throw new ProgressError('current.state');
  }
  if (typeof elapsed !== 'number' || !Number.isFinite(elapsed) || elapsed < 0) throw new ProgressError('current.elapsed');
  return { pieces, seed, image, state, elapsed };
}

/** Validates a client document and returns a clean copy. Throws ProgressError. */
export function normalizeProgress(doc) {
  if (!isObj(doc)) throw new ProgressError('doc');
  if (doc.v !== 1) throw new ProgressError('v');
  if (typeof doc.updatedAt !== 'number' || !Number.isFinite(doc.updatedAt) || doc.updatedAt < 0) {
    throw new ProgressError('updatedAt');
  }
  return {
    v: 1,
    updatedAt: Math.floor(doc.updatedAt),
    unlocked: int(doc.unlocked, 'unlocked', 1000),
    size: int(doc.size, 'size', 1000),
    solved: int(doc.solved, 'solved'),
    bests: cleanBests(doc.bests),
    settings: cleanSettings(doc.settings),
    tutorial: int(doc.tutorial, 'tutorial', 1000),
    current: cleanCurrent(doc.current),
    daily: cleanDaily(doc.daily),
    dailyRun: cleanCurrent(doc.dailyRun, 'dailyRun'),
  };
}

const isPhoto = (doc) => doc.current?.image === 'photo';

/**
 * Merges an incoming document into the stored one (or null).
 * Both must already be normalised. Returns the document to store and send back.
 *
 * An incoming photo puzzle is never stored, and it does not erase the stored puzzle either:
 * `current` stays whatever the server had (null if nothing). Another device's resumable puzzle
 * survives this way. The photo device keeps its own puzzle locally (sync.ts push()).
 */
export function mergeProgress(stored, incoming, now = Date.now()) {
  const inc = { ...incoming, updatedAt: Math.min(incoming.updatedAt, now) };
  if (isPhoto(inc)) inc.current = stored && !isPhoto(stored) ? stored.current : null;
  if (!stored) return { ...inc, daily: pruneDaily(inc.daily) };
  const s = isPhoto(stored) ? { ...stored, current: null } : stored;
  const newer = inc.updatedAt >= s.updatedAt ? inc : s;

  return {
    v: 1,
    updatedAt: Math.max(s.updatedAt, inc.updatedAt),
    unlocked: Math.max(s.unlocked, inc.unlocked),
    size: newer.size,
    solved: Math.max(s.solved, inc.solved),
    bests: minMerge(s.bests, inc.bests),
    settings: newer.settings,
    tutorial: Math.max(s.tutorial, inc.tutorial),
    current: newer.current,
    // Documents stored before these fields existed have no daily/dailyRun.
    daily: pruneDaily(minMerge(s.daily ?? {}, inc.daily)),
    dailyRun: newer.dailyRun ?? null,
  };
}
