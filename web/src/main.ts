import './style.css';
import init, { Game } from './wasm/jigsaw_core.js';
import { haptic, setHaptics } from './feel/haptics';
import { audioState, sfx, setSound, unlockAudio } from './feel/audio';
import { placeholderScene } from './placeholder';
import { getLang, loadLang, num, picTitle, setLang, t, type Key, type Lang } from './i18n';
import { isLang, langInfo, langOfPath, langPath, matchLang } from './langs';
import {
  SIZES, decodeState, encodeState, loadPhoto, loadProgress, persistStorage, savePhoto, saveProgress, savedPlaced,
  type Current, type Progress,
} from './store';
import { dailyPieces, dailySeed, dateKey, dayNumber, pruneDaily, streak } from './daily';
import { SHARE_FRAME, composeShare } from './share';
import { initSync, login, logout, push, type SyncUser } from './sync';
import { FrameSampler, configureStats, rendererName, statError, statEvent, statSolve, watchErrors } from './stats';
import { closeStats, openStats, renderStats } from './statsPage';
import { detectGfx, rememberGfx, type Tier } from './gfx';
import { onTheme, setThemeMode, themeFrom, themeFromArgb, themeMode, type ThemeMode } from './theme';
import { installMode, onInstallChange, promptInstall, registerServiceWorker } from './install';

// Event codes from core/src/sim.rs (`ev`).
const EV = { PICKUP: 1, DROP: 2, SNAP: 3, IMPACT: 4, MAGNET: 5, EDGE: 6, COMPLETE: 7, PROGRESS: 8 } as const;
const MENU_PIECES = 4;

type Picture = { key: string; bitmap: ImageBitmap };
/** free: menu ladder; daily: today's puzzle, first time; replay: today's puzzle again. */
type Kind = 'free' | 'daily' | 'replay';
/** A picture from the build-time pack (/packs/) or the live pool the bot fills (/community/). */
type PackEntry = {
  id: string;
  title?: string;
  /** lofi, cozy, landscape, ukrainian, xmas (pack); community, curated (pool). */
  style?: string;
  by?: string | null;
  files: { webp2048: string; webp1024?: string; thumb?: string };
  added?: string;
  base: string;
};
/** Persisted on/off settings the toggle rows drive. ghostHere is the picture hint for the
 *  puzzle being played (free play and the daily keep separate keys). */
type ToggleKey = 'sound' | 'haptics' | 'ghost' | 'ghostDaily' | 'bg' | 'stats' | 'ghostHere';
const GHOST = 0.22;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const rand = () => (Math.random() * 2 ** 31) | 0;

const progress: Progress = loadProgress();
// Language: a language page (/uk/, /de/ …) shows its language for that visit, whatever was
// saved, so a link to it always shows what it promises. The root page shows the saved
// choice, else the browser's best match, and moves the address to that language's page.
// Only the language menu saves a choice.
const pathLang = langOfPath(location.pathname);
const startLang: Lang = pathLang ?? (isLang(progress.settings.lang) ? progress.settings.lang : matchLang(navigator.languages ?? []));
await loadLang(startLang).catch(() => {}); // unreachable chunk: English
setLang(startLang);
if (!pathLang && getLang() !== 'en') history.replaceState(history.state, '', langPath(getLang()) + location.search + location.hash);
configureStats({ enabled: progress.settings.stats !== false, lang: getLang() });
watchErrors();
statEvent({ type: 'open', vw: innerWidth, vh: innerHeight });

