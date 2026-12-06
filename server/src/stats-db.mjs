// Anonymous play statistics: SQLite (node:sqlite) at DATA_DIR/stats.db, separate from sync.db.
//
// What a row holds is listed in the schema below. There is no user id, no IP, no timestamp
// finer than the UTC hour, and the device hash only links rows within one UTC day: it is an
// HMAC under a salt that is replaced at every UTC midnight (see daySalt()).

import { createHmac, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const utcDay = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);
export const utcHour = (now = Date.now()) => new Date(now).getUTCHours();

const SOLVE_COLS = ['day', 'hour', 'kind', 'daily_day', 'pieces', 'secs', 'combo', 'picture', 'hint', 'country', 'region', 'city', 'dev', 'platform', 'browser', 'tg', 'pwa', 'lang'];
const EVENT_COLS = ['day', 'hour', 'type', 'kind', 'pieces', 'secs', 'ft_avg', 'ft_p95', 'dpr', 'gpu', 'load_ms', 'safe', 'code', 'viewport', 'country', 'region', 'dev', 'platform', 'browser', 'tg', 'pwa', 'lang'];

export function openStatsDb(path) {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true, mode: 0o750 });
    closeSync(openSync(path, 'a', 0o600));
    for (const f of [path, `${path}-wal`, `${path}-shm`]) {
      try {
        chmodSync(f, 0o600);
      } catch {
        /* -wal/-shm may not exist yet */
      }
    }
  }
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    -- Freed pages are zeroed, so an old day's salt does not linger in the file.
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS solves (
      day       TEXT NOT NULL,      -- UTC date the server received it, YYYY-MM-DD
      hour      INTEGER NOT NULL,   -- UTC hour 0-23
      kind      TEXT NOT NULL,      -- 'daily' | 'free'
      daily_day TEXT,               -- the daily puzzle's date (player's local date); NULL for free play
      pieces    INTEGER NOT NULL,
      secs      INTEGER NOT NULL,
      combo     INTEGER NOT NULL,
      picture   TEXT,               -- pack/community picture id, 'photo', 'scene' or NULL
      hint      INTEGER NOT NULL,   -- picture hint was on
      country   TEXT,               -- ISO 3166-1 alpha-2
      region    TEXT,               -- ISO 3166-2, Ukraine only (UA-46 ...)
      city      TEXT,               -- English city name, Ukraine only
      dev       TEXT,               -- day-salted device hash (see daySalt); NULL if none sent
      platform  TEXT, browser TEXT, -- families derived from User-Agent (the header is not kept)
      tg        INTEGER, pwa INTEGER, lang TEXT
    );
    CREATE INDEX IF NOT EXISTS solves_day ON solves(day);
    CREATE INDEX IF NOT EXISTS solves_daily ON solves(daily_day) WHERE daily_day IS NOT NULL;
    -- One recorded solve per device per daily puzzle (replays are dropped).
    CREATE UNIQUE INDEX IF NOT EXISTS solves_daily_dev ON solves(daily_day, dev) WHERE kind = 'daily' AND dev IS NOT NULL;
    CREATE TABLE IF NOT EXISTS events (
      day TEXT NOT NULL, hour INTEGER NOT NULL,
      type     TEXT NOT NULL,       -- open | start | abandon | perf | error
      kind     TEXT, pieces INTEGER, secs INTEGER,
      ft_avg   REAL, ft_p95 REAL, dpr REAL, gpu TEXT, load_ms INTEGER, safe INTEGER,
      code     TEXT, viewport TEXT,
      country  TEXT, region TEXT, dev TEXT,
      platform TEXT, browser TEXT, tg INTEGER, pwa INTEGER, lang TEXT
    );
    CREATE INDEX IF NOT EXISTS events_day ON events(day, type);
    -- At most one row: today's salt. Replaced at UTC midnight.
    CREATE TABLE IF NOT EXISTS salt (day TEXT PRIMARY KEY, value BLOB NOT NULL);
  `);

  const insert = (table, cols) => db.prepare(`INSERT OR IGNORE INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`);
  const q = {
    addSolve: insert('solves', SOLVE_COLS),
    addEvent: insert('events', EVENT_COLS),
    getSalt: db.prepare('SELECT day, value FROM salt LIMIT 1'),
    clearSalt: db.prepare('DELETE FROM salt'),
    putSalt: db.prepare('INSERT INTO salt (day, value) VALUES (?, ?)'),
    pruneEvents: db.prepare('DELETE FROM events WHERE day < ?'),
    pruneSolves: db.prepare('DELETE FROM solves WHERE day < ?'),
  };
  const row = (cols, o) => cols.map((c) => (typeof o[c] === 'boolean' ? Number(o[c]) : (o[c] ?? null)));

  let salt = null; // { day, key }

  /** Today's salt; a new random one after UTC midnight. The old one is deleted, not kept. */
  function daySalt(now = Date.now()) {
    const day = utcDay(now);
    if (salt?.day === day) return salt.key;
    const stored = q.getSalt.get();
    if (stored?.day === day) {
      salt = { day, key: Buffer.from(stored.value) };
      return salt.key;
    }
    const key = randomBytes(32);
    db.exec('BEGIN IMMEDIATE');
    try {
      q.clearSalt.run();
      q.putSalt.run(day, key);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    // Move the change into the main file (zeroing the old page) and empty the WAL.
    if (path !== ':memory:') db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    salt = { day, key };
    return key;
  }

  return {
    db,
    close: () => db.close(),
    daySalt,
    /** 16 hex chars of HMAC-SHA256(today's salt, device id). */
    deviceHash(device, now = Date.now()) {
      return createHmac('sha256', daySalt(now)).update(device).digest('hex').slice(0, 16);
    },
    /** Returns true if stored (false: a repeat daily solve from the same device). */
    addSolve(s) {
      return q.addSolve.run(...row(SOLVE_COLS, s)).changes > 0;
    },
    addEvent(e) {
      q.addEvent.run(...row(EVENT_COLS, e));
    },
    /** Deletes events (and, if solveDays > 0, solves) from before the cut-off. */
    prune({ eventDays, solveDays = 0 }, now = Date.now()) {
      const cut = (d) => utcDay(now - d * 86400_000);
      const ev = eventDays > 0 ? Number(q.pruneEvents.run(cut(eventDays)).changes) : 0;
      const so = solveDays > 0 ? Number(q.pruneSolves.run(cut(solveDays)).changes) : 0;
      return { events: ev, solves: so };
    },
    all: (sql, ...params) => db.prepare(sql).all(...params),
    get: (sql, ...params) => db.prepare(sql).get(...params),
  };
}
