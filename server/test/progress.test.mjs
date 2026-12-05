// Merge rules for PUT /api/progress.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { DAILY_KEEP, mergeProgress, normalizeProgress, ProgressError } from '../src/progress.mjs';

const NOW = 1_765_000_000_000;
const doc = (over = {}) =>
  normalizeProgress({
    v: 1,
    updatedAt: NOW - 60_000,
    unlocked: 2,
    size: 1,
    solved: 5,
    bests: { 24: 74.2 },
    settings: { sound: true, haptics: true, lang: 'uk' },
    tutorial: 3,
    current: null,
    ...over,
  });
const cur = (image, seed = 1) => ({ pieces: 35, seed, image, state: 'AAAAAA==', elapsed: 12.3 });

describe('mergeProgress', () => {
  test('first PUT stores the incoming doc', () => {
    assert.deepEqual(mergeProgress(null, doc(), NOW), doc());
  });

  test('max of unlocked, solved and tutorial, whichever side is newer', () => {
    const stored = doc({ unlocked: 4, solved: 3, tutorial: 1, updatedAt: NOW - 1000 });
    const incoming = doc({ unlocked: 2, solved: 9, tutorial: 3, updatedAt: NOW - 5000 });
    const m = mergeProgress(stored, incoming, NOW);
    assert.equal(m.unlocked, 4);
    assert.equal(m.solved, 9);
    assert.equal(m.tutorial, 3);
  });

  test('bests: per-size minimum, union of sizes', () => {
    const m = mergeProgress(doc({ bests: { 24: 70, 35: 200 } }), doc({ bests: { 24: 74.2, 48: 300, 35: 150.5 } }), NOW);
    assert.deepEqual(m.bests, { 24: 70, 35: 150.5, 48: 300 });
  });

  test('settings, current and size come from the newer copy', () => {
    const older = doc({ updatedAt: NOW - 10_000, size: 0, settings: { sound: false, haptics: true }, current: cur('scene:1') });
    const newer = doc({ updatedAt: NOW - 1_000, size: 3, settings: { sound: true, haptics: false, lang: 'en' }, current: cur('pack:abc', 2) });

    const a = mergeProgress(older, newer, NOW); // incoming newer
    assert.deepEqual([a.size, a.settings, a.current], [3, newer.settings, newer.current]);
    assert.equal(a.updatedAt, newer.updatedAt);

    const b = mergeProgress(newer, older, NOW); // stored newer: an old device must not roll it back
    assert.deepEqual([b.size, b.settings, b.current], [3, newer.settings, newer.current]);
    assert.equal(b.updatedAt, newer.updatedAt);
  });

  test('a tie on updatedAt goes to the incoming copy', () => {
    const m = mergeProgress(doc({ current: cur('scene:1') }), doc({ current: cur('scene:2') }), NOW);
    assert.equal(m.current.image, 'scene:2');
  });

  test('current with image "photo" is never stored and does not erase the stored puzzle', () => {
    const m = mergeProgress(
      doc({ updatedAt: NOW - 9000, current: cur('scene:1'), settings: { sound: true } }),
      doc({ updatedAt: NOW - 1000, current: cur('photo'), settings: { sound: false } }),
      NOW,
    );
    assert.equal(m.current.image, 'scene:1'); // the other device's puzzle survives
    assert.deepEqual(m.settings, { sound: false }); // the rest of the newer copy still wins
    assert.equal(mergeProgress(null, doc({ current: cur('photo') }), NOW).current, null);
    assert.equal(JSON.stringify(mergeProgress(doc(), doc({ current: cur('photo') }), NOW)).includes('photo'), false);
    // ...and an older incoming photo puzzle leaves the stored current alone.
    const keep = mergeProgress(doc({ current: cur('scene:1') }), doc({ updatedAt: NOW - 90_000, current: cur('photo') }), NOW);
    assert.equal(keep.current.image, 'scene:1');
  });

  test('updatedAt 0 (first sync from a newly logged-in device) defers to the account copy', () => {
    const account = doc({ updatedAt: NOW - 86400_000, size: 4, settings: { sound: false, lang: 'en' }, current: cur('scene:9') });
    const device = doc({ updatedAt: 0, size: 0, solved: 20, bests: { 24: 50 }, settings: { sound: true }, current: null });
    const m = mergeProgress(account, device, NOW);
    assert.deepEqual([m.size, m.settings, m.current?.image, m.updatedAt], [4, account.settings, 'scene:9', account.updatedAt]);
    assert.deepEqual([m.solved, m.bests[24]], [20, 50]); // counters and bests still merge
  });

  test('daily: union of dates, lower time on a clash', () => {
    const m = mergeProgress(
      doc({ updatedAt: NOW - 1000, daily: { '2026-12-01': 90, '2026-12-02': 120 } }),
      doc({ updatedAt: NOW - 9000, daily: { '2026-12-02': 100, '2026-12-03': 80 } }),
      NOW,
    );
    assert.deepEqual(m.daily, { '2026-12-01': 90, '2026-12-02': 100, '2026-12-03': 80 });
    // An older device with no dailies never shrinks the history (the streak is derived from it).
    assert.deepEqual(mergeProgress(m, doc({ updatedAt: NOW, daily: {} }), NOW).daily, m.daily);
  });

  test('daily: merged history is pruned to the newest dates, so the next PUT still validates', () => {
    const dates = (from, n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [new Date(Date.UTC(2024, 0, 1 + from + i)).toISOString().slice(0, 10), 60]));
    const m = mergeProgress(doc({ daily: dates(0, 400) }), doc({ daily: dates(300, 400) }), NOW); // 700 distinct dates
    const keys = Object.keys(m.daily).sort();
    assert.equal(keys.length, DAILY_KEEP);
    assert.equal(keys.at(-1), Object.keys(dates(300, 400)).at(-1)); // newest kept
    assert.equal(normalizeProgress(m).daily['2024-01-01'], undefined);
    assert.doesNotThrow(() => normalizeProgress(m));
  });

  test('dailyRun comes from the newer copy, like current', () => {
    const run = (date, state) => ({ pieces: 48, seed: 7, image: `daily:${date}`, state, elapsed: 30 });
    const older = doc({ updatedAt: NOW - 10_000, dailyRun: run('2026-12-05', 'AAAA') });
    const newer = doc({ updatedAt: NOW - 1_000, dailyRun: null });
    assert.equal(mergeProgress(older, newer, NOW).dailyRun, null);
    assert.equal(mergeProgress(newer, older, NOW).dailyRun, null);
    assert.deepEqual(mergeProgress(newer, doc({ updatedAt: NOW, dailyRun: run('2026-12-05', 'BBBB') }), NOW).dailyRun.state, 'BBBB');
  });

  test('a document stored before daily/dailyRun existed merges cleanly', () => {
    const legacy = { ...doc({ updatedAt: NOW - 1000 }) };
    delete legacy.daily;
    delete legacy.dailyRun;
    const m = mergeProgress(legacy, doc({ updatedAt: NOW - 9000, daily: { '2026-12-05': 50 } }), NOW);
    assert.deepEqual([m.daily, m.dailyRun], [{ '2026-12-05': 50 }, null]);
  });

  test('a device clock in the future is clamped to the server clock', () => {
    const future = doc({ updatedAt: NOW + 365 * 86400_000, settings: { sound: false } });
    const m = mergeProgress(null, future, NOW);
    assert.equal(m.updatedAt, NOW);
    // A later honest edit still wins.
    const later = doc({ updatedAt: NOW + 1000, settings: { sound: true } });
    assert.deepEqual(mergeProgress(m, later, NOW + 2000).settings, { sound: true });
  });
});

