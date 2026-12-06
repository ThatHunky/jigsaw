// Dynamic colour: the interface takes its scheme from the picture on the table. The colour
// code (palette.ts) loads lazily after first paint; until then, and if it ever fails, the
// fallback scheme baked into style.css stays. Nothing leaves the device: the picture is
// sampled from the bitmap already in memory.

type Roles = Record<string, string>;
const cache = new Map<string, Roles>();
let lib: Promise<typeof import('./palette')> | null = null;
let gen = 0;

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
}

/** Themes the interface from a picture. `key` caches the result (not for the player's own
 *  photo, which changes under the same key); later calls win over slower earlier ones. */
export function themeFrom(key: string, bmp: ImageBitmap) {
  const g = ++gen;
  const hit = cache.get(key);
  if (hit) return apply(hit);
  // Off the critical path: after the frame that shows the new screen.
  setTimeout(() => {
    if (g !== gen) return;
    let px: Uint8ClampedArray | null = null;
    try { px = sample(bmp); } catch { return; } // a closed or tainted bitmap: keep the current scheme
    if (!px) return;
    const data = px;
    lib ??= import('./palette');
    lib.then((p) => {
      const roles = p.schemeFor(p.sourceOf(data));
      if (key !== 'photo') cache.set(key, roles);
      if (g === gen) apply(roles);
    }).catch(() => { lib = null; });
  }, 60);
}

/** Test hook (`?debug`): theme from a given source colour, e.g. 0xff808080. */
export async function themeFromArgb(argb: number) {
  gen++;
  lib ??= import('./palette');
  const p = await lib;
  apply(p.schemeFor(argb));
}
