import init, { Game } from './wasm/jigsaw_core.js';
import { haptic, setHaptics } from './feel/haptics';
import { sfx, setSound, unlockAudio } from './feel/audio';
import { placeholderScene } from './placeholder';

// Event codes from core/src/sim.rs (`ev`).
const EV = { PICKUP: 1, DROP: 2, SNAP: 3, IMPACT: 4, MAGNET: 5, EDGE: 6, COMPLETE: 7, PROGRESS: 8 } as const;
const LADDER = [24, 35, 48, 70, 100, 150, 216];

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

type Settings = { sound: boolean; haptics: boolean; level: number };
const settings: Settings = { sound: true, haptics: true, level: 0, ...JSON.parse(localStorage.getItem('jigsaw.settings') ?? '{}') };
const save = () => localStorage.setItem('jigsaw.settings', JSON.stringify(settings));

const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

async function main() {
  await init();
  const canvas = $<HTMLCanvasElement>('c');
  let game: Game;
  try {
    game = new Game(canvas);
  } catch (e) {
    const err = $('err');
    err.hidden = false;
    err.textContent = 'This puzzle needs WebGL2, which this browser does not provide.';
    console.error(e);
    return;
  }

  // ---- sizing ---------------------------------------------------------
  // Resolution cap; lowered automatically if frames run long (see loop).
  let dprCap = 2;
  const dpr = () => Math.min(window.devicePixelRatio || 1, dprCap);
  const fit = () => {
    const w = canvas.clientWidth, h = canvas.clientHeight, d = dpr();
    canvas.width = Math.round(w * d);
    canvas.height = Math.round(h * d);
    game.resize(w, h, d);
  };
  new ResizeObserver(fit).observe(canvas);
  fit();

  // ---- puzzles --------------------------------------------------------
  let image: ImageBitmap | null = null;
  let pieces = LADDER[Math.min(settings.level, LADDER.length - 1)];
  let seed = (Math.random() * 2 ** 31) | 0;
  let sceneSeed = 7;

  const maxEdge = () => Math.min(2048, game.max_texture_size());

  async function fitBitmap(src: ImageBitmap | HTMLCanvasElement): Promise<ImageBitmap> {
    let { width: w, height: h } = src;
    // Keep aspect between 1:2 and 2:1, centre-cropped.
    let sx = 0, sy = 0;
    if (w / h > 2) { sx = (w - h * 2) / 2; w = h * 2; }
    if (h / w > 2) { sy = (h - w * 2) / 2; h = w * 2; }
    const k = Math.min(1, maxEdge() / Math.max(w, h));
    return createImageBitmap(src, sx, sy, w, h, {
      resizeWidth: Math.round(w * k),
      resizeHeight: Math.round(h * k),
      resizeQuality: 'high',
    });
  }

  function start() {
    if (!image) return;
    game.load(image, pieces, seed);
    $('card').hidden = true;
    $('combo').hidden = true;
    $('count').textContent = `0 / ${game.total()}`;
    $('bar').style.width = '0%';
    $('timer').textContent = '0:00';
  }

  async function newScene() {
    image = await fitBitmap(placeholderScene(sceneSeed++));
    seed = (Math.random() * 2 ** 31) | 0;
    start();
  }
  await newScene();

  // ---- feedback -------------------------------------------------------
  const fx = $('fx');
  function popup(x: number, y: number, text: string, cls = '') {
    const d = document.createElement('div');
    d.className = `pop ${cls}`;
    d.textContent = text;
    d.style.left = `${x}px`;
    d.style.top = `${y}px`;
    fx.append(d);
    d.addEventListener('animationend', () => d.remove());
  }
  function banner(text: string) {
    const b = $('banner');
    b.hidden = false;
    b.textContent = text;
    b.style.animation = 'none';
    void b.offsetWidth;
    b.style.animation = '';
  }
  const PRAISE: Record<number, string> = { 3: 'Nice!', 5: 'Great!', 7: 'On fire!', 10: 'Unstoppable!', 15: 'Legendary!' };

  function drain() {
    const ev = game.take_events();
    for (let i = 0; i < ev.length; i += 6) {
      const [t, a, b, c, x, y] = [ev[i], ev[i + 1], ev[i + 2], ev[i + 3], ev[i + 4], ev[i + 5]];
      switch (t) {
        case EV.PICKUP:
          sfx.pickup();
          haptic('pickup');
          $('hint').classList.add('gone');
          break;
        case EV.DROP:
          if (a > 1.5) sfx.whoosh(Math.min(a / 6, 1));
          break;
        case EV.MAGNET:
          sfx.magnet();
          haptic('magnet');
          break;
        case EV.SNAP: {
          const combo = a;
          sfx.snap(combo);
          haptic('snap');
          if (combo >= 2) {
            popup(x, y, `×${combo}`, combo >= 7 ? 'huge' : combo >= 4 ? 'big' : '');
            const praise = PRAISE[combo];
            if (praise) setTimeout(() => popup(x, y - 40, praise, 'small'), 160);
          } else if (c === 1) {
            popup(x, y, '✓', 'small');
          }
          if (b >= 8 && c === 0) haptic('merge');
          break;
        }
        case EV.IMPACT:
          sfx.impact(a, b);
          haptic('impact', a);
          break;
        case EV.EDGE:
          if (game.placed() < game.total()) {
            sfx.edge();
            haptic('edge');
            banner('Border complete');
          }
          break;
        case EV.PROGRESS:
          $('count').textContent = `${a} / ${b}`;
          $('bar').style.width = `${(100 * a) / b}%`;
          break;
        case EV.COMPLETE:
          sfx.complete();
          haptic('complete');
          setTimeout(() => showCard(a, b), 1900);
          break;
      }
    }
  }

  function showCard(secs: number, bestCombo: number) {
    $('sTime').textContent = fmt(secs);
    $('sCombo').textContent = `×${bestCombo}`;
    $('sPieces').textContent = String(game.total());
    const nextN = LADDER[Math.min(settings.level + 1, LADDER.length - 1)];
    $('next').textContent = `Next puzzle · ${nextN} pieces`;
    $('card').hidden = false;
    lastResult = { secs, bestCombo, n: game.total() };
  }
  let lastResult = { secs: 0, bestCombo: 0, n: 0 };

  // ---- input ----------------------------------------------------------
  const pos = (e: PointerEvent | WheelEvent) => {
    const r = canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top] as const;
  };
  canvas.addEventListener('pointerdown', (e) => {
    unlockAudio();
    canvas.setPointerCapture(e.pointerId);
    const [x, y] = pos(e);
    game.pointer_down(e.pointerId, x, y);
    drain();
    e.preventDefault();
  });
  canvas.addEventListener('pointermove', (e) => {
    const [x, y] = pos(e);
    game.pointer_move(e.pointerId, x, y);
  });
  const up = (e: PointerEvent) => {
    game.pointer_up(e.pointerId);
    drain();
  };
  canvas.addEventListener('pointerup', up);
  canvas.addEventListener('pointercancel', up);
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const [x, y] = pos(e);
    game.wheel(x, y, e.deltaY);
  }, { passive: false });
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  document.addEventListener('gesturestart', (e) => e.preventDefault());

  // ---- buttons --------------------------------------------------------
  const toggle = (id: string, key: 'sound' | 'haptics', apply: (on: boolean) => void) => {
    const b = $(id);
    const sync = () => b.setAttribute('aria-pressed', String(settings[key]));
    apply(settings[key]);
    sync();
    b.addEventListener('click', () => {
      unlockAudio();
      settings[key] = !settings[key];
      apply(settings[key]);
      sync();
      save();
      sfx.ui();
      haptic('ui');
    });
  };
  toggle('snd', 'sound', setSound);
  toggle('hap', 'haptics', setHaptics);

  const tap = (id: string, fn: () => void) => $(id).addEventListener('click', () => {
    unlockAudio();
    sfx.ui();
    haptic('ui');
    fn();
  });
  tap('new', () => void newScene());
  tap('photo', () => $<HTMLInputElement>('file').click());
  $<HTMLInputElement>('file').addEventListener('change', async (e) => {
    const f = (e.target as HTMLInputElement).files?.[0];
    if (!f) return;
    try {
      const raw = await createImageBitmap(f);
      image = await fitBitmap(raw);
      raw.close();
      seed = (Math.random() * 2 ** 31) | 0;
      start();
    } catch (err) {
      banner('Could not open that image');
      console.error(err);
    }
  });
  tap('next', () => {
    settings.level = Math.min(settings.level + 1, LADDER.length - 1);
    pieces = LADDER[settings.level];
    save();
    void newScene();
  });
  tap('again', () => {
    seed = (Math.random() * 2 ** 31) | 0;
    start();
  });
  tap('share', async () => {
    const text = `🧩 Jigsaw · ${lastResult.n} pieces · ${fmt(lastResult.secs)} · best combo ×${lastResult.bestCombo}`;
    try {
      if (navigator.share) await navigator.share({ text, url: location.origin });
      else {
        await navigator.clipboard.writeText(`${text}\n${location.origin}`);
        banner('Copied to clipboard');
      }
    } catch { /* share sheet dismissed */ }
  });

  // ---- loop -----------------------------------------------------------
  const debug = new URLSearchParams(location.search).has('debug');
  const dbg = $('debug');
  if (debug) (window as unknown as { __game: Game }).__game = game;
  dbg.hidden = !debug;
  let last = performance.now();
  let shownSec = -1;
  let frames = 0, acc = 0, worst = 0;
  let slowAvg = 16, slowFor = 0;
  const ring = $('ring') as unknown as SVGCircleElement;
  const comboEl = $('combo');

  function loop(now: number) {
    const raw = now - last;
    const dt = Math.min(raw, 50);
    last = now;
    // Adaptive resolution: sustained frames over ~24 ms drop the pixel ratio a step.
    if (!document.hidden && raw < 250) {
      slowAvg += (raw - slowAvg) * 0.05;
      slowFor = slowAvg > 24 ? slowFor + raw : 0;
      if (slowFor > 1500 && dprCap > 1) {
        dprCap = Math.max(1, dprCap - 0.5);
        slowFor = 0;
        slowAvg = 16;
        fit();
      }
    }
    const t0 = performance.now();
    game.frame(dt);
    drain();

    const s = Math.floor(game.elapsed());
    if (s !== shownSec) {
      shownSec = s;
      $('timer').textContent = fmt(s);
    }
    const meter = game.combo_meter();
    if (meter > 0) {
      if (comboEl.hidden) comboEl.hidden = false;
      $('comboN').textContent = `×${game.combo()}`;
      ring.style.strokeDashoffset = String(119.4 * (1 - meter));
    } else if (!comboEl.hidden) {
      comboEl.hidden = true;
    }

    if (debug) {
      const cost = performance.now() - t0;
      frames++;
      acc += dt;
      worst = Math.max(worst, cost);
      if (acc > 500) {
        dbg.textContent = `${Math.round((frames * 1000) / acc)} fps · worst frame ${worst.toFixed(1)} ms · ${game.total()} pieces`;
        frames = 0;
        acc = 0;
        worst = 0;
      }
    }
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);
}

void main();
