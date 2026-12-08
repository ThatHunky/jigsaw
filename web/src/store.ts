// Progress kept on this device (no login needed). The same document is what
// Telegram sync pushes and pulls, so its shape is shared with the server.

export type Current = {
  pieces: number;
  seed: number;
  /** "scene:<n>" generated picture, "pack:<id>" pack picture, "daily:<YYYY-MM-DD>" that day's
   *  daily puzzle, "photo" the player's own. */
  image: string;
  /** Float32 engine snapshot, base64. */
  state: string;
  elapsed: number;
};

export type Progress = {
  v: 1;
  updatedAt: number;
  /** Highest index into SIZES solved through (kept for older builds; nothing is locked now). */
  unlocked: number;
  /** Selected index into SIZES. */
  size: number;
  solved: number;
  /** Best time in seconds per chosen size (SIZES value; older builds keyed by the cut count). */
  bests: Record<string, number>;
  settings: {
    sound: boolean;
    haptics: boolean;
    lang?: string;
    /** Picture hint (faint picture on the board) in free play; undefined = off. */
    ghost?: boolean;
    /** Picture hint in the daily puzzle, kept apart so free play never makes the daily easier;
     *  undefined = off. */
    ghostDaily?: boolean;
    /** Moving background; undefined = on (still forced off by reduced motion). */
    bg?: boolean;
    /** Anonymous stats (server README "Stats"); undefined = on. */
    stats?: boolean;
    /** The "turn on the picture hint" tip has been shown once. */
    hintTip?: boolean;
  };
  /** Tutorial tips already shown (0 = none). */
  tutorial: number;
  current: Current | null;
  /** Daily puzzles solved: local date "YYYY-MM-DD" -> seconds. The streak is derived from it,
   *  so two devices merge by union (lower time wins). */
  daily: Record<string, number>;
  /** Today's daily puzzle in progress (kept apart from `current`). */
  dailyRun: Current | null;
};

export const SIZES = [24, 35, 48, 70, 100, 150, 216, 300, 400, 500];

const KEY = 'jigsaw.progress.v1';
const PHOTO_KEY = 'jigsaw.photo.v1';

function fresh(): Progress {
  // Carry over settings from the first public build.
  let old: { level?: number; sound?: boolean; haptics?: boolean } = {};
  try {
    old = JSON.parse(localStorage.getItem('jigsaw.settings') ?? '{}') ?? {};
  } catch {
    /* corrupt legacy entry: defaults */
  }
  return {
    v: 1,
    updatedAt: Date.now(),
    unlocked: Math.min(old.level ?? 0, SIZES.length - 1),
    size: Math.min(old.level ?? 0, SIZES.length - 1),
    solved: 0,
    bests: {},
    settings: { sound: old.sound ?? true, haptics: old.haptics ?? true },
    tutorial: 0,
    current: null,
    daily: {},
    dailyRun: null,
  };
}

export function loadProgress(): Progress {
  try {
    const p = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    if (p && p.v === 1) return { ...fresh(), ...p, settings: { ...fresh().settings, ...p.settings } };
  } catch {
    /* corrupt entry: start over */
  }
  return fresh();
}

export function saveProgress(p: Progress) {
  p.updatedAt = Date.now();
  try {
    localStorage.setItem(KEY, JSON.stringify(p));
  } catch {
    /* storage full or blocked: progress stays in memory */
  }
}

/** Pieces already on the board in a saved snapshot ([1, n, elapsed, combo, group per piece...]). */
export function savedPlaced(c: Current): [number, number] | null {
  const s = decodeState(c.state);
  if (!s || s.length < 4) return null;
  const n = s[1];
  if (!Number.isInteger(n) || n < 1 || n > s.length - 4) return null;
  let placed = 0;
  for (let i = 0; i < n; i++) if (s[4 + i] === 0) placed++;
  return [placed, n];
}

export function encodeState(f: Float32Array): string {
  const b = new Uint8Array(f.buffer, f.byteOffset, f.byteLength);
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

export function decodeState(s: string): Float32Array | null {
  try {
    const bin = atob(s);
    const b = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i);
    return new Float32Array(b.buffer);
  } catch {
    return null;
  }
}

/** The player's own photo, kept on this device only (IndexedDB). */
function db(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open('jigsaw', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('blobs');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

/** Stores the already-downscaled picture (JPEG), not the camera original. */
export async function savePhoto(blob: Blob) {
  const d = await db();
  await new Promise<void>((res, rej) => {
    const tx = d.transaction('blobs', 'readwrite');
    tx.objectStore('blobs').put(blob, PHOTO_KEY);
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error);
  });
}

export async function loadPhoto(): Promise<Blob | null> {
  try {
    const d = await db();
    return await new Promise((res) => {
      const r = d.transaction('blobs').objectStore('blobs').get(PHOTO_KEY);
      r.onsuccess = () => res((r.result as Blob) ?? null);
      r.onerror = () => res(null);
    });
  } catch {
    return null;
  }
}

export function persistStorage() {
  void navigator.storage?.persist?.();
}
