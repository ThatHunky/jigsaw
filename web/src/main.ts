import '@fontsource-variable/unbounded';
import '@fontsource-variable/onest';
import './style.css';
import init, { Game } from './wasm/jigsaw_core.js';
import { haptic, setHaptics } from './feel/haptics';
import { sfx, setSound, unlockAudio } from './feel/audio';
import { placeholderScene } from './placeholder';
import { detectLang, getLang, setLang, t, type Key } from './i18n';
import {
  SIZES, decodeState, encodeState, loadPhoto, loadProgress, persistStorage, savePhoto, saveProgress,
  type Progress,
} from './store';

// Event codes from core/src/sim.rs (`ev`).
const EV = { PICKUP: 1, DROP: 2, SNAP: 3, IMPACT: 4, MAGNET: 5, EDGE: 6, COMPLETE: 7, PROGRESS: 8 } as const;
const MENU_PIECES = 4;

type Picture = { key: string; bitmap: ImageBitmap };
type PackEntry = { id: string; files: { webp2048: string } };

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const rand = () => (Math.random() * 2 ** 31) | 0;

const progress: Progress = loadProgress();
setLang(detectLang(progress.settings.lang));

async function main() {
  await init();
  const canvas = $<HTMLCanvasElement>('c');
  let game: Game;
  try {
    game = new Game(canvas);
  } catch (e) {
    const err = $('err');
    err.hidden = false;
    err.textContent = t('err.webgl');
    console.error(e);
    return;
  }
  persistStorage();

  // ---- sizing ---------------------------------------------------------
  let dprCap = 2;
  const dpr = () => Math.min(window.devicePixelRatio || 1, dprCap);
  const fit = () => {
    const w = canvas.clientWidth, h = canvas.clientHeight, d = dpr();
    canvas.width = Math.round(w * d);
    canvas.height = Math.round(h * d);
    game.resize(w, h, d);
  };

  // ---- pictures -------------------------------------------------------
  const maxEdge = () => Math.min(2048, game.max_texture_size());
  async function fitBitmap(src: ImageBitmap | HTMLCanvasElement): Promise<ImageBitmap> {
    let { width: w, height: h } = src;
    let sx = 0, sy = 0;
    if (w / h > 2) { sx = (w - h * 2) / 2; w = h * 2; }
    if (h / w > 2) { sy = (h - w * 2) / 2; h = w * 2; }
    const k = Math.min(1, maxEdge() / Math.max(w, h));
    return createImageBitmap(src, sx, sy, w, h, {
      resizeWidth: Math.round(w * k), resizeHeight: Math.round(h * k), resizeQuality: 'high',
    });
  }

  // A curated pack is used when deployed (/packs/manifest.json); otherwise generated scenes.
  let pack: PackEntry[] = [];
  try {
    const r = await fetch('/packs/manifest.json');
    if (r.ok && r.headers.get('content-type')?.includes('json')) pack = await r.json();
  } catch { /* no pack deployed */ }

  async function loadPicture(key: string): Promise<Picture | null> {
    try {
      if (key.startsWith('scene:')) return { key, bitmap: await fitBitmap(placeholderScene(Number(key.slice(6)))) };
      if (key.startsWith('pack:')) {
        const e = pack.find((p) => p.id === key.slice(5));
        if (!e) return null;
        const raw = await createImageBitmap(await (await fetch(`/packs/${e.files.webp2048}`)).blob());
        return { key, bitmap: await fitBitmap(raw) };
      }
      if (key === 'photo') {
        const blob = await loadPhoto();
        if (!blob) return null;
        return { key, bitmap: await fitBitmap(await createImageBitmap(blob)) };
      }
    } catch (e) {
      console.error(e);
    }
    return null;
  }

  let pictureTurn = progress.solved;
  function nextPictureKey(): string {
    pictureTurn++;
    if (pack.length) return `pack:${pack[pictureTurn % pack.length].id}`;
    return `scene:${pictureTurn * 7 + 3}`;
  }

  // ---- state ----------------------------------------------------------
  let mode: 'menu' | 'play' = 'menu';
  let menuPic: Picture = (await loadPicture(nextPictureKey()))!;
  let playPic: Picture | null = null;
  let playSeed = 0;
  let playPieces = SIZES[progress.size];
  let starting = false;

  const sizeNow = () => SIZES[Math.min(progress.size, progress.unlocked)];

  function applyInsets(refit: 0 | 1 | 2) {
    if (mode === 'menu') {
      const top = document.querySelector('.menu-top')!.getBoundingClientRect().bottom + 12;
      const bottom = innerHeight - document.querySelector('.menu-bottom')!.getBoundingClientRect().top + 24;
      game.set_insets(top, bottom, refit);
    } else {
      // Keep loose pieces clear of the tutorial tip while it is running.
      const bottom = progress.tutorial < 4 ? 118 : 64;
      game.set_insets($('hud').getBoundingClientRect().bottom + 10, bottom, refit);
    }
  }

  new ResizeObserver(() => {
    fit();
    applyInsets(1);
  }).observe(canvas);
  fit();

  // ---- saving ---------------------------------------------------------
  function snapshot() {
    if (mode !== 'play' || !playPic || game.complete() || !game.started()) return;
    progress.current = {
      pieces: playPieces,
      seed: playSeed,
      image: playPic.key,
      state: encodeState(new Float32Array(game.save_state())),
      elapsed: game.elapsed(),
    };
    saveProgress(progress);
  }
  let saveTimer = 0;
  const saveSoon = () => {
    clearTimeout(saveTimer);
    saveTimer = window.setTimeout(snapshot, 400);
  };
  document.addEventListener('visibilitychange', () => { if (document.hidden) snapshot(); });
  addEventListener('pagehide', snapshot);

  // ---- menu -----------------------------------------------------------
  const click = () => { unlockAudio(); sfx.ui(); haptic('ui'); };

  function renderChips() {
    const chips = $('chips');
    chips.replaceChildren();
    SIZES.forEach((n, i) => {
      const b = document.createElement('button');
      b.className = 'key chip';
      b.textContent = String(n);
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(i === progress.size));
      if (i > progress.unlocked) {
        b.disabled = true;
        b.title = t('menu.locked', { n: SIZES[i - 1] });
        b.setAttribute('aria-label', `${n}. ${b.title}`);
      }
      b.addEventListener('click', () => {
        progress.size = i;
        saveProgress(progress);
        click();
        renderChips();
      });
      chips.append(b);
    });
    chips.querySelector('[aria-checked="true"]')?.scrollIntoView({ inline: 'center', block: 'nearest' });
  }

  function renderResume() {
    const r = $('resume');
    const p = game.stash_progress();
    r.hidden = !game.has_stash();
    if (p.length) r.textContent = t('menu.resume', { placed: p[0], total: p[1] });
  }

  function enterMenu() {
    mode = 'menu';
    $('menu').hidden = false;
    $('hud').hidden = true;
    $('card').hidden = true;
    $('combo').hidden = true;
    hideTip();
    renderChips();
    renderResume();
    applyInsets(0);
    game.load(menuPic.bitmap, MENU_PIECES, rand());
    game.preplace_all_but(Math.floor(Math.random() * MENU_PIECES));
    starting = false;
  }

  /** The preview's last piece went in: it shatters into the real puzzle. */
  async function startFromPreview() {
    if (starting) return;
    starting = true;
    game.drop_stash();
    progress.current = null;
    playPic = menuPic;
    playPieces = sizeNow();
    playSeed = rand();
    mode = 'play';
    $('menu').hidden = true;
    $('hud').hidden = false;
    applyInsets(0);
    game.load_from_preview(playPic.bitmap, playPieces, playSeed);
    game.burst();
    sfx.burst();
    haptic('merge');
    resetHud();
    tutorialStart();
    menuPic = (await loadPicture(nextPictureKey())) ?? menuPic;
  }

  function startDirect(pic: Picture, pieces: number) {
    playPic = pic;
    playPieces = pieces;
    playSeed = rand();
    mode = 'play';
    $('menu').hidden = true;
    $('card').hidden = true;
    $('hud').hidden = false;
    applyInsets(0);
    game.load(pic.bitmap, pieces, playSeed);
    game.burst();
    sfx.burst();
    resetHud();
  }

  function resume() {
    if (!playPic) return;
    mode = 'play';
    $('menu').hidden = true;
    $('hud').hidden = false;
    applyInsets(0);
    game.resume(playPic.bitmap);
    applyInsets(1);
    resetHud();
  }

  let shownSec = -1;
  function resetHud() {
    $('placed').textContent = String(game.placed());
    $('total').textContent = String(game.total());
    $('bar').style.width = `${(100 * game.placed()) / Math.max(1, game.total())}%`;
    shownSec = -1;
  }

  // ---- tutorial: one tip at a time, each shown once -------------------
  let tipTimer = 0;
  function showTip(key: Key, ms = 0) {
    const tip = $('tip');
    tip.textContent = t(key);
    tip.dataset.t = key;
    tip.hidden = false;
    tip.style.animation = 'none';
    void tip.offsetWidth;
    tip.style.animation = '';
    clearTimeout(tipTimer);
    if (ms) tipTimer = window.setTimeout(hideTip, ms);
  }
  function hideTip() {
    $('tip').hidden = true;
    delete $('tip').dataset.t;
  }
  const touch = matchMedia('(pointer: coarse)').matches;
  function tutorialStart() {
    if (progress.tutorial === 0) showTip('tip.drag');
  }
  function tutorialOnSnap(combo: number, placed: number) {
    const step = progress.tutorial;
    if (step === 0) {
      progress.tutorial = 1;
      showTip('tip.combo', 6000);
    } else if (step === 1 && (combo >= 2 || placed >= 5)) {
      progress.tutorial = 2;
      if (combo >= 2) showTip('tip.comboGot', 3500);
    } else if (step === 2 && placed >= 7) {
      progress.tutorial = 3;
      showTip(touch ? 'tip.zoomTouch' : 'tip.zoomMouse', 5000);
    } else if (step === 3 && placed >= 10 && placed < game.total() - 2) {
      progress.tutorial = 4;
      showTip('tip.edges', 4500);
    } else {
      return;
    }
    saveProgress(progress);
  }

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
  const PRAISE: Record<number, Key> = { 3: 'praise.3', 5: 'praise.5', 7: 'praise.7', 10: 'praise.10', 15: 'praise.15' };

  function drain() {
    const ev = game.take_events();
    for (let i = 0; i < ev.length; i += 6) {
      const [type, a, b, c, x, y] = [ev[i], ev[i + 1], ev[i + 2], ev[i + 3], ev[i + 4], ev[i + 5]];
      switch (type) {
        case EV.PICKUP:
          sfx.pickup();
          haptic('pickup');
          break;
        case EV.DROP:
          if (a > 1.5) sfx.whoosh(Math.min(a / 6, 1));
          break;
        case EV.MAGNET:
          sfx.magnet();
          haptic('magnet');
          break;
        case EV.SNAP:
          sfx.snap(a);
          haptic('snap');
          if (mode !== 'play') break;
          if (a >= 2) {
            popup(x, y, `×${a}`, a >= 7 ? 'huge' : a >= 4 ? 'big' : '');
            const praise = PRAISE[a];
            if (praise) setTimeout(() => popup(x, y - 42, t(praise), 'word'), 160);
          }
          if (b >= 8 && c === 0) haptic('merge');
          if (c === 1) tutorialOnSnap(a, game.placed());
          saveSoon();
          break;
        case EV.IMPACT:
          sfx.impact(a, b);
          haptic('impact', a);
          break;
        case EV.EDGE:
          if (mode === 'play' && game.placed() < game.total()) {
            sfx.edge();
            haptic('edge');
            banner(t('banner.border'));
          }
          break;
        case EV.PROGRESS:
          if (mode !== 'play') break;
          $('placed').textContent = String(a);
          $('total').textContent = String(b);
          $('bar').style.width = `${(100 * a) / b}%`;
          break;
        case EV.COMPLETE:
          if (mode === 'menu') {
            setTimeout(() => void startFromPreview(), 520);
          } else {
            sfx.complete();
            haptic('complete');
            hideTip();
            const result = recordWin(a, b);
            setTimeout(() => showCard(result), 1900);
          }
          break;
      }
    }
  }

  // ---- results --------------------------------------------------------
  type Result = { secs: number; combo: number; n: number; best: boolean; unlockedNow: number | null };
  let last: Result | null = null;

  function recordWin(secs: number, combo: number): Result {
    const n = game.total();
    const prev = progress.bests[n];
    const best = prev === undefined || secs < prev;
    if (best) progress.bests[n] = Math.round(secs * 10) / 10;
    progress.solved++;
    let unlockedNow: number | null = null;
    const idx = SIZES.indexOf(playPieces);
    if (idx >= 0 && idx === progress.unlocked && idx < SIZES.length - 1) {
      progress.unlocked = idx + 1;
      unlockedNow = SIZES[idx + 1];
    }
    progress.current = null;
    saveProgress(progress);
    return { secs, combo, n, best: best && prev !== undefined, unlockedNow };
  }

  function showCard(r: Result) {
    last = r;
    $('doneTitle').textContent = t('done.title', { time: fmt(r.secs) });
    $('doneSummary').textContent = t('done.summary', { n: r.n, combo: r.combo });
    const extra = $('doneExtra');
    extra.hidden = !(r.best || r.unlockedNow);
    extra.textContent = r.unlockedNow ? t('done.unlocked', { n: r.unlockedNow }) : r.best ? t('done.best') : '';
    const nextIdx = Math.min(SIZES.indexOf(playPieces) + 1, progress.unlocked);
    $('next').textContent = t('done.next', { n: SIZES[Math.max(0, nextIdx)] });
    $('card').hidden = false;
  }

  // ---- input ----------------------------------------------------------
  const pos = (e: PointerEvent | WheelEvent) => {
    const r = canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top] as const;
  };
  let downAt = { x: 0, y: 0, t: 0 };
  canvas.addEventListener('pointerdown', (e) => {
    unlockAudio();
    canvas.setPointerCapture(e.pointerId);
    const [x, y] = pos(e);
    downAt = { x, y, t: performance.now() };
    game.pointer_down(e.pointerId, x, y);
    drain();
    e.preventDefault();
  });
  canvas.addEventListener('pointermove', (e) => {
    const [x, y] = pos(e);
    game.pointer_move(e.pointerId, x, y);
  });
  canvas.addEventListener('pointerup', (e) => {
    game.pointer_up(e.pointerId);
    // In the menu, a quick tap on the table sends the last piece home.
    const [x, y] = pos(e);
    if (mode === 'menu' && performance.now() - downAt.t < 260 && Math.hypot(x - downAt.x, y - downAt.y) < 10) {
      game.solve_one();
    }
    drain();
  });
  canvas.addEventListener('pointercancel', (e) => { game.pointer_up(e.pointerId); drain(); });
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
    const sync = () => b.setAttribute('aria-pressed', String(progress.settings[key]));
    apply(progress.settings[key]);
    sync();
    b.addEventListener('click', () => {
      progress.settings[key] = !progress.settings[key];
      apply(progress.settings[key]);
      sync();
      saveProgress(progress);
      click();
    });
  };
  toggle('snd', 'sound', setSound);
  toggle('hap', 'haptics', setHaptics);

  const on = (id: string, fn: () => void) => $(id).addEventListener('click', () => { click(); fn(); });
  on('lang', () => {
    const next = getLang() === 'en' ? 'uk' : 'en';
    progress.settings.lang = next;
    saveProgress(progress);
    setLang(next);
    renderChips();
    renderResume();
    applyInsets(1);
  });
  on('startNow', () => { game.solve_one(); drain(); });
  on('resume', resume);
  on('newPic', async () => {
    menuPic = (await loadPicture(nextPictureKey())) ?? menuPic;
    enterMenu();
  });
  on('photo', () => $<HTMLInputElement>('file').click());
  $<HTMLInputElement>('file').addEventListener('change', async (e) => {
    const input = e.target as HTMLInputElement;
    const f = input.files?.[0];
    input.value = '';
    if (!f) return;
    try {
      const raw = await createImageBitmap(f);
      menuPic = { key: 'photo', bitmap: await fitBitmap(raw) };
      raw.close();
      void savePhoto(f).catch(() => {});
      enterMenu();
    } catch (err) {
      banner(t('banner.photoFailed'));
      console.error(err);
    }
  });
  on('menuBtn', () => {
    snapshot();
    game.stash();
    enterMenu();
  });
  on('next', () => {
    progress.size = Math.min(SIZES.indexOf(playPieces) + 1, progress.unlocked);
    saveProgress(progress);
    enterMenu();
  });
  on('again', () => { if (playPic) startDirect(playPic, playPieces); });
  on('share', async () => {
    if (!last) return;
    const text = t('done.shareText', { n: last.n, time: fmt(last.secs), combo: last.combo });
    try {
      if (navigator.share) await navigator.share({ text, url: location.origin });
      else {
        await navigator.clipboard.writeText(`${text}\n${location.origin}`);
        banner(t('banner.copied'));
      }
    } catch { /* share sheet dismissed */ }
  });

  // ---- boot: restore a saved puzzle (parked behind the menu) ----------
  const saved = progress.current;
  if (saved) {
    const pic = await loadPicture(saved.image);
    const state = decodeState(saved.state);
    if (pic && state) {
      game.load(pic.bitmap, saved.pieces, saved.seed);
      if (game.restore_state(state)) {
        playPic = pic;
        playSeed = saved.seed;
        playPieces = saved.pieces;
        game.stash();
      }
    }
  }
  enterMenu();

  // ---- loop -----------------------------------------------------------
  const debug = new URLSearchParams(location.search).has('debug');
  const dbg = $('debug');
  dbg.hidden = !debug;
  if (debug) Object.assign(window, { __game: game, __progress: progress });
  let lastT = performance.now();
  let frames = 0, acc = 0, worst = 0;
  let slowAvg = 16, slowFor = 0;
  const ring = $('ring') as unknown as SVGCircleElement;
  const comboEl = $('combo');

  function loop(now: number) {
    const raw = now - lastT;
    const dt = Math.min(raw, 50);
    lastT = now;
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

    if (mode === 'play') {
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
    }

    if (debug) {
      frames++;
      acc += dt;
      worst = Math.max(worst, performance.now() - t0);
      if (acc > 500) {
        dbg.textContent = `${Math.round((frames * 1000) / acc)} fps, worst ${worst.toFixed(1)} ms, ${game.total()} pieces`;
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
