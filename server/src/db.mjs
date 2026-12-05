// SQLite (node:sqlite, built into Node 24) for Telegram users, sessions and progress.
// Lives at DATA_DIR/sync.db, outside data/community/ (which Caddy serves).

import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const sha256 = (s) => createHash('sha256').update(s).digest('hex');

export function openSyncDb(path) {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true, mode: 0o750 });
    // Session hashes live here. The service runs with UMask=0022 (Caddy must read community/),
    // so make the files owner-only ourselves. SQLite gives -wal/-shm the main file's mode.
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
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS users (
      id         INTEGER PRIMARY KEY,         -- Telegram user id
      name       TEXT NOT NULL,
      username   TEXT,
      photo      TEXT,
      created_at INTEGER NOT NULL,
      seen_at    INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,            -- sha256 of the cookie value; the raw token is never stored
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
    CREATE TABLE IF NOT EXISTS oauth_states (
      state      TEXT PRIMARY KEY,
      verifier   TEXT NOT NULL,
      return_to  TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS progress (
      user_id    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      doc        TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  const q = {
    upsertUser: db.prepare(`
      INSERT INTO users (id, name, username, photo, created_at, seen_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, username = excluded.username,
        photo = excluded.photo, seen_at = excluded.seen_at`),
    getUser: db.prepare('SELECT id, name, username, photo FROM users WHERE id = ?'),
    addSession: db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'),
    sessionUser: db.prepare(`
      SELECT u.id, u.name, u.username, u.photo FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ?`),
    delSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
    pruneSessions: db.prepare('DELETE FROM sessions WHERE expires_at <= ?'),
    addState: db.prepare('INSERT INTO oauth_states (state, verifier, return_to, expires_at) VALUES (?, ?, ?, ?)'),
    takeState: db.prepare('DELETE FROM oauth_states WHERE state = ? RETURNING verifier, return_to, expires_at'),
    pruneStates: db.prepare('DELETE FROM oauth_states WHERE expires_at <= ?'),
    countStates: db.prepare('SELECT count(*) AS n FROM oauth_states'),
    getProgress: db.prepare('SELECT doc FROM progress WHERE user_id = ?'),
    putProgress: db.prepare(`
      INSERT INTO progress (user_id, doc, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at`),
  };

  const rowToUser = (r) => r && { id: Number(r.id), name: r.name, ...(r.username ? { username: r.username } : {}), ...(r.photo ? { photo: r.photo } : {}) };

  return {
    db,
    close: () => db.close(),

    upsertUser(user, now = Date.now()) {
      q.upsertUser.run(user.id, user.name, user.username ?? null, user.photo ?? null, now, now);
    },

    /** Creates a session; returns the raw token for the cookie. */
    createSession(userId, ttlMs, now = Date.now()) {
      const token = randomBytes(32).toString('base64url');
      q.addSession.run(sha256(token), userId, now, now + ttlMs);
      return token;
    },
    sessionUser(token, now = Date.now()) {
      if (typeof token !== 'string' || !/^[\w-]{43}$/.test(token)) return null;
      return rowToUser(q.sessionUser.get(sha256(token), now)) ?? null;
    },
    deleteSession(token) {
      if (typeof token === 'string') q.delSession.run(sha256(token));
    },

    addOauthState(state, verifier, returnTo, ttlMs, now = Date.now()) {
      q.addState.run(state, verifier, returnTo, now + ttlMs);
    },
    /** Single use: the row is deleted whether or not it has expired. */
    takeOauthState(state, now = Date.now()) {
      const r = q.takeState.get(state);
      return r && r.expires_at > now ? { verifier: r.verifier, returnTo: r.return_to } : null;
    },
    countOauthStates: () => Number(q.countStates.get().n),

    prune(now = Date.now()) {
      q.pruneSessions.run(now);
      q.pruneStates.run(now);
    },

    getProgress(userId) {
      const r = q.getProgress.get(userId);
      return r ? JSON.parse(r.doc) : null;
    },

    /** Read-merge-write in one transaction. `merge(stored|null) -> doc`. */
    updateProgress(userId, merge) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const r = q.getProgress.get(userId);
        const doc = merge(r ? JSON.parse(r.doc) : null);
        q.putProgress.run(userId, JSON.stringify(doc), doc.updatedAt);
        db.exec('COMMIT');
        return doc;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
  };
}
