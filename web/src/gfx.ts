// Graphics tier for this device: guessed before the WebGL context exists (MSAA is fixed
// at creation), then refined by the frame-time ladder in main.ts and remembered.
//   0  software or very weak GPU: no MSAA, single-tap shadows, 1x pixels (less if still slow)
//   1  weak GPU: MSAA, smaller soft shadows, up to 1.5x pixels
//   2  everything else: full quality, up to 2x pixels

export type Tier = 0 | 1 | 2;

export interface Gfx {
  tier: Tier;
  /** Highest canvas pixel ratio to start with. */
  dpr: number;
  /** Set by `?q=0|1|2` (tests): the tier stays as given. */
  forced: boolean;
  /** Why this tier (debug overlay). */
  why: string;
}

const KEY = 'jigsaw.gfx';
const KEEP_MS = 14 * 86_400_000;
const START_DPR = [1, 1.5, 2] as const;

const SOFTWARE = /swiftshader|llvmpipe|softpipe|software|basic render|lavapipe/i;
/** GPUs that run the full scene poorly: early mobile parts and old integrated graphics. */
const WEAK = [
  /adreno[^0-9]{0,8}[1-4]\d\d\b/i,
  /mali-?(4|t)/i,
  /powervr.*sgx/i,
  /videocore|v3d/i,
  /intel.*(gma|hd graphics\s?(2|3|4)\d{3}\b|hd graphics(?!\s?\d)|bay ?trail|sandybridge|ivybridge|g4[15]|q4[35])/i,
];

/** The renderer name from a throwaway context, and whether the browser calls it slow. */
function probe(): { name: string; caveat: boolean } | null {
  try {
    const c = document.createElement('canvas');
    c.width = c.height = 1;
    let caveat = false;
    let gl = c.getContext('webgl2', { failIfMajorPerformanceCaveat: true });
    if (!gl) {
      caveat = true;
      gl = c.getContext('webgl2');
    }
    if (!gl) return null;
    const ext = /firefox/i.test(navigator.userAgent) ? null : gl.getExtension('WEBGL_debug_renderer_info');
    const name = String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? '');
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return { name, caveat };
  } catch {
    return null;
  }
}

function saved(): { tier: Tier; dpr?: number } | null {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    if (!s || ![0, 1, 2].includes(s.tier) || !(Date.now() - s.at < KEEP_MS)) return null;
    return { tier: s.tier, dpr: typeof s.dpr === 'number' && s.dpr >= 0.5 && s.dpr <= 2 ? s.dpr : undefined };
  } catch {
    return null;
  }
}

/** Remembers what the frame-time ladder settled on, so the next visit starts there. */
export function rememberGfx(tier: Tier, dpr: number) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ tier, dpr, at: Date.now() }));
  } catch { /* private mode: measured again next time */ }
}

export function detectGfx(): Gfx {
  const forced = new URLSearchParams(location.search).get('q');
  if (forced === '0' || forced === '1' || forced === '2') {
    const tier = Number(forced) as Tier;
    return { tier, dpr: START_DPR[tier], forced: true, why: 'forced' };
  }
  let tier: Tier = 2;
  let why = 'default';
  const p = probe();
  const nav = navigator as Navigator & { deviceMemory?: number };
  if (p && (p.caveat || SOFTWARE.test(p.name))) {
    tier = 0;
    why = 'software';
  } else if (p && WEAK.some((re) => re.test(p.name))) {
    tier = 1;
    why = 'weak gpu';
  } else if ((nav.deviceMemory ?? 8) <= 2) {
    tier = 1;
    why = 'small device';
  }
  let dpr: number = START_DPR[tier];
  const s = saved();
  if (s && s.tier <= tier) {
    if (s.tier < tier) dpr = START_DPR[s.tier];
    tier = s.tier;
    if (s.dpr !== undefined) dpr = Math.min(dpr, s.dpr);
    why += ', measured';
  }
  return { tier, dpr, forced: false, why };
}
