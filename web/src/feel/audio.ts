// Every sound is synthesised once into an AudioBuffer at the first touch:
// no audio files to download, zero-latency playback afterwards.

let ctx: AudioContext | null = null;
let master: GainNode | null = null;
let enabled = true;
const buf: Record<string, AudioBuffer> = {};

// Major pentatonic: each snap in a combo climbs one step.
const SCALE = [0, 2, 4, 7, 9, 12, 14, 16, 19, 21, 24, 26, 28];

export function setSound(on: boolean) {
  enabled = on;
  if (master && ctx) master.gain.setTargetAtTime(on ? 0.9 : 0, ctx.currentTime, 0.02);
}

/** The context needs a fresh start: resume() was refused, or it claims to run while its clock
 *  stands still (Chrome on Android can come back from the background like that, silent). */
let stale = false;
let lifecycle = false;

function open() {
  // Respect the iPhone silent switch and let the player's music keep playing.
  const nav = navigator as Navigator & { audioSession?: { type: string } };
  if (nav.audioSession) nav.audioSession.type = 'ambient';
  const c = new AudioContext({ latencyHint: 'interactive' });
  const comp = c.createDynamicsCompressor();
  comp.threshold.value = -14;
  comp.ratio.value = 4;
  master = c.createGain();
  master.gain.value = enabled ? 0.9 : 0;
  master.connect(comp).connect(c.destination);
  // Buffers are not tied to a context: a replacement reuses them.
  if (!buf.tock) build(c);
  ctx = c;
  stale = false;
}

/** Call from a user gesture. Safe to call repeatedly. */
export function unlockAudio() {
  if (ctx && stale) {
    void ctx.close().catch(() => {});
    ctx = null;
  }
  if (!ctx) open();
  if (!lifecycle) watchLifecycle();
  const c = ctx!;
  // 'interrupted' is Safari's state after a call, Siri or the app going to the background.
  if (c.state !== 'running' && !document.hidden) {
    c.resume().then(
      () => { if ((c.state as string) !== 'running') stale = true; },
      () => { stale = true; },
    );
  }
}

/**
 * Leaving the browser can leave the context suspended, interrupted or silently dead, and a
 * touch pointerdown (all the board listens to) does not count as a gesture that may wake it.
 * So: let it rest while hidden; on return, retry on the next real activation (pointerup,
 * touchend, click, key) and, if it still will not run, replace it.
 */
function watchLifecycle() {
  lifecycle = true;
  document.addEventListener('visibilitychange', () => {
    const c = ctx;
    if (!c) return;
    if (document.hidden) {
      if (c.state === 'running') void c.suspend().catch(() => {});
      return;
    }
    // Try at once (desktop allows it), then check that the clock really moves.
    if (c.state !== 'running') void c.resume().catch(() => {});
    const t0 = c.currentTime;
    setTimeout(() => {
      if (ctx === c && !document.hidden && (c.state !== 'running' || c.currentTime === t0)) stale = true;
    }, 600);
  });
  const wake = () => {
    if (ctx && !document.hidden && (stale || ctx.state !== 'running')) unlockAudio();
  };
  for (const type of ['pointerup', 'touchend', 'click', 'keydown']) {
    addEventListener(type, wake, { capture: true, passive: true });
  }
}

/** Debug/test hook. */
export const audioState = () => ({ state: ctx?.state ?? 'none', time: ctx?.currentTime ?? 0, stale });

function make(c: AudioContext, dur: number, fn: (t: number, i: number) => number) {
  const n = Math.floor(c.sampleRate * dur);
  const b = c.createBuffer(1, n, c.sampleRate);
  const d = b.getChannelData(0);
  for (let i = 0; i < n; i++) d[i] = fn(i / c.sampleRate, i);
  return b;
}

