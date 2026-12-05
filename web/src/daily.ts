// The daily puzzle: same picture, cut and size for everyone on a given local date.

const LAUNCH = Date.UTC(2026, 11, 5); // #1
const DAY = 86_400_000;

/** Local calendar date as "YYYY-MM-DD". */
export function dateKey(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const keyToUtc = (k: string) => {
  const [y, m, d] = k.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
};

export const dayNumber = (k: string) => Math.round((keyToUtc(k) - LAUNCH) / DAY) + 1;

const shift = (k: string, days: number) => {
  const d = new Date(keyToUtc(k) + days * DAY);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
};

/** Gentle on Monday, bigger towards the weekend. Index = getDay() (0 = Sunday). */
const WEEK = [70, 24, 35, 35, 48, 48, 70];
export const dailyPieces = (k: string) => WEEK[new Date(keyToUtc(k)).getUTCDay()];

/** FNV-1a of the date, as a positive 31-bit seed. */
export function dailySeed(k: string): number {
  let h = 0x811c9dc5;
  for (const ch of `jigsaw-daily-${k}`) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193);
  return (h >>> 1) || 1;
}

/** Days in a row ending today, or yesterday while today is still open. */
export function streak(solved: Record<string, number>, today = dateKey()): number {
  let k = today in solved ? today : shift(today, -1);
  let n = 0;
  while (k in solved) {
    n++;
    k = shift(k, -1);
  }
  return n;
}

/** Keeps the last ~400 days so the document stays small. */
export function pruneDaily(solved: Record<string, number>) {
  const keys = Object.keys(solved).sort();
  for (const k of keys.slice(0, Math.max(0, keys.length - 400))) delete solved[k];
}
