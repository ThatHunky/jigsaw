// Dynamic colour: the interface takes its scheme from the picture on the table, in the
// player's choice of dark (default), light or the system's setting. The colour code
// (palette.ts) loads lazily after first paint; until then, and if it ever fails, the
// fallback scheme baked into style.css for that mode stays. Nothing leaves the device:
// the picture is sampled from the bitmap already in memory.
//
// The mode lives on this device only (localStorage, not the synced progress). The
// public/theme-init.js script applies it before first paint; this module keeps it.

export type ThemeMode = 'dark' | 'light' | 'system';
type Roles = Record<string, string>;

const KEY = 'jigsaw.theme';
const cache = new Map<string, Roles>();
/** Source colour per picture key (not for 'photo'). */
const sources = new Map<string, number>();
let lib: Promise<typeof import('./palette')> | null = null;
let gen = 0;
/** The last picture themed from, to re-theme when the mode flips. */
let last: { key: string; source: number } | null = null;
const listeners: ((light: boolean) => void)[] = [];
const prefersLight = matchMedia('(prefers-color-scheme: light)');

export function themeMode(): ThemeMode {
  try {
    const v = localStorage.getItem(KEY);
    if (v === 'light' || v === 'system') return v;
  } catch { /* storage blocked: default */ }
  return 'dark';
}
export const isLight = (m = themeMode()) => m === 'light' || (m === 'system' && prefersLight.matches);

/** Page-level switches for the resolved mode: CSS (data-theme), form controls and
 *  scrollbars (color-scheme), the browser bar (theme-color). */
function applyMode() {
  const light = isLight();
  const root = document.documentElement;
  root.dataset.theme = light ? 'light' : 'dark';
  root.style.colorScheme = light ? 'light' : 'dark';
  if (last) recolour(last.key, last.source);
  else syncBar();
  for (const f of listeners) f(light);
}
/** The browser bar follows the surface colour of the scheme just applied (not the computed
 *  value, which is mid-transition right after a change), else the mode's fallback surface. */
function syncBar(surface?: string) {
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', surface || (isLight() ? '#fcf8fe' : '#0e0c1d'));
}

export function setThemeMode(m: ThemeMode) {
  try {
    if (m === 'dark') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, m);
  } catch { /* storage blocked: this visit only */ }
  applyMode();
}
/** Called with the resolved mode now and on every change (the table shader follows it). */
export function onTheme(f: (light: boolean) => void) {
  listeners.push(f);
  f(isLight());
}
prefersLight.addEventListener('change', () => { if (themeMode() === 'system') applyMode(); });

/** A tiny copy of the picture, for picking its source colour. */
function sample(bmp: ImageBitmap): Uint8ClampedArray | null {
  const k = Math.min(1, 64 / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * k)), h = Math.max(1, Math.round(bmp.height * k));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d', { willReadFrequently: true });
  if (!g) return null;
  g.imageSmoothingQuality = 'high';
  g.drawImage(bmp, 0, 0, w, h);
  return g.getImageData(0, 0, w, h).data;
}

function apply(roles: Roles) {
  const s = document.documentElement.style;
  for (const [k, v] of Object.entries(roles)) s.setProperty(k, v);
  syncBar(roles['--md-sys-color-surface']);
}

/** Scheme for a known source colour in the current mode (cached per picture and mode). */
function recolour(key: string, source: number) {
  const g = ++gen;
  const light = isLight();
  const ck = `${light ? 'l' : 'd'}:${key}`;
  const hit = key !== 'photo' && cache.get(ck);
  if (hit) return apply(hit);
  lib ??= import('./palette');
  lib.then((p) => {
    const roles = p.schemeFor(source, !light);
    if (key !== 'photo') cache.set(ck, roles);
    if (g === gen) apply(roles);
  }).catch(() => { lib = null; });
}

/** Themes the interface from a picture. `key` caches the result (not for the player's own
 *  photo, which changes under the same key); later calls win over slower earlier ones. */
export function themeFrom(key: string, bmp: ImageBitmap) {
  const known = key !== 'photo' ? sources.get(key) : undefined;
  if (known !== undefined) {
    last = { key, source: known };
    return recolour(key, known);
  }
  const g = ++gen;
  // Off the critical path: after the frame that shows the new screen.
  setTimeout(() => {
    if (g !== gen) return;
    let px: Uint8ClampedArray | null = null;
    try { px = sample(bmp); } catch { return; } // a closed or tainted bitmap: keep the current scheme
    if (!px) return;
    const data = px;
    lib ??= import('./palette');
    lib.then((p) => {
      if (g !== gen) return;
      last = { key, source: p.sourceOf(data) };
      if (key !== 'photo') sources.set(key, last.source);
      recolour(key, last.source);
    }).catch(() => { lib = null; });
  }, 60);
}

/** Test hook (`?debug`): theme from a given source colour, e.g. 0xff808080. */
export async function themeFromArgb(argb: number) {
  last = { key: `argb:${argb}`, source: argb };
  recolour(last.key, argb);
  await lib;
  await new Promise((r) => setTimeout(r, 0));
}

applyMode();