async function main() {
  const canvas = $<HTMLCanvasElement>('c');
  const fail = (e: unknown) => {
    const err = $('err');
    err.hidden = false;
    err.textContent = t('err.webgl');
    console.error(e);
  };
  try {
    await init();
  } catch (e) {
    statError('wasm-init-failed');
    return fail(e);
  }
  const glSafe = new URLSearchParams(location.search).get('gl') === 'safe';
  // Weak and software GPUs start on a cheaper tier; the frame-time ladder in the loop
  // steps further down (and remembers it) if frames still run long.
  const gfx = detectGfx();
  let tier: Tier = gfx.tier;
  let game: Game;
  try {
    game = new Game(canvas, glSafe, tier);
  } catch (e) {
    statError('webgl-unsupported');
    return fail(e);
  }
  canvas.addEventListener('webglcontextlost', () => statError('webgl-context-lost'));
  persistStorage();

  // ---- sizing ---------------------------------------------------------
  let dprCap = gfx.dpr;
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
      statError('image-load-failed');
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
  // A painted scene if the first picture cannot be fetched (offline, pack missing).
  let menuPic: Picture = (await loadPicture(nextPictureKey())) ?? (await loadPicture('scene:3'))!;
  let playPic: Picture | null = null;
  let playSeed = 0;
  const sizeIdx = () => Math.max(0, Math.min(SIZES.length - 1, Math.round(progress.size) || 0));
  const sizeNow = () => SIZES[sizeIdx()];
  let playPieces = sizeNow();
  let playKind: Kind = 'free';
  let playDay = '';
  let starting = false;
  // ---- stats for the puzzle on the table (kinds daily/free; replays are never reported) ----
  /** A new puzzle (not a restored one) waits for its first move to count as started. */
  let startPending = false;
  /** The picture hint was on at some point during this puzzle. */
  let hintUsed = false;
  const frameStats = new FrameSampler();
  const statKind = (): 'daily' | 'free' | null => (playKind === 'replay' ? null : playKind);
  /** What the stats get for a picture: never a file name, title or anything from a photo. */
  const statPicture = (key: string): string =>
    key === 'photo' ? 'photo'
    : key.startsWith('scene:') ? 'scene'
    : key.startsWith('daily:') ? statPicture(dailyKey(key.slice(6)))
    : key;
  /** Puzzles already reported as left in this page load (Exit, Continue, Exit again). */
  const abandoned = new Set<string>();
  /** The player leaves a started, unfinished puzzle (Exit, Restart). */
  function statAbandon() {
    const kind = statKind();
    if (mode !== 'play' || !kind || !game.started() || game.complete()) return;
    const id = `${kind}:${playPieces}:${playSeed}`;
    if (abandoned.has(id)) return;
    abandoned.add(id);
    statEvent({ type: 'abandon', kind, pieces: playPieces, secs: Math.min(172_800, Math.round(game.elapsed())) });
  }
  let loadMs: number | undefined;
  let renderer: string | undefined | null = null;
  function statPerf() {
    if (frameStats.sent) return;
    const sum = frameStats.summary();
    if (!sum) return;
    frameStats.sent = true;
    if (renderer === null) renderer = rendererName(canvas);
    statEvent({
      type: 'perf', pieces: playPieces, ftAvg: sum[0], ftP95: sum[1],
      dpr: Math.round(dpr() * 4) / 4, ...(loadMs !== undefined ? { loadMs } : {}),
      ...(renderer ? { renderer } : {}), safe: glSafe,
    });
  }
  let busy = false;
  /** Bumped whenever the menu preview is reloaded, so a stale "preview complete" does not
   *  start a puzzle for a picture that is no longer shown. */
  let menuGen = 0;
  type Sheet = 'settings' | 'pause' | 'gallery' | 'stats' | 'langs' | 'about';
  let sheetOpen: Sheet | null = null;
  /** The player picked a picture or size in this menu visit: Play becomes the main action
   *  and a saved run moves to the secondary link. */
  let wantNew = false;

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
  // The start screen's controls change height with the language, the saved run and the
  // daily's state: keep the preview framed between them.
  const menuRO = new ResizeObserver(() => { if (mode === 'menu' && !$('menu').hidden) applyInsets(2); });
  menuRO.observe(document.querySelector('.menu-top')!);
  menuRO.observe(document.querySelector('.menu-bottom')!);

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
    // A local save during the request (a solve, a best, a snapshot) is not in the merged copy:
    // applying it would erase that save. Drop the stale result; the save's own push follows.
    const sentAt = progress.updatedAt;
    const merged = await push(progress, () => progress.updatedAt === sentAt);
    if (progress.updatedAt !== sentAt) return persist();
    applyMerged(merged);
  }
  function applyMerged(merged: Progress) {
    if (merged === progress) return;
    // Another device's language choice follows only while this page shows the saved choice
    // (not a language page someone followed a link to).
    // (A device with no choice of its own yet follows too, unless it came in on a language page.)
    const showsSaved = progress.settings.lang === getLang() || (!isLang(progress.settings.lang) && !pathLang);
    Object.assign(progress, merged);
    saveProgress(progress); // local copy only: no push loop
    const l = progress.settings.lang;
    if (showsSaved && isLang(l) && l !== getLang()) void switchLang(l);
    else applySettings();
    if (mode === 'menu') renderMenu();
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

  /** The daily's piece count: the same for everyone that day, whatever the stepper says. */
  const dailySize = (day: string) => dailyPieces(day);

  /** Name shown under the preview. */
  function pictureTitle(key: string): string {
    if (key === 'photo') return t('pic.photo');
    if (key.startsWith('pack:')) {
      const e = allPictures.find((x) => x.id === key.slice(5));
      return (e && picTitle(e.id, e.title)) || t('pic.untitled');
    }
    return t('pic.scene');
  }

  /** Start screen: picture, piece count, the one main action, today's daily. */
  /** The start screen's picture title stays on one line beside its keys: narrower type first,
   *  then smaller, and only a title that still does not fit takes a second line. Never cut. */
  function fitTitle() {
    const el = $('picTitle');
    if (!el.clientWidth) return; // hidden: measured when the menu shows (renderMenu)
    el.classList.remove('tight', 'tighter', 'wrap');
    for (const c of ['tight', 'tighter', 'wrap']) {
      if (el.scrollWidth <= el.clientWidth + 1) return;
      el.classList.remove('tight', 'tighter');
      el.classList.add(c);
    }
  }
  /** The wordmark keeps to one line beside the keys: narrower, then smaller (CJK names have
   *  no width axis, so they only get smaller). */
  function fitWordmark() {
    const el = $('wordmark');
    if (!el.clientWidth) return;
    el.classList.remove('w1', 'w2', 'wrap');
    el.style.fontSize = '';
    for (const c of ['w1', 'w2']) {
      if (el.scrollWidth <= el.clientWidth + 1) return;
      el.classList.remove('w1');
      el.classList.add(c);
    }
    // A hyphenated name (Quebra-cabeça) breaks at its hyphen at full size instead.
    if (/-/.test(el.textContent ?? '')) {
      el.classList.remove('w2');
      el.classList.add('w1', 'wrap');
      if (el.scrollWidth <= el.clientWidth + 1) return;
    }
    let size = parseFloat(getComputedStyle(el).fontSize);
    while (el.scrollWidth > el.clientWidth + 1 && size > 24) {
      size -= 2;
      el.style.fontSize = `${size}px`;
    }
  }
  addEventListener('resize', fitTitle);
  addEventListener('resize', fitWordmark);
  void document.fonts.ready.then(fitWordmark);
  void document.fonts.ready.then(fitTitle);
  // fonts.ready can resolve before Roboto Flex swaps in (wider), and the keys beside the
  // wordmark change in number (Install): measure again whenever either happens.
  document.fonts.addEventListener('loadingdone', () => { fitWordmark(); fitTitle(); });
  new ResizeObserver(() => fitWordmark()).observe(document.querySelector('#menu .keys')!);
  function renderMenu() {
    $('picTitle').textContent = pictureTitle(menuPic.key);
    fitTitle();
    fitWordmark();
    const i = sizeIdx();
    $('sizeN').textContent = num(SIZES[i]);
    $<HTMLButtonElement>('sizeDown').disabled = i === 0;
    $<HTMLButtonElement>('sizeUp').disabled = i === SIZES.length - 1;
    const run = progress.current && savedPlaced(progress.current);
    const cont = run ? t('menu.continue', { placed: run[0], total: run[1] }) : '';
    const resumeFirst = !!run && !wantNew;
    $('play').textContent = resumeFirst ? cont : t('menu.play');
    $('play').dataset.action = resumeFirst ? 'resume' : 'play';
    const alt = $('playAlt');
    alt.hidden = !run;
    alt.textContent = resumeFirst ? t('menu.newPuzzle') : cont;
    alt.dataset.action = resumeFirst ? 'play' : 'resume';
    renderDaily();
  }

  function renderDaily() {
    const day = dateKey();
    if (progress.dailyRun && progress.dailyRun.image !== `daily:${day}`) progress.dailyRun = null; // yesterday's
    const done = progress.daily[day];
    const run = progress.dailyRun && savedPlaced(progress.dailyRun);
    const s = streak(progress.daily, day);
    const b = $('daily');
    b.classList.toggle('fresh', done === undefined);
    // The daily's own size is always on its main line: it does not follow the stepper above.
    const num = dayNumber(day);
    $('dailyTitle').textContent =
      done !== undefined ? t('menu.dailyDone', { time: fmt(done) })
      : run ? t('menu.dailyProgress', { num, placed: run[0], total: run[1] })
      : t('menu.dailyTitle', { num, n: dailySize(day) });
    $('dailySub').textContent = t(done !== undefined ? 'menu.dailyAgain' : run ? 'menu.dailyContinue' : 'menu.dailySub');
    const st = $('dailyStreak');
    st.hidden = s === 0;
    $('streakN').textContent = String(s);
    st.setAttribute('aria-label', t('menu.streak', { d: s }));
  }

  /** `fresh`: the player just picked this picture, so Play leads even with a saved run. */
  function enterMenu(fresh = false) {
    closeSheet();
    mode = 'menu';
    wantNew = fresh;
    menuGen++;
    $('menu').hidden = false;
    $('hud').hidden = true;
    $('card').hidden = true;
    $('pool').hidden = true;
    $('combo').hidden = true;
    hideTip();
    renderMenu();
    themeFrom(menuPic.key, menuPic.bitmap);
    applyGhost();
    applyInsets(0);
    game.load(menuPic.bitmap, MENU_PIECES, rand());
    game.preplace_all_but(Math.floor(Math.random() * MENU_PIECES));
    starting = false;
  }

  /** The preview's last piece went in: it shatters into the real puzzle. A saved run stays
   *  saved until the new puzzle has its first move (snapshot() replaces it then). */
  async function startFromPreview(gen: number) {
    // The 520 ms pause before this runs leaves time to pick something else from the menu.
    if (gen !== menuGen || starting || busy || sheetOpen || mode !== 'menu' || game.total() !== MENU_PIECES) return;
    starting = true;
    enterPlay('free', menuPic, sizeNow(), rand());
    startPending = true;
    game.load_from_preview(menuPic.bitmap, playPieces, playSeed);
    game.burst();
    sfx.burst();
    haptic('merge');
    resetHud();
    tutorialStart();
    menuPic = (await loadPicture(nextPictureKey())) ?? menuPic;
  }

  /** Makes `key` the start screen's picture (shuffle, gallery). Older picks that finish
   *  loading late are dropped. */
  let pickGen = 0;
  /** A picture can take a moment to arrive: after 250 ms, show the loading indicator. */
  let loadingN = 0;
  async function withLoading<T>(p: Promise<T>): Promise<T> {
    loadingN++;
    const timer = setTimeout(() => { if (loadingN) $('loading').hidden = false; }, 250);
    try {
      return await p;
    } finally {
      clearTimeout(timer);
      if (--loadingN === 0) $('loading').hidden = true;
    }
  }
  async function pickPicture(key: string) {
    if (starting || busy || mode !== 'menu') return;
    const gen = ++pickGen;
    const pic = await withLoading(loadPicture(key));
    if (!pic || gen !== pickGen || starting || mode !== 'menu') return;
    menuPic = pic;
    enterMenu(true);
  }

  function enterPlay(kind: Kind, pic: Picture, pieces: number, seed: number) {
    closeSheet();
    playKind = kind;
    playPic = pic;
    playPieces = pieces;
    playSeed = seed;
    shareFile = null;
    mode = 'play';
    startPending = false;
    hintUsed = false;
    frameStats.reset();
    $('menu').hidden = true;
    $('card').hidden = true;
    $('pool').hidden = true;
    $('hud').hidden = false;
    themeFrom(pic.key, pic.bitmap);
    applyGhost();
    applyInsets(0);
  }

  function startDirect(kind: Kind, pic: Picture, pieces: number, seed = rand()) {
    enterPlay(kind, pic, pieces, seed);
    startPending = true;
    game.load(pic.bitmap, pieces, seed);
    game.burst();
    sfx.burst();
    resetHud();
    tutorialStart();
  }

  /** Brings back a saved puzzle (free play or today's daily). */
  async function restoreRun(run: Current, kind: Kind): Promise<boolean> {
    const pic = await withLoading(loadPicture(run.image));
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
      const pic = await withLoading(loadPicture(`daily:${day}`));
      if (pic) startDirect(day in progress.daily ? 'replay' : 'daily', pic, dailySize(day), dailySeed(day));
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
  /** Once per player, in free play only: someone a while into a puzzle with little on the
   *  board and the picture hint off hears that it exists. Never repeats, never in the daily. */
  const query = new URLSearchParams(location.search);
  /** Seconds on the clock first; `?debug&hintAfter=N` shortens it for tests. */
  const HINT_AFTER = (query.has('debug') && Number(query.get('hintAfter'))) || 150;
  function maybeSuggestHint(secs: number) {
    if (secs < HINT_AFTER || progress.settings.hintTip || playKind !== 'free' || progress.settings.ghost) return;
    if (sheetOpen || !$('tip').hidden || game.complete() || game.placed() > game.total() * 0.4) return;
    progress.settings.hintTip = true;
    persist();
    showTip('tip.hint', 7000);
    const b = $('pauseBtn');
    b.classList.add('nudge');
    setTimeout(() => b.classList.remove('nudge'), 7000);
  }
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
    b.classList.toggle('long', text.length > 48);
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
            const gen = menuGen;
            setTimeout(() => void startFromPreview(gen), 520);
          } else {
            sfx.complete();
            haptic('complete');
            hideTip();
            const result = recordWin(a, b);
            const pic = playPic;
            // Not if the player left meanwhile (Pause on a solved puzzle goes to the menu).
            setTimeout(() => { if (mode === 'play' && playPic === pic && game.complete()) showCard(result); }, 1900);
          }
          break;
      }
    }
  }

  // ---- results --------------------------------------------------------
  type Result = {
    /** n: pieces actually cut; size: the size picked, which is what the player is told and
     *  what the bests are kept by (the cut only gets close to it, e.g. 100 on 4:3 is 12×8 = 96). */
    secs: number; combo: number; n: number; size: number; best: boolean;
    kind: Kind; day: string; streak: number;
  };
  let last: Result | null = null;

  function recordWin(secs: number, combo: number): Result {
    const kind = statKind();
    // A daily already solved (a run restored from another device after the solve) is a replay.
    if (kind && playPic && !(kind === 'daily' && playDay in progress.daily)) {
      statSolve({
        kind, pieces: playPieces, secs, combo, picture: statPicture(playPic.key),
        ...(kind === 'daily' ? { day: playDay } : {}), hint: hintUsed,
      });
    }
    statPerf();
    const n = game.total();
    // Kept by the size picked, so one record per size whatever the picture's shape. Builds
    // before 2026-12-08 keyed by the cut; where the two differ that old record is left alone.
    const prev = progress.bests[playPieces];
    const best = prev === undefined || secs < prev;
    if (best) progress.bests[playPieces] = Math.max(0.1, Math.round(secs * 10) / 10);
    progress.solved++;
    keepStorage();
    // Nothing is locked any more; the field stays in the synced document for older builds.
    const idx = SIZES.indexOf(playPieces);
    if (playKind === 'free' && idx >= 0 && idx === progress.unlocked && idx < SIZES.length - 1) progress.unlocked = idx + 1;
    if (playKind === 'free') progress.current = null;
    if (playKind === 'daily') {
      progress.dailyRun = null;
      if (!(playDay in progress.daily)) progress.daily[playDay] = Math.max(0.1, Math.round(secs * 10) / 10);
      pruneDaily(progress.daily);
    }
    persist();
    return {
      secs, combo, n, size: playPieces, best: best && prev !== undefined,
      kind: playKind, day: playDay, streak: streak(progress.daily, playDay),
    };
  }

  const isDaily = (r: Result) => r.kind !== 'free';
  /** The combo as shown: never more than the size the player is told (a 24 cut 5×5 can run ×25). */
  const shownCombo = (r: Result) => Math.min(r.combo, r.size);
  /** The size after the one just played (stays at the largest). */
  const nextSizeIdx = () => {
    const i = SIZES.indexOf(playPieces);
    return i < 0 ? sizeIdx() : Math.min(i + 1, SIZES.length - 1);
  };

  function showCard(r: Result) {
    last = r;
    // The time stands on its own line in the display style; the sentence stays one string.
    const [before, after = ''] = t('done.title', { time: '\u0000' }).split('\u0000');
    const time = document.createElement('span');
    time.className = 'done-time';
    time.textContent = fmt(r.secs);
    $('doneTitle').replaceChildren(before, time, after);
    const extra = $('doneExtra');
    if (isDaily(r)) {
      $('doneSummary').textContent = t('done.daily', { num: dayNumber(r.day), n: r.size, combo: shownCombo(r) });
      extra.hidden = false;
      extra.textContent = t('done.streak', { d: r.streak });
      // Daily: sharing is the next step; the menu is the way out.
      $('next').textContent = t('done.share');
      $('again').textContent = t('done.menu');
      $('share').hidden = true;
    } else {
      $('doneSummary').textContent = t('done.summary', { n: r.size, combo: shownCombo(r) });
      extra.hidden = !r.best;
      extra.textContent = r.best ? t('done.best') : '';
      $('next').textContent = t('done.next', { n: SIZES[nextSizeIdx()] });
      $('again').textContent = t('done.again');
      $('share').hidden = false;
    }
    $('poolOffer').hidden = playPic?.key !== 'photo';
    $('card').hidden = false;
    requestCapture(r);
  }

  // ---- public pool: the player's own photo, sent for review on request ----
  function openPool() {
    // A photo the pool would refuse: say so now, not after the form is filled in.
    if (playPic?.key === 'photo' && cropWidth(playPic.bitmap) < POOL_MIN_W) {
      statError('pool-too-small');
      banner(tooSmallText(playPic.bitmap));
      return;
    }
    $<HTMLInputElement>('poolConsent').checked = false;
    $<HTMLButtonElement>('poolSend').disabled = true;
    $('card').hidden = true;
    $('pool').hidden = false;
  }
  function closePool() {
    $('pool').hidden = true;
    $('card').hidden = false;
  }
  /** Narrowest 4:3 crop the pool takes (server/src/images.mjs MIN_W; keep the two equal). */
  const POOL_MIN_W = 640;
  /** Width of the centre 4:3 crop of `bmp`. */
  const cropWidth = (bmp: ImageBitmap) => Math.floor(Math.min(bmp.width, (bmp.height * 4) / 3));
  const tooSmallText = (bmp: ImageBitmap) => t('pool.tooSmall', { min: POOL_MIN_W, w: cropWidth(bmp) });
  /** Centre 4:3 crop, at most 2048 wide, re-encoded through a canvas (drops EXIF/GPS). */
  function poolImage(bmp: ImageBitmap): Promise<Blob> | null {
    let { width: w, height: h } = bmp;
    let sx = 0, sy = 0;
    if (w * 3 > h * 4) { sx = (w - (h * 4) / 3) / 2; w = (h * 4) / 3; } else { sy = (h - (w * 3) / 4) / 2; h = (w * 3) / 4; }
    if (w < POOL_MIN_W) return null;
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
          // 422 is any failed image check; only too_small means the size message.
          : res.status === 422 ? ((await res.json().catch(() => null))?.error === 'too_small' ? 'pool.tooSmall' : 'pool.failed')
          : res.status === 429 ? 'pool.limited'
          : 'pool.failed';
      }
    } catch (e) {
      console.error(e);
    }
    if (msg === 'pool.sent' || msg === 'pool.duplicate') $('poolOffer').hidden = true;
    if (msg === 'pool.tooSmall') statError('pool-too-small');
    else if (msg === 'pool.failed') statError('pool-failed');
    closePool();
    banner(msg === 'pool.tooSmall' ? tooSmallText(playPic.bitmap) : t(msg));
  }

  // ---- share picture: the finished board, cropped straight off the canvas ----
  let shareFile: File | null = null;
  let captureFor: Result | null = null;
  function requestCapture(r: Result) {
    shareFile = null;
    captureFor = r;
  }
  /**
   * Runs right after `game.render_clean()` (no confetti), while the WebGL buffer still
   * holds that frame: copies the board out at once (a 2D drawImage reads it synchronously).
   * The crop has the share card's frame shape and is centred on the board, sliding inside
   * the canvas where the board runs to its edge, so the card shows only real table around it.
   */
  function captureNow() {
    const r = captureFor;
    captureFor = null;
    if (!r) return;
    const box = game.pieces_rect();
    if (box.length < 4) return;
    const k = canvas.width / canvas.clientWidth;
    const pad = (box[2] - box[0]) * 0.06;
    // Board plus margin (a little more below, for its shadow), in device pixels.
    let w = (box[2] - box[0] + pad * 2) * k;
    let h = (box[3] - box[1] + pad * 2.6) * k;
    const cx = ((box[0] + box[2]) / 2) * k, cy = ((box[1] + box[3]) / 2 + pad * 0.3) * k;
    if (w / h < SHARE_FRAME) w = h * SHARE_FRAME; else h = w / SHARE_FRAME;
    const fit = Math.min(1, canvas.width / w, canvas.height / h);
    w = Math.floor(w * fit);
    h = Math.floor(h * fit);
    if (w < 8 || h < 8) return;
    const x0 = Math.round(Math.min(Math.max(0, cx - w / 2), canvas.width - w));
    const y0 = Math.round(Math.min(Math.max(0, cy - h / 2), canvas.height - h));
    const board = document.createElement('canvas');
    board.width = w;
    board.height = h;
    board.getContext('2d')!.drawImage(canvas, x0, y0, w, h, 0, 0, w, h);
    void composeShare(board, {
      heading: isDaily(r) ? t('menu.daily', { num: dayNumber(r.day) }) : t('title'),
      time: fmt(r.secs),
      stats: t('share.stats', { n: r.size, combo: shownCombo(r) }),
      extra: isDaily(r) ? t('menu.streak', { d: r.streak }) + '.' : undefined,
      footer: location.host,
    })
      .then((blob) => {
        if (last === r) shareFile = new File([blob], `jigsaw-${isDaily(r) ? dayNumber(r.day) : r.size}.jpg`, { type: 'image/jpeg' });
      })
      .catch((e) => console.error(e));
  }

  function shareText(r: Result) {
    return isDaily(r)
      ? t('done.dailyShareText', { num: dayNumber(r.day), time: fmt(r.secs), combo: shownCombo(r), d: r.streak })
      : t('done.shareText', { n: r.size, time: fmt(r.secs), combo: shownCombo(r) });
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
  /** Pointers the engine believes are down. One whose up never arrived (a system gesture, an
   *  app switch) would otherwise stay forever and stop every later touch from picking. */
  const down = new Set<number>();
  const release = (id: number) => {
    if (down.delete(id)) game.pointer_up(id);
  };
  canvas.addEventListener('pointerdown', (e) => {
    unlockAudio();
    // The primary pointer starts a new gesture: nothing else of it can still be down.
    if (e.isPrimary) for (const id of [...down]) if (id !== e.pointerId) release(id);
    down.add(e.pointerId);
    canvas.setPointerCapture(e.pointerId);
    const [x, y] = pos(e);
    downAt = { x, y, t: performance.now() };
    // On touch the held piece rides above the finger, so its shape stays visible.
    game.set_drag_offset(e.pointerType === 'touch' ? 30 : 0);
    game.pointer_down(e.pointerId, x, y);
    drain();
    e.preventDefault();
  });
  canvas.addEventListener('pointermove', (e) => {
    const [x, y] = pos(e);
    game.pointer_move(e.pointerId, x, y);
  });
  canvas.addEventListener('pointerup', (e) => {
    down.delete(e.pointerId);
    game.pointer_up(e.pointerId);
    // In the menu, a quick tap on the table sends the last piece home.
    const [x, y] = pos(e);
    if (mode === 'menu' && performance.now() - downAt.t < 260 && Math.hypot(x - downAt.x, y - downAt.y) < 10) {
      game.solve_one();
    }
    drain();
  });
  canvas.addEventListener('pointercancel', (e) => { down.delete(e.pointerId); game.pointer_up(e.pointerId); drain(); });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden || !down.size) return;
    for (const id of [...down]) release(id);
    drain();
  });
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const [x, y] = pos(e);
    game.wheel(x, y, e.deltaY);
  }, { passive: false });
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  document.addEventListener('gesturestart', (e) => e.preventDefault());

  // ---- settings: one set of toggle rows, shared by the Settings and Pause sheets ----
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const dailyKind = () => mode === 'play' && playKind !== 'free';
  const resolveKey = (k: ToggleKey) => (k === 'ghostHere' ? (dailyKind() ? 'ghostDaily' : 'ghost') : k);
  /** Each key's default when the saved document does not have it. */
  function settingOn(k: ToggleKey): boolean {
    const key = resolveKey(k);
    const v = progress.settings[key];
    return key === 'sound' || key === 'haptics' || key === 'bg' || key === 'stats' ? v !== false : v === true;
  }
  const TOGGLE_TEXT: Record<ToggleKey, [Key, Key | null]> = {
    sound: ['set.sound', null],
    haptics: ['set.haptics', null],
    ghost: ['set.ghost', 'set.ghostSub'],
    ghostHere: ['set.ghost', 'set.ghostSub'],
    ghostDaily: ['set.ghostDaily', null],
    bg: ['set.bg', null],
    stats: ['set.stats', 'set.statsSub'],
  };
  document.querySelectorAll<HTMLElement>('[data-toggles]').forEach((box) => {
    for (const k of box.dataset.toggles!.split(' ') as ToggleKey[]) {
      const [label, sub] = TOGGLE_TEXT[k];
      const b = document.createElement('button');
      b.className = 'toggle';
      b.setAttribute('role', 'switch');
      b.dataset.setting = k;
      const text = document.createElement('span');
      text.className = 'tg-text';
      const l = document.createElement('span');
      l.dataset.t = label;
      text.append(l);
      if (sub) {
        const s = document.createElement('small');
        s.dataset.t = sub;
        text.append(s);
      }
      const sw = document.createElement('i');
      sw.className = 'switch';
      sw.setAttribute('aria-hidden', 'true');
      sw.append(document.createElement('b'));
      b.append(text, sw);
      b.addEventListener('click', () => {
        const key = resolveKey(k);
        progress.settings[key] = !settingOn(k);
        persist();
        applySettings();
        click();
      });
      box.append(b);
    }
  });
  /** The picture hint for whatever is on the table (the menu preview follows free play). */
  function applyGhost() {
    const on = settingOn(dailyKind() ? 'ghostDaily' : 'ghost');
    if (on && mode === 'play') hintUsed = true;
    game.set_ghost(on ? GHOST : 0);
  }
  /** Pushes every setting to the engine and the toggle rows. */
  function applySettings() {
    configureStats({ enabled: settingOn('stats'), lang: getLang() });
    setSound(settingOn('sound'));
    setHaptics(settingOn('haptics'));
    applyGhost();
    game.set_background(settingOn('bg') && !reducedMotion.matches ? 1 : 0);
    document.documentElement.classList.toggle('calm', !settingOn('bg'));
    document.querySelectorAll<HTMLButtonElement>('[data-setting]').forEach((b) => {
      const k = b.dataset.setting as ToggleKey;
      const forcedOff = k === 'bg' && reducedMotion.matches;
      b.disabled = forcedOff;
      b.setAttribute('aria-checked', String(!forcedOff && settingOn(k)));
    });
    $('bgNote').hidden = !reducedMotion.matches;
    const tm = themeMode();
    document.querySelectorAll<HTMLElement>('[data-theme-mode]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.themeMode === tm)));
    renderLangUi();
  }
  /** Everything that names the current language: the menu key, the Settings row, the
   *  menu's current mark, the machine-translation note in About, the canonical link. */
  function renderLangUi() {
    const info = langInfo(getLang())!;
    $('langBtn').setAttribute('aria-label', t('lang.button', { name: info.name }));
    const name = $('langName');
    name.textContent = info.name;
    name.lang = info.tag;
    document.querySelectorAll<HTMLElement>('#langList [data-lang]').forEach((a) => {
      if (a.dataset.lang === getLang()) a.setAttribute('aria-current', 'true');
      else a.removeAttribute('aria-current');
    });
    $('langMachine').hidden = getLang() === 'en' || getLang() === 'uk';
    document.querySelector('link[rel="canonical"]')?.setAttribute('href', new URL(langPath(getLang()), location.origin).href);
  }
  reducedMotion.addEventListener('change', applySettings);
  setLang(getLang()); // labels for the rows built above
  applySettings();

  /** Shows another language; `url` moves the address to its page (push: a new history entry). */
  async function switchLang(l: Lang, url: 'push' | 'replace' | 'keep' = 'replace') {
    await loadLang(l).catch(() => {});
    setLang(l);
    if (url !== 'keep' && location.pathname !== langPath(getLang())) {
      history[url === 'push' ? 'pushState' : 'replaceState'](history.state, '', langPath(getLang()) + location.search + location.hash);
    }
    applySettings();
    renderSync(syncAvailable);
    if (mode === 'menu') renderMenu();
    if (sheetOpen === 'gallery') renderGallery();
    renderStats();
  }
  // The language menu is a list of real links (crawlable, and they work without the app);
  // the app takes the click, saves the choice and switches in place.
  document.querySelectorAll<HTMLAnchorElement>('#langList a[data-lang]').forEach((a) => a.addEventListener('click', (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    const l = a.dataset.lang;
    if (!isLang(l)) return;
    click();
    progress.settings.lang = l;
    persist();
    closeSheet();
    if (l !== getLang()) void switchLang(l, 'push');
  }));
  addEventListener('popstate', () => {
    const l = langOfPath(location.pathname) ?? 'en';
    if (l !== getLang()) void switchLang(l, 'keep');
  });
  document.querySelectorAll<HTMLElement>('[data-theme-mode]').forEach((b) => b.addEventListener('click', () => {
    click();
    setThemeMode(b.dataset.themeMode as ThemeMode);
    applySettings();
  }));
  onTheme((light) => game.set_theme(light));

  // ---- sheets: Settings, Pause, Gallery ---------------------------------
  // One open at a time, over a scrim that swallows taps meant for the table behind.
  let sheetFrom: HTMLElement | null = null;
  const focusables = (el: HTMLElement) =>
    [...el.querySelectorAll<HTMLElement>('button:not(:disabled), input, a[href], [tabindex="0"]')].filter((e) => e.getClientRects().length > 0);
  /** Language and About open from Settings as its sub-pages: closing one goes back there. */
  let parent: { sheet: Sheet; from: HTMLElement | null; row: HTMLElement } | null = null;
  function openSheet(id: Sheet) {
    const opener = document.activeElement as HTMLElement | null;
    const child = sheetOpen === 'settings' && (id === 'langs' || id === 'about');
    const back = child ? { sheet: 'settings' as Sheet, from: sheetFrom, row: opener! } : null;
    parent = null;
    closeSheet(false);
    parent = back;
    sheetFrom = opener;
    sheetOpen = id;
    $('scrim').hidden = false;
    const el = $(id);
    el.hidden = false;
    focusables(el).find((f) => !f.classList.contains('sheet-handle'))?.focus({ preventScroll: true });
  }
  function closeSheet(restoreFocus = true) {
    if (!sheetOpen) return;
    if (sheetOpen === 'pause') game.set_paused(false);
    if (sheetOpen === 'stats') closeStats();
    $(sheetOpen).hidden = true;
    $('scrim').hidden = true;
    sheetOpen = null;
    const back = parent;
    parent = null;
    if (back && restoreFocus) {
      openSheet(back.sheet);
      sheetFrom = back.from;
      back.row.focus({ preventScroll: true });
      return;
    }
    if (restoreFocus && sheetFrom?.isConnected && sheetFrom.offsetParent !== null) sheetFrom.focus({ preventScroll: true });
    sheetFrom = null;
  }
  // On click, not pointerdown: closing earlier would let the same tap land on what lies under
  // the scrim (the pause key, the gear) and open the sheet again.
  $('scrim').addEventListener('click', () => closeSheet());
  // Drag handles: tap closes (data-close); dragging down follows the finger and dismisses
  // past a quarter of the sheet or on a flick, otherwise it springs back.
  document.querySelectorAll<HTMLElement>('.sheet-handle').forEach((h) => {
    const sheet = h.closest<HTMLElement>('.sheet')!;
    let id = -1, y0 = 0, dy = 0, t0 = 0, dragged = false;
    h.addEventListener('pointerdown', (e) => {
      id = e.pointerId;
      y0 = e.clientY;
      dy = 0;
      t0 = performance.now();
      dragged = false;
      h.setPointerCapture(id);
      sheet.classList.remove('settle');
      sheet.classList.add('dragging');
    });
    h.addEventListener('pointermove', (e) => {
      if (e.pointerId !== id) return;
      dy = Math.max(0, e.clientY - y0);
      if (dy > 6) dragged = true;
      sheet.style.transform = dy ? `translateY(${dy}px)` : '';
    });
    const end = (e: PointerEvent) => {
      if (e.pointerId !== id) return;
      id = -1;
      sheet.classList.remove('dragging');
      const flick = dy / Math.max(1, performance.now() - t0) > 0.6;
      if (dragged && (dy > sheet.offsetHeight * 0.25 || flick)) {
        sheet.style.transform = '';
        click();
        closeSheet();
      } else {
        sheet.classList.add('settle');
        sheet.style.transform = '';
      }
    };
    h.addEventListener('pointerup', end);
    h.addEventListener('pointercancel', end);
    // A drag is not a tap: keep data-close from acting on the click that follows it.
    h.addEventListener('click', (e) => {
      if (dragged) e.stopImmediatePropagation();
      dragged = false;
    });
  });
  document.querySelectorAll<HTMLElement>('[data-close]').forEach((b) => b.addEventListener('click', () => { click(); closeSheet(); }));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (sheetOpen) closeSheet();
      else if (mode === 'play' && $('card').hidden && $('pool').hidden) openPause();
      else return;
      e.preventDefault();
    } else if (e.key === 'Tab' && sheetOpen) {
      // Keep keyboard focus inside the open sheet.
      const f = focusables($(sheetOpen));
      if (!f.length) return;
      const i = f.indexOf(document.activeElement as HTMLElement);
      if (e.shiftKey && i <= 0) { f[f.length - 1].focus(); e.preventDefault(); }
      else if (!e.shiftKey && i === f.length - 1) { f[0].focus(); e.preventDefault(); }
    }
  });

  // ---- start screen -----------------------------------------------------
  const on = (id: string, fn: () => void) => $(id).addEventListener('click', () => { click(); fn(); });
  on('settingsBtn', () => openSheet('settings'));
  const showLangs = () => {
    openSheet('langs');
    $('langList').querySelector<HTMLElement>('[aria-current="true"]')?.scrollIntoView({ block: 'center' });
  };
  on('langBtn', showLangs);
  on('langRow', showLangs);
  on('aboutRow', () => openSheet('about'));
  const showStats = () => {
    openSheet('stats');
    void openStats($('statsBody'));
  };
  on('statsBtn', showStats);
  on('statsLink', showStats);
  on('shuffle', () => void pickPicture(nextPictureKey()));
  on('galleryBtn', () => {
    renderGallery();
    openSheet('gallery');
    $('galList').querySelector<HTMLElement>('[aria-current="true"]')?.scrollIntoView({ block: 'center' });
  });
  const step = (d: number) => {
    const i = Math.max(0, Math.min(SIZES.length - 1, sizeIdx() + d));
    if (i === sizeIdx()) return;
    progress.size = i;
    wantNew = true;
    persist();
    renderMenu();
    const out = $('sizeN');
    out.classList.remove('bump');
    void out.offsetWidth;
    out.classList.add('bump');
  };
  on('sizeDown', () => step(-1));
  on('sizeUp', () => step(1));
  const menuAction = (el: HTMLElement) => {
    if (el.dataset.action === 'resume') return void resume();
    // Play: send the preview's last piece home; the preview completing starts the puzzle.
    if (starting || busy) return;
    // Already complete (its start was held back by an open sheet): start straight away.
    if (game.complete()) return void startFromPreview(menuGen);
    game.solve_one();
    drain();
  };
  on('play', () => menuAction($('play')));
  on('playAlt', () => menuAction($('playAlt')));
  on('daily', () => void playDaily());

  // ---- picture gallery ----------------------------------------------------
  const STYLE_KEYS: Record<string, Key> = {
    lofi: 'style.lofi', cozy: 'style.cozy', landscape: 'style.landscape', ukrainian: 'style.ukrainian',
    xmas: 'style.xmas', community: 'style.community', curated: 'style.curated',
  };
  function tile(label: string, current: boolean, onPick: () => void, img?: string, sub?: string): HTMLButtonElement {
    const b = document.createElement('button');
    b.className = 'tile';
    if (current) b.setAttribute('aria-current', 'true');
    const frame = document.createElement('span');
    frame.className = 'tile-img';
    if (img) {
      const i = document.createElement('img');
      i.loading = 'lazy';
      i.decoding = 'async';
      i.width = 160;
      i.height = 120;
      i.alt = '';
      i.src = img;
      i.addEventListener('error', () => i.remove());
      frame.append(i);
    } else {
      frame.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" d="M4 8.5C4 7.1 5.1 6 6.5 6h1.7l1.3-2h5l1.3 2h1.7C18.9 6 20 7.1 20 8.5v8c0 1.4-1.1 2.5-2.5 2.5h-11C5.1 19 4 17.9 4 16.5z"/><circle cx="12" cy="12.5" r="3.2" fill="none"/></svg>';
    }
    const name = document.createElement('span');
    name.className = 'tile-name';
    name.textContent = label;
    b.append(frame, name);
    if (sub) {
      const s = document.createElement('small');
      s.textContent = sub;
      b.append(s);
    }
    b.addEventListener('click', () => { click(); onPick(); });
    return b;
  }
  /** Every free-play picture by style (dated Christmas pictures only once their day has
   *  come), plus the player's own photo. Built on each open: the day may have changed. */
  function renderGallery() {
    const list = $('galList');
    list.replaceChildren();
    const groups = new Map<string, PackEntry[]>();
    for (const e of freePack()) {
      const g = e.style && Object.prototype.hasOwnProperty.call(STYLE_KEYS, e.style) ? e.style : 'other';
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g)!.push(e);
    }
    const section = (heading: string | null, tiles: HTMLElement[]) => {
      if (heading) {
        const h = document.createElement('h3');
        h.textContent = heading;
        list.append(h);
      }
      const grid = document.createElement('div');
      grid.className = 'tiles';
      grid.append(...tiles);
      list.append(grid);
    };
    const pick = (key: string) => { closeSheet(); void pickPicture(key); };
    section(null, [tile(t('gallery.photo'), menuPic.key === 'photo', () => { closeSheet(); $<HTMLInputElement>('file').click(); }, undefined, t('gallery.photoHint'))]);
    for (const [g, entries] of groups) {
      section(t(STYLE_KEYS[g] ?? 'style.other'), entries.map((e) => {
        const thumb = e.files.thumb ?? e.files.webp1024 ?? e.files.webp2048;
        const key = `pack:${e.id}`;
        return tile(picTitle(e.id, e.title) || t('pic.untitled'), menuPic.key === key, () => pick(key), `${e.base}${thumb}`, e.by ? t('gallery.by', { name: e.by }) : undefined);
      }));
    }
  }

  $<HTMLInputElement>('file').addEventListener('change', async (e) => {
    const input = e.target as HTMLInputElement;
    const f = input.files?.[0];
    input.value = '';
    if (!f || mode !== 'menu') return;
    try {
      const raw = await createImageBitmap(f);
      const bitmap = await fitBitmap(raw);
      raw.close();
      // A puzzle may have started while the photo decoded.
      if (mode !== 'menu' || starting) return;
      menuPic = { key: 'photo', bitmap };
      // Keep the downscaled picture, not a 10 MB camera original.
      void encode(bitmap, 'image/jpeg', 0.9).then(savePhoto).catch(() => {});
      enterMenu(true);
    } catch (err) {
      statError('photo-decode-failed');
      banner(t('banner.photoFailed'));
      console.error(err);
    }
  });

  // ---- pause ----------------------------------------------------------------
  function openPause() {
    if (mode !== 'play') return;
    if (game.complete()) return void enterMenu(); // solved: nothing to pause
    game.set_paused(true);
    // Only promise a save that snapshot() will really make.
    $('pauseSaved').hidden = !(game.started() && playKind !== 'replay');
    applySettings(); // the hint row follows the kind of puzzle on the table
    openSheet('pause');
  }
  on('pauseBtn', openPause);
  on('recentre', () => {
    closeSheet();
    game.refit();
  });
  on('restart', () => {
    if (!playPic) return;
    if (game.placed() > 0 && !confirm(t('pause.confirmRestart'))) return;
    closeSheet();
    statAbandon();
    // Drop the saved copy now, so leaving before the first move does not bring it back. An
    // untouched new puzzle has no copy yet: the saved run is an older one, and it stays.
    if (game.started()) {
      if (playKind === 'free') progress.current = null;
      else if (playKind === 'daily') progress.dailyRun = null;
      persist();
    }
    // Free play gets a new cut; the daily keeps the cut everyone else plays.
    startDirect(playKind, playPic, playPieces, playKind === 'free' ? rand() : playSeed);
  });
  on('exit', () => {
    closeSheet();
    statAbandon();
    snapshot();
    enterMenu();
  });

  // ---- results card -----------------------------------------------------
  on('next', () => {
    if (last && isDaily(last)) return void share();
    progress.size = nextSizeIdx();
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

  // ---- Install app: a key on the start screen and a row in Settings, shown only where the
  // browser can install it now (its prompt) or on iPhone/iPad (the Share-menu steps).
  function renderInstall() {
    const m = installMode();
    $('installBtn').hidden = !m;
    $('installRow').hidden = !m;
  }
  async function doInstall() {
    const m = installMode();
    if (m === 'prompt') await promptInstall();
    else if (m === 'ios') banner(t('install.ios'));
  }
  on('installBtn', () => void doInstall());
  on('installRow', () => {
    closeSheet();
    void doInstall();
  });
  onInstallChange(renderInstall);
  addEventListener('appinstalled', () => banner(t('install.done')));
  renderInstall();
  registerServiceWorker();

  // ---- Telegram login (Settings): offered only when the server has it configured.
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
    if (user) await pushNow();
  });

  // A day can roll over while the menu sits open.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    game.redraw(); // the browser may have dropped the canvas while hidden
    if (mode === 'menu') renderMenu();
  });

  enterMenu();

  // ---- loop -----------------------------------------------------------
  const debug = new URLSearchParams(location.search).has('debug');
  const dbg = $('debug');
  dbg.hidden = !debug;
  if (debug) Object.assign(window, { __game: game, __progress: progress, __share: () => shareFile, __theme: themeFromArgb, __audio: audioState });
  let lastT = performance.now();
  let frames = 0, acc = 0, worst = 0;
  let slowAvg = 16, slowFor = 0;
  // Adaptive quality. Each step down is a trial: if frames do not get clearly shorter
  // (a 30 Hz display or a battery saver, not a slow GPU), it is undone and adapting stops.
  let trial: { undo: () => void; before: number; sum: number; n: number } | null = null;
  let adaptDone = gfx.forced;
  /** Frames in the current slow stretch: their plain mean is the "before" of a trial. */
  let slowN = 0;
  let drawnSeen = 0, drewLast = false;
  /** The next cheaper setting, or null when there is none worth taking: pixels to 1x, then the tier, then below 1x. */
  function stepDown(ft: number): (() => void) | null {
    const d = dpr(), t0 = tier, cap0 = dprCap;
    if (d > 1) dprCap = Math.max(1, d - 0.5);
    else if (tier > 0) game.set_quality(--tier);
    // Below 1x the picture goes soft: only when it is otherwise under ~25 fps.
    else if (d > 0.5 && ft > 40) dprCap = d - 0.25;
    else return null;
    if (dprCap !== cap0) fit();
    return () => {
      if (tier !== t0) game.set_quality((tier = t0));
      if (dprCap !== cap0) { dprCap = cap0; fit(); }
    };
  }
  const ring = $('ring') as unknown as SVGCircleElement;
  const comboEl = $('combo');

  function loop(now: number) {
    const raw = now - lastT;
    const dt = Math.min(raw, 50);
    lastT = now;
    // Only frames that followed a real draw say anything about the GPU (still scenes
    // are skipped); a long gap is a hitch or a hidden tab, capped so it cannot dominate.
    if (!adaptDone && drewLast && !document.hidden && raw < 1000) {
      const ft = Math.min(raw, 250);
      if (trial) {
        // Skip the first frames after a step (resized buffers, a new shadow map).
        if (++trial.n > 4) trial.sum += ft;
        if (trial.n >= 24) {
          const after = trial.sum / (trial.n - 4);
          const slow = trial.before >= 45;
          if (after > trial.before * 0.88 && !slow) {
            // No gain near 30 fps: a capped display, not a slow GPU. Put it back.
            trial.undo();
            adaptDone = true;
          } else {
            // Slower than any display cap: keep every saving, even a small one.
            // Remembered for the next visit only on strong evidence; a milder case
            // (which load jank can fake) is simply measured again.
            if (slow) rememberGfx(tier, dprCap);
            slowAvg = after;
          }
          trial = null;
          slowFor = slowN = 0;
        }
      } else {
        slowAvg += (ft - slowAvg) * 0.05;
        if (slowAvg > 24) { slowFor += ft; slowN++; } else slowFor = slowN = 0;
        if (slowFor > 1500) {
          const before = slowFor / slowN;
          const undo = stepDown(before);
          if (undo) trial = { undo, before, sum: 0, n: 0 };
          slowFor = slowN = 0;
        }
      }
    }
    // The share picture: a clean frame (no confetti) read back at once; the frame below draws over it.
    if (captureFor) {
      game.render_clean();
      captureNow();
    }
    const t0 = performance.now();
    game.frame(dt);
    const drawn = game.frames_drawn();
    drewLast = drawn !== drawnSeen;
    drawnSeen = drawn;
    if (loadMs === undefined) loadMs = Math.min(120_000, Math.round(performance.now()));
    drain();

    if (mode === 'play') {
      if (startPending && game.started()) {
        startPending = false;
        const kind = statKind();
        if (kind) {
          statEvent({ type: 'start', kind, pieces: playPieces });
          abandoned.delete(`${kind}:${playPieces}:${playSeed}`); // a new run of the same cut
        }
      }
      // Frame times while actually playing (not paused, not on the results card).
      if (!document.hidden && !sheetOpen && game.started() && !game.complete() && raw < 1000) {
        frameStats.add(raw);
        if (frameStats.span > 20_000) statPerf();
      }
      const s = Math.floor(game.elapsed());
      if (s !== shownSec) {
        shownSec = s;
        $('timer').textContent = fmt(s);
        maybeSuggestHint(s);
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
        dbg.textContent = `${Math.round((frames * 1000) / acc)} fps, worst ${worst.toFixed(1)} ms, ${game.total()} pieces, tier ${tier} (${gfx.why}), ${dpr()}x, avg ${slowAvg.toFixed(0)} ms${adaptDone ? ', settled' : ''}`;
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