function build(c: AudioContext) {
  const sr = c.sampleRate;
  const TAU = Math.PI * 2;
  let seed = 1;
  const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;

  // Pluck at C5; other notes come from playbackRate.
  const f0 = 523.25;
  buf.pluck = make(c, 0.7, (t) => {
    const env = Math.exp(-t * 7) * (1 - Math.exp(-t * 900));
    return (Math.sin(TAU * f0 * t) + 0.35 * Math.sin(TAU * 2 * f0 * t) * Math.exp(-t * 10) +
      0.12 * Math.sin(TAU * 3 * f0 * t) * Math.exp(-t * 16)) * env * 0.42;
  });

  // Pickup: a soft wooden "tock".
  let ph = 0;
  buf.tock = make(c, 0.09, (t) => {
    const f = 380 + 520 * Math.exp(-t * 60);
    ph += TAU * f / sr;
    return (Math.sin(ph) * Math.exp(-t * 55) + noise() * Math.exp(-t * 400) * 0.25) * 0.5;
  });

  // Latch click when a piece clicks into place.
  let prev = 0;
  buf.click = make(c, 0.05, (t) => {
    const n = noise() * Math.exp(-t * 520);
    const hp = n - prev;
    prev = n;
    return hp * 0.45 + Math.sin(TAU * 2400 * t) * Math.exp(-t * 300) * 0.15;
  });

  // Landing thud: low body, quick pitch drop, a little dust.
  ph = 0;
  let lp = 0;
  buf.thud = make(c, 0.22, (t) => {
    const f = 55 + 120 * Math.exp(-t * 22);
    ph += TAU * f / sr;
    lp += (noise() - lp) * 0.08;
    return (Math.sin(ph) * Math.exp(-t * 18) * 0.9 + lp * Math.exp(-t * 40) * 1.2) * 0.75;
  });

  // Magnet: a tiny high tick.
  buf.tick = make(c, 0.025, (t) => Math.sin(TAU * 3200 * t) * Math.exp(-t * 260) * 0.18);

  // Throw whoosh: filtered noise swell.
  lp = 0;
  const wd = 0.28;
  buf.whoosh = make(c, wd, (t) => {
    const k = 0.02 + 0.12 * Math.sin(Math.PI * t / wd);
    lp += (noise() - lp) * k;
    return lp * Math.pow(Math.sin(Math.PI * t / wd), 2) * 0.9;
  });

  // Completion shimmer: a bed of high partials.
  buf.shimmer = make(c, 2.2, (t) => {
    const env = (1 - Math.exp(-t * 6)) * Math.exp(-t * 1.6);
    let s = 0;
    for (const [f, a] of [[1046.5, 1], [1318.5, 0.7], [1568, 0.6], [2093, 0.4], [2637, 0.25]] as const) {
      s += Math.sin(TAU * f * t + Math.sin(TAU * 5 * t) * 0.6) * a;
    }
    return s * env * 0.09;
  });
}

function play(name: string, opts: { rate?: number; gain?: number; at?: number } = {}) {
  if (!ctx || !master || !enabled || !buf[name]) return;
  const src = ctx.createBufferSource();
  src.buffer = buf[name];
  src.playbackRate.value = opts.rate ?? 1;
  const g = ctx.createGain();
  g.gain.value = opts.gain ?? 1;
  src.connect(g).connect(master);
  src.start(ctx.currentTime + (opts.at ?? 0));
}

const note = (step: number) => Math.pow(2, SCALE[Math.min(step, SCALE.length - 1)] / 12);

export const sfx = {
  pickup() {
    play('tock', { rate: 0.95 + Math.random() * 0.1, gain: 0.8 });
  },
  magnet() {
    play('tick', { gain: 0.6 });
  },
  snap(combo: number) {
    play('click', { gain: 0.9 });
    const step = Math.max(0, combo - 1);
    play('pluck', { rate: note(step) * 0.5, gain: 0.55 });
    if (combo >= 3) play('pluck', { rate: note(step + 2) * 0.5, gain: 0.3, at: 0.06 });
  },
  impact(strength: number, size: number) {
    const big = Math.min(1, size / 8);
    play('thud', { rate: 1.05 - big * 0.25 + Math.random() * 0.06, gain: 0.35 + strength * 0.65 });
  },
  whoosh(speed: number) {
    play('whoosh', { rate: 0.8 + speed * 0.5, gain: Math.min(0.7, speed) });
  },
  edge() {
    [0, 2, 4].forEach((s, i) => play('pluck', { rate: note(s), gain: 0.4, at: i * 0.09 }));
  },
  complete() {
    [0, 2, 4, 5, 7, 9].forEach((s, i) => play('pluck', { rate: note(s) * 0.5, gain: 0.45, at: i * 0.085 }));
    play('shimmer', { at: 0.35 });
  },
  ui() {
    play('tock', { rate: 1.6, gain: 0.4 });
  },
  /** The preview shatters into the real puzzle. */
  burst() {
    play('thud', { rate: 0.8, gain: 0.7 });
    play('whoosh', { rate: 1.3, gain: 0.6, at: 0.03 });
    for (let i = 0; i < 6; i++) play('click', { rate: 0.8 + Math.random() * 0.6, gain: 0.35, at: 0.05 + i * 0.035 });
  },
};