describe('normalizeProgress', () => {
  test('accepts daily history and a daily run', () => {
    const d = normalizeProgress({ v: 1, updatedAt: 1, daily: { '2026-12-05': 74.5 }, dailyRun: cur('daily:2026-12-05') });
    assert.deepEqual([d.daily, d.dailyRun.image], [{ '2026-12-05': 74.5 }, 'daily:2026-12-05']);
    try {
      normalizeProgress({ v: 1, updatedAt: 1, dailyRun: { ...cur('daily:x'), pieces: 0 } });
    } catch (e) {
      assert.equal(e.field, 'dailyRun.pieces');
    }
  });

  test('fills missing optional fields and drops unknown ones', () => {
    assert.deepEqual(normalizeProgress({ v: 1, updatedAt: 5, junk: 1 }), {
      v: 1, updatedAt: 5, unlocked: 0, size: 0, solved: 0, bests: {}, settings: {}, tutorial: 0, current: null, daily: {}, dailyRun: null,
    });
  });

  test('rejects bad shapes', () => {
    const bad = [
      null, [], { v: 2, updatedAt: 1 }, { v: 1 }, { v: 1, updatedAt: 'x' },
      { v: 1, updatedAt: 1, unlocked: -1 }, { v: 1, updatedAt: 1, solved: 1.5 },
      { v: 1, updatedAt: 1, bests: { abc: 1 } }, { v: 1, updatedAt: 1, bests: { 24: -3 } },
      { v: 1, updatedAt: 1, settings: { sound: { a: 1 } } }, { v: 1, updatedAt: 1, settings: { ['__proto__']: true } },
      { v: 1, updatedAt: 1, current: { ...cur('scene:1'), state: 'not base64!' } },
      { v: 1, updatedAt: 1, current: { ...cur('scene:1'), image: '<script>' } },
      { v: 1, updatedAt: 1, current: { ...cur('scene:1'), pieces: 0 } },
      { v: 1, updatedAt: 1, daily: { '2026-1-5': 10 } }, { v: 1, updatedAt: 1, daily: { '2026-12-05': 0 } },
      { v: 1, updatedAt: 1, daily: { '2026-12-05': 1e8 } }, { v: 1, updatedAt: 1, daily: [] },
      { v: 1, updatedAt: 1, dailyRun: { ...cur('daily:2026-12-05'), state: '!!' } },
    ];
    for (const b of bad) assert.throws(() => normalizeProgress(b), ProgressError, JSON.stringify(b));
  });
});
