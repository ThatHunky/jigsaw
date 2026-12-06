import '@fontsource-variable/unbounded';
import '@fontsource-variable/onest';
import './style.css';
import init, { Game } from './wasm/jigsaw_core.js';
import { haptic, setHaptics } from './feel/haptics';
import { sfx, setSound, unlockAudio } from './feel/audio';
import { placeholderScene } from './placeholder';
import { detectLang, getLang, setLang, t, type Key } from './i18n';
import {
  SIZES, decodeState, encodeState, loadPhoto, loadProgress, persistStorage, savePhoto, saveProgress, savedPlaced,
  type Current, type Progress,
} from './store';
import { dailyPieces, dailySeed, dateKey, dayNumber, pruneDaily, streak } from './daily';
import { composeShare } from './share';
import { initSync, login, logout, push, type SyncUser } from './sync';

// Event codes from core/src/sim.rs (`ev`).
const EV = { PICKUP: 1, DROP: 2, SNAP: 3, IMPACT: 4, MAGNET: 5, EDGE: 6, COMPLETE: 7, PROGRESS: 8 } as const;
const MENU_PIECES = 4;

type Picture = { key: string; bitmap: ImageBitmap };
/** free: menu ladder; daily: today's puzzle, first time; replay: today's puzzle again. */
type Kind = 'free' | 'daily' | 'replay';
/** A picture from the build-time pack (/packs/) or the live pool the bot fills (/community/). */
type PackEntry = { id: string; files: { webp2048: string }; added?: string; base: string };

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

  // Pictures: the curated pack (/packs/, build time) plus the live pool (/community/,
  // approved or added through the Telegram bot). With neither deployed: generated scenes.
  async function manifest(base: string): Promise<PackEntry[]> {
    try {
      const r = await fetch(`${base}manifest.json`, { cache: 'no-cache' });
      if (!r.ok || !r.headers.get('content-type')?.includes('json')) return [];
      const list = await r.json();
      return Array.isArray(list) ? list.filter((e) => e?.id && e.files?.webp2048).map((e) => ({ ...e, base })) : [];
    } catch {
      return [];
    }
  }
  /** Dated pictures (the Christmas run): { "YYYY-MM-DD": packId } in /packs/calendar.json. */
  async function calendarFile(): Promise<Record<string, string>> {
    try {
      const r = await fetch('/packs/calendar.json', { cache: 'no-cache' });
      if (!r.ok || !r.headers.get('content-type')?.includes('json')) return {};
      const c = await r.json();
      return c && typeof c === 'object' && !Array.isArray(c) ? c : {};
    } catch {
      return {};
    }
  }
  const [packed, pooled, calendar] = await Promise.all([manifest('/packs/'), manifest('/community/'), calendarFile()]);
  // Oldest first, so adding a picture appends instead of shifting everyone's rotation.
  pooled.sort((a, b) => (a.added ?? '').localeCompare(b.added ?? ''));
  const datedOn = new Map(Object.entries(calendar).map(([day, id]) => [id, day]));
  const allPictures: PackEntry[] = [...packed, ...pooled];
  /** Pictures for free play: a dated picture joins once its day has come (no spoilers).
   *  Worked out on each use, so a tab left open past midnight picks up the new day. */
  const freePack = () => allPictures.filter((e) => !datedOn.has(e.id) || (datedOn.get(e.id) ?? '') <= dateKey());
  /** "YYYY-MM-DD" of the day before. */
  const dayBefore = (day: string) => {
    const [y, m, d] = day.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
  };

  /** The daily puzzle: that day's dated picture when there is one; otherwise it only draws
   *  from pictures added at least a full day earlier. `added` is a UTC or server-local date
   *  while `day` is the player's local date, so the extra day keeps a picture approved just
   *  after someone's midnight from changing a daily they have already started. */
  function dailyKey(day: string): string {
    const dated = calendar[day];
    if (dated && allPictures.some((e) => e.id === dated)) return `pack:${dated}`;
    const cutoff = dayBefore(day);
    const pool = allPictures.filter((e) => (!e.added || e.added.slice(0, 10) < cutoff) && !datedOn.has(e.id));
    if (!pool.length) return `scene:${dailySeed(day) % 100_000}`;
    return `pack:${pool[(dayNumber(day) - 1 + pool.length * 1000) % pool.length].id}`;
  }

  async function loadPicture(key: string): Promise<Picture | null> {
    try {
      if (key.startsWith('daily:')) {
        const p = await loadPicture(dailyKey(key.slice(6)));
        return p && { key, bitmap: p.bitmap };
      }
      if (key.startsWith('scene:')) return { key, bitmap: await fitBitmap(placeholderScene(Number(key.slice(6)))) };
      if (key.startsWith('pack:')) {
        const e = allPictures.find((p) => p.id === key.slice(5));
        if (!e) return null;
        const r = await fetch(`${e.base}${e.files.webp2048}`);
        if (!r.ok) return null;
        const raw = await createImageBitmap(await r.blob());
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
    const pack = freePack();
    if (pack.length) return `pack:${pack[pictureTurn % pack.length].id}`;
    return `scene:${pictureTurn * 7 + 3}`;
  }

  // ---- state ----------------------------------------------------------
  let mode: 'menu' | 'play' = 'menu';
  let menuPic: Picture = (await loadPicture(nextPictureKey()))!;
  let playPic: Picture | null = null;
  let playSeed = 0;
  let playPieces = SIZES[progress.size];
  let playKind: Kind = 'free';
  let playDay = '';
  let starting = false;
  let busy = false;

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

  // ---- saving + sync ----------------------------------------------------
  // Local storage is the source of truth; when logged in with Telegram the
  // document is also pushed (debounced) and the merged copy applied back.
  let syncUser: SyncUser | null = null;
  let pushTimer = 0;
  /** Ask the browser not to evict local progress under storage pressure (it is the only copy
   *  until the player logs in). Chrome and Safari decide silently; Firefox would show a
   *  permission prompt, so it is skipped there. */
  function keepStorage() {
    if (/firefox/i.test(navigator.userAgent) || !navigator.storage?.persist) return;
    void navigator.storage.persisted().then((yes) => yes || navigator.storage.persist()).catch(() => {});
  }
  function persist() {
    saveProgress(progress);
    if (!syncUser) return;
    clearTimeout(pushTimer);
    pushTimer = window.setTimeout(pushNow, 2500);
  }
  async function pushNow() {
    clearTimeout(pushTimer);
    if (!syncUser) return;
    applyMerged(await push(progress));
  }
  function applyMerged(merged: Progress) {
    if (merged === progress) return;
    Object.assign(progress, merged);
    saveProgress(progress); // local copy only: no push loop
    setSound(progress.settings.sound);
    setHaptics(progress.settings.haptics);
    $('snd').setAttribute('aria-pressed', String(progress.settings.sound));
    $('hap').setAttribute('aria-pressed', String(progress.settings.haptics));
    if (progress.settings.lang && progress.settings.lang !== getLang()) setLang(progress.settings.lang);
    if (mode === 'menu') {
      renderChips();
      renderResume();
      renderDaily();
    }
  }

  function snapshot() {
    if (mode !== 'play' || !playPic || game.complete() || !game.started()) return;
    const run: Current = {
      pieces: playPieces,
      seed: playSeed,
      image: playPic.key,
      state: encodeState(new Float32Array(game.save_state())),
      elapsed: game.elapsed(),
    };
    if (playKind === 'free') progress.current = run;
    else if (playKind === 'daily') progress.dailyRun = run;
    else return; // replays are not kept
    persist();
  }
  let saveTimer = 0;
  const saveSoon = () => {
    clearTimeout(saveTimer);
    saveTimer = window.setTimeout(snapshot, 400);
  };
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) return;
    snapshot();
    void pushNow();
  });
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
        persist();
        click();
        renderChips();
      });
      chips.append(b);
    });
    chips.querySelector('[aria-checked="true"]')?.scrollIntoView({ inline: 'center', block: 'nearest' });
  }

  function renderResume() {
    const r = $('resume');
    const p = progress.current && savedPlaced(progress.current);
    r.hidden = !p;
    if (p) r.textContent = t('menu.resume', { placed: p[0], total: p[1] });
  }

  function renderDaily() {
    const day = dateKey();
    if (progress.dailyRun && progress.dailyRun.image !== `daily:${day}`) progress.dailyRun = null; // yesterday's
    const done = progress.daily[day];
    const run = progress.dailyRun && savedPlaced(progress.dailyRun);
    const s = streak(progress.daily, day);
    const b = $('daily');
    b.classList.toggle('primary', done === undefined);
    $('dailyTitle').textContent = done === undefined ? t('menu.daily', { num: dayNumber(day) }) : t('menu.dailyDone', { time: fmt(done) });
    $('dailySub').textContent =
      done !== undefined ? t('menu.dailyAgain')
      : run ? t('menu.dailyContinue', { placed: run[0], total: run[1] })
      : t('menu.dailySub', { n: dailyPieces(day) });
    const st = $('dailyStreak');
    st.hidden = s === 0;
    $('streakN').textContent = String(s);
    st.setAttribute('aria-label', t('menu.streak', { d: s }));
  }

  function enterMenu() {
    mode = 'menu';
    $('menu').hidden = false;
    $('hud').hidden = true;
    $('card').hidden = true;
    $('pool').hidden = true;
    $('combo').hidden = true;
    hideTip();
    renderChips();
    renderResume();
    renderDaily();
    applyInsets(0);
    game.load(menuPic.bitmap, MENU_PIECES, rand());
    game.preplace_all_but(Math.floor(Math.random() * MENU_PIECES));
    starting = false;
  }

  /** The preview's last piece went in: it shatters into the real puzzle. */
  async function startFromPreview() {
    // The 520 ms pause before this runs leaves time to pick something else from the menu.
    if (starting || busy || mode !== 'menu' || game.total() !== MENU_PIECES) return;
    starting = true;
    progress.current = null;
    enterPlay('free', menuPic, sizeNow(), rand());
    game.load_from_preview(menuPic.bitmap, playPieces, playSeed);
    game.burst();
    sfx.burst();
    haptic('merge');
    resetHud();
    tutorialStart();
    menuPic = (await loadPicture(nextPictureKey())) ?? menuPic;
  }

  function enterPlay(kind: Kind, pic: Picture, pieces: number, seed: number) {
    playKind = kind;
    playPic = pic;
    playPieces = pieces;
    playSeed = seed;
    shareFile = null;
    mode = 'play';
    $('menu').hidden = true;
    $('card').hidden = true;
    $('pool').hidden = true;
    $('hud').hidden = false;
    applyInsets(0);
  }

  function startDirect(kind: Kind, pic: Picture, pieces: number, seed = rand()) {
    enterPlay(kind, pic, pieces, seed);
    game.load(pic.bitmap, pieces, seed);
    game.burst();
    sfx.burst();
    resetHud();
    tutorialStart();
  }

  /** Brings back a saved puzzle (free play or today's daily). */
  async function restoreRun(run: Current, kind: Kind): Promise<boolean> {
    const pic = await loadPicture(run.image);
    const state = decodeState(run.state);
    if (!pic || !state) return false;
    enterPlay(kind, pic, run.pieces, run.seed);
    game.load(pic.bitmap, run.pieces, run.seed);
    if (!game.restore_state(state)) return false;
    applyInsets(1);
    resetHud();
    return true;
  }

  async function resume() {
    if (!progress.current || busy) return;
    busy = true;
    if (!(await restoreRun(progress.current, 'free'))) {
      progress.current = null;
      persist();
      enterMenu();
    }
    busy = false;
  }

  async function playDaily() {
    if (busy) return;
    busy = true;
    const day = dateKey();
    playDay = day;
    const run = progress.dailyRun;
    if (!(run && run.image === `daily:${day}` && (await restoreRun(run, 'daily')))) {
      progress.dailyRun = null;
      const pic = await loadPicture(`daily:${day}`);
      if (pic) startDirect(day in progress.daily ? 'replay' : 'daily', pic, dailyPieces(day), dailySeed(day));
    }
    busy = false;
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
    persist();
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
  type Result = {
    secs: number; combo: number; n: number; best: boolean; unlockedNow: number | null;
    kind: Kind; day: string; streak: number;
  };
  let last: Result | null = null;

  function recordWin(secs: number, combo: number): Result {
    const n = game.total();
    const prev = progress.bests[n];
    const best = prev === undefined || secs < prev;
    if (best) progress.bests[n] = Math.max(0.1, Math.round(secs * 10) / 10);
    progress.solved++;
    keepStorage();
    let unlockedNow: number | null = null;
    const idx = SIZES.indexOf(playPieces);
    if (idx >= 0 && idx === progress.unlocked && idx < SIZES.length - 1) {
      progress.unlocked = idx + 1;
      unlockedNow = SIZES[idx + 1];
    }
    if (playKind === 'free') progress.current = null;
    if (playKind === 'daily') {
      progress.dailyRun = null;
      if (!(playDay in progress.daily)) progress.daily[playDay] = Math.max(0.1, Math.round(secs * 10) / 10);
      pruneDaily(progress.daily);
    }
    persist();
    return {
      secs, combo, n, best: best && prev !== undefined, unlockedNow,
      kind: playKind, day: playDay, streak: streak(progress.daily, playDay),
    };
  }

  const isDaily = (r: Result) => r.kind !== 'free';

  function showCard(r: Result) {
    last = r;
    $('doneTitle').textContent = t('done.title', { time: fmt(r.secs) });
    const extra = $('doneExtra');
    if (isDaily(r)) {
      $('doneSummary').textContent = t('done.daily', { num: dayNumber(r.day), n: r.n, combo: r.combo });
      extra.hidden = false;
      extra.textContent = t('done.streak', { d: r.streak });
      // Daily: sharing is the next step; the menu is the way out.
      $('next').textContent = t('done.share');
      $('again').textContent = t('done.menu');
      $('share').hidden = true;
    } else {
      $('doneSummary').textContent = t('done.summary', { n: r.n, combo: r.combo });
      extra.hidden = !(r.best || r.unlockedNow);
      extra.textContent = r.unlockedNow ? t('done.unlocked', { n: r.unlockedNow }) : r.best ? t('done.best') : '';
      const nextIdx = Math.min(SIZES.indexOf(playPieces) + 1, progress.unlocked);
      $('next').textContent = t('done.next', { n: SIZES[Math.max(0, nextIdx)] });
      $('again').textContent = t('done.again');
      $('share').hidden = false;
    }
    $('poolOffer').hidden = playPic?.key !== 'photo';
    $('card').hidden = false;
    requestCapture(r);
  }

  // ---- public pool: the player's own photo, sent for review on request ----
  function openPool() {
    $<HTMLInputElement>('poolConsent').checked = false;
    $<HTMLButtonElement>('poolSend').disabled = true;
    $('card').hidden = true;
    $('pool').hidden = false;
  }
  function closePool() {
    $('pool').hidden = true;
    $('card').hidden = false;
  }
  /** Centre 4:3 crop, at most 2048 wide, re-encoded through a canvas (drops EXIF/GPS). */
  function poolImage(bmp: ImageBitmap): Promise<Blob> | null {
    let { width: w, height: h } = bmp;
    let sx = 0, sy = 0;
    if (w * 3 > h * 4) { sx = (w - (h * 4) / 3) / 2; w = (h * 4) / 3; } else { sy = (h - (w * 3) / 4) / 2; h = (w * 3) / 4; }
    if (w < 800) return null;
    const k = Math.min(1, 2048 / w);
    const c = document.createElement('canvas');
    c.width = Math.round(w * k);
    c.height = Math.round((c.width * 3) / 4);
    c.getContext('2d')!.drawImage(bmp, sx, sy, w, h, 0, 0, c.width, c.height);
    return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('encode failed'))), 'image/jpeg', 0.9));
  }
  async function sendToPool() {
    if (!playPic || playPic.key !== 'photo' || !$<HTMLInputElement>('poolConsent').checked) return;
    const send = $<HTMLButtonElement>('poolSend');
    send.disabled = true;
    let msg: Key = 'pool.failed';
    try {
      const img = poolImage(playPic.bitmap);
      if (!img) msg = 'pool.tooSmall';
      else {
        const fd = new FormData();
        fd.set('image', await img, 'photo.jpg');
        fd.set('consent', 'yes');
        const name = $<HTMLInputElement>('poolName').value.trim();
        if (name) fd.set('nickname', name);
        const res = await fetch('/api/submit', { method: 'POST', body: fd });
        msg = res.status === 202 ? 'pool.sent'
          : res.status === 409 ? 'pool.duplicate'
          : res.status === 422 ? 'pool.tooSmall'
          : res.status === 429 ? 'pool.limited'
          : 'pool.failed';
      }
    } catch (e) {
      console.error(e);
    }
    if (msg === 'pool.sent' || msg === 'pool.duplicate') $('poolOffer').hidden = true;
    closePool();
    banner(t(msg));
  }

  // ---- share picture: the finished board, cropped straight off the canvas ----
  let shareFile: File | null = null;
  let captureFor: Result | null = null;
  function requestCapture(r: Result) {
    shareFile = null;
    captureFor = r;
  }
  /** Runs right after a frame is drawn, while the WebGL buffer still holds it. */
  function captureNow() {
    const r = captureFor;
    captureFor = null;
    if (!r) return;
    const box = game.pieces_rect();
    if (box.length < 4) return;
    const k = canvas.width / canvas.clientWidth;
    const pad = (box[2] - box[0]) * 0.06;
    const x0 = Math.max(0, (box[0] - pad) * k), y0 = Math.max(0, (box[1] - pad) * k);
    const x1 = Math.min(canvas.width, (box[2] + pad) * k), y1 = Math.min(canvas.height, (box[3] + pad * 1.6) * k);
    if (x1 - x0 < 8 || y1 - y0 < 8) return;
    void createImageBitmap(canvas, x0, y0, x1 - x0, y1 - y0)
      .then((bmp) => composeShare(bmp, {
        heading: isDaily(r) ? t('menu.daily', { num: dayNumber(r.day) }) : t('title'),
        time: fmt(r.secs),
        stats: t('share.stats', { n: r.n, combo: r.combo }),
        extra: isDaily(r) ? t('menu.streak', { d: r.streak }) + '.' : undefined,
        footer: location.host,
      }))
      .then((blob) => {
        if (last === r) shareFile = new File([blob], `jigsaw-${isDaily(r) ? dayNumber(r.day) : r.n}.jpg`, { type: 'image/jpeg' });
      })
      .catch((e) => console.error(e));
  }

  function shareText(r: Result) {
    return isDaily(r)
      ? t('done.dailyShareText', { num: dayNumber(r.day), time: fmt(r.secs), combo: r.combo, d: r.streak })
      : t('done.shareText', { n: r.n, time: fmt(r.secs), combo: r.combo });
  }

  async function share() {
    if (!last) return;
    const text = `${shareText(last)}\n${location.origin}`;
    const file = shareFile;
    try {
      if (file && navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], text });
      } else if (navigator.share) {
        await navigator.share({ text });
      } else if (file && 'ClipboardItem' in window) {
        const withImage = await navigator.clipboard.write([new ClipboardItem({
          'image/png': toPng(file),
          'text/plain': new Blob([text], { type: 'text/plain' }),
        })]).then(() => true, () => navigator.clipboard.writeText(text).then(() => false));
        banner(t(withImage ? 'banner.imageCopied' : 'banner.copied'));
      } else {
        await navigator.clipboard.writeText(text);
        banner(t('banner.copied'));
      }
    } catch { /* share sheet dismissed */ }
  }

  /** Clipboards only take PNG. */
  async function toPng(file: Blob): Promise<Blob> {
    return encode(await createImageBitmap(file), 'image/png');
  }

  /** Re-encodes a bitmap (plain canvas: OffscreenCanvas is missing before iOS 16.4). */
  function encode(bmp: ImageBitmap, type: string, quality?: number): Promise<Blob> {
    const c = document.createElement('canvas');
    c.width = bmp.width;
    c.height = bmp.height;
    c.getContext('2d')!.drawImage(bmp, 0, 0);
    return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('encode failed'))), type, quality));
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
      persist();
      click();
    });
  };
  toggle('snd', 'sound', setSound);
  toggle('hap', 'haptics', setHaptics);

  const on = (id: string, fn: () => void) => $(id).addEventListener('click', () => { click(); fn(); });
  on('lang', () => {
    const next = getLang() === 'en' ? 'uk' : 'en';
    progress.settings.lang = next;
    persist();
    setLang(next);
    renderChips();
    renderResume();
    renderDaily();
    renderSync(syncAvailable);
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
      const bitmap = await fitBitmap(raw);
      raw.close();
      menuPic = { key: 'photo', bitmap };
      // Keep the downscaled picture, not a 10 MB camera original.
      void encode(bitmap, 'image/jpeg', 0.9).then(savePhoto).catch(() => {});
      enterMenu();
    } catch (err) {
      banner(t('banner.photoFailed'));
      console.error(err);
    }
  });
  on('daily', () => void playDaily());
  on('menuBtn', () => {
    snapshot();
    enterMenu();
  });
  on('next', () => {
    if (last && isDaily(last)) return void share();
    progress.size = Math.min(SIZES.indexOf(playPieces) + 1, progress.unlocked);
    persist();
    enterMenu();
  });
  on('again', () => {
    if (last && isDaily(last)) enterMenu();
    else if (playPic) startDirect('free', playPic, playPieces);
  });
  on('share', () => void share());
  on('poolOffer', openPool);
  on('poolCancel', closePool);
  on('poolSend', () => void sendToPool());
  $<HTMLInputElement>('poolConsent').addEventListener('change', (e) => {
    $<HTMLButtonElement>('poolSend').disabled = !(e.target as HTMLInputElement).checked;
  });
  // Telegram login: offered only when the server has it configured.
  function renderSync(available: boolean) {
    const box = $('sync');
    box.hidden = !available && !syncUser;
    $('syncText').textContent = syncUser ? t('sync.as', { name: syncUser.name }) : t('sync.prompt');
    $('syncBtn').textContent = syncUser ? t('sync.logout') : t('sync.login');
  }
  let syncAvailable = false;
  on('syncBtn', async () => {
    if (syncUser) {
      if (!confirm(t('sync.confirmLogout'))) return;
      await logout();
      syncUser = null;
      renderSync(syncAvailable);
      return;
    }
    snapshot();
    saveProgress(progress);
    void login();
  });
  void initSync().then(async ({ user, available, loginResult }) => {
    syncUser = user;
    syncAvailable = available;
    renderSync(available);
    if (loginResult === 'ok' && user) banner(t('sync.ok'));
    else if (loginResult === 'failed' || loginResult === 'expired') banner(t('sync.failed'));
    if (user) applyMerged(await push(progress));
  });

  // A day can roll over while the menu sits open.
  document.addEventListener('visibilitychange', () => { if (!document.hidden && mode === 'menu') renderDaily(); });

  enterMenu();

  // ---- loop -----------------------------------------------------------
  const debug = new URLSearchParams(location.search).has('debug');
  const dbg = $('debug');
  dbg.hidden = !debug;
  if (debug) Object.assign(window, { __game: game, __progress: progress, __share: () => shareFile });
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
    if (captureFor) captureNow();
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
