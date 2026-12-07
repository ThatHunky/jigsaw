// Anonymous play statistics (server/README.md, "Stats"): fire-and-forget posts to the same
// origin. Nothing here may throw, wait, retry or show an error; when the player has turned
// stats off, nothing at all is sent.

const DEVICE_KEY = 'jigsaw.device.v1';

let enabled = true;
let lang = 'en';
let deviceId: string | null = null;
const sentErrors = new Set<string>();

/** Telegram Mini App (its launch data in the fragment) or Telegram's in-app browser. Read at
 *  load, before anything else touches the fragment. */
const inTelegram =
  /tgWebApp/.test(location.hash) ||
  'TelegramWebviewProxy' in window ||
  /Telegram/i.test(navigator.userAgent);

export function configureStats(opts: { enabled: boolean; lang: string }) {
  enabled = opts.enabled;
  lang = opts.lang;
}

/** A random id made up once on this device; never derived from the device or account.
 *  Kept apart from the synced progress document. */
function device(): string {
  if (deviceId) return deviceId;
  try {
    const saved = localStorage.getItem(DEVICE_KEY);
    if (saved && /^[A-Za-z0-9_-]{16,64}$/.test(saved)) return (deviceId = saved);
  } catch { /* storage blocked: an id for this page load only */ }
  const b = crypto.getRandomValues(new Uint8Array(16));
  deviceId = btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  try { localStorage.setItem(DEVICE_KEY, deviceId); } catch { /* see above */ }
  return deviceId;
}

function client() {
  return {
    device: device(),
    lang,
    tg: inTelegram,
    pwa: matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true,
  };
}

function post(path: '/api/stats/solve' | '/api/stats/event', body: object) {
  if (!enabled) return;
  try {
    const s = JSON.stringify({ ...body, client: client() });
    try {
      if (navigator.sendBeacon?.(path, s)) return; // a string goes as text/plain
    } catch { /* fall through to fetch */ }
    fetch(path, { method: 'POST', body: s, keepalive: true, headers: { 'content-type': 'text/plain' } }).catch(() => {});
  } catch { /* never let stats break the game */ }
}

export type SolveStat = {
  kind: 'daily' | 'free';
  /** The nominal size (SIZES / the daily table), not the engine's grid count. */
  pieces: number;
  secs: number;
  combo: number;
  /** `pack:<id>`, `photo` or `scene`; never a file name or title. */
  picture: string;
  day?: string;
  hint: boolean;
};

export function statSolve(s: SolveStat) {
  post('/api/stats/solve', {
    kind: s.kind,
    pieces: s.pieces,
    secs: Math.round(s.secs),
    combo: Math.max(0, Math.min(s.pieces, Math.round(s.combo))),
    picture: s.picture,
    ...(s.kind === 'daily' && s.day ? { day: s.day } : {}),
    hint: s.hint,
  });
}

type EventStat =
  | { type: 'open'; vw: number; vh: number }
  | { type: 'start'; kind: 'daily' | 'free'; pieces: number }
  | { type: 'abandon'; kind: 'daily' | 'free'; pieces: number; secs: number }
  | { type: 'perf'; pieces: number; ftAvg: number; ftP95: number; dpr: number; loadMs?: number; renderer?: string; safe: boolean };

export function statEvent(e: EventStat) {
  post('/api/stats/event', e);
}

/** Fixed codes only (lower-case words joined by "-"); each sent once per page load. */
export type ErrorCode =
  | 'webgl-unsupported' | 'webgl-context-lost' | 'wasm-init-failed' | 'wasm-panic'
  | 'image-load-failed' | 'photo-decode-failed' | 'unhandled-error' | 'unhandled-rejection'
  // Pool submission refused or failed (the too-small check runs in the browser, so the server never sees it).
  | 'pool-too-small' | 'pool-failed';

export function statError(code: ErrorCode) {
  if (sentErrors.has(code)) return;
  sentErrors.add(code);
  post('/api/stats/event', { type: 'error', code });
}

/** Uncaught errors and rejections, reported by class only: no messages, stacks or URLs. */
export function watchErrors() {
  addEventListener('error', (e) => {
    // A Rust panic surfaces as a WebAssembly RuntimeError ("unreachable").
    statError(e.error instanceof WebAssembly.RuntimeError ? 'wasm-panic' : 'unhandled-error');
  });
  addEventListener('unhandledrejection', (e) => {
    statError(e.reason instanceof WebAssembly.RuntimeError ? 'wasm-panic' : 'unhandled-rejection');
  });
}

/** Frame times for one puzzle, sent once (`perf`) after ~20 s of play or at the solve. */
export class FrameSampler {
  private ms: number[] = [];
  private total = 0;
  sent = false;
  reset() {
    this.ms = [];
    this.total = 0;
    this.sent = false;
  }
  add(ms: number) {
    if (this.sent || ms <= 0 || ms > 1000 || this.ms.length > 4000) return;
    this.ms.push(ms);
    this.total += ms;
  }
  /** Play time sampled so far, ms. */
  get span() {
    return this.total;
  }
  /** [mean, p95] in ms, or null with too few frames to mean anything. */
  summary(): [number, number] | null {
    if (this.ms.length < 30) return null;
    const s = [...this.ms].sort((a, b) => a - b);
    const p95 = s[Math.min(s.length - 1, Math.floor(s.length * 0.95))];
    const r = (v: number) => Math.min(1000, Math.max(0.1, Math.round(v * 10) / 10));
    return [r(this.total / s.length), Math.min(2000, r(p95))];
  }
}

/** The GPU name from the game's own WebGL2 context (getContext returns the existing one). */
export function rendererName(canvas: HTMLCanvasElement): string | undefined {
  try {
    const gl = canvas.getContext('webgl2');
    if (!gl) return undefined;
    // Firefox already reports the real name as RENDERER and warns about the extension.
    const ext = /firefox/i.test(navigator.userAgent) ? null : gl.getExtension('WEBGL_debug_renderer_info');
    const name = gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER);
    return typeof name === 'string' ? name.slice(0, 200) : undefined;
  } catch {
    return undefined;
  }
}
