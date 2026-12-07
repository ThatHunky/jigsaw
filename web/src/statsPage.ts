// The public stats sheet: a map of Ukraine shaded by solves or speed, today's daily and times
// by size, from GET /api/stats/public (server/README.md, "Stats"). Every failure ends in a
// quiet "not available" state, never a console error.

import { dateKey, dayNumber } from './daily';
import { num as fmtNum, regionTitle, t, type Key } from './i18n';
import { SIZES } from './store';

type Times = { solves: number; median: number | null; best?: number | null };
type RegionStats = {
  solves: number;
  pace: number | null;
  sizes?: Record<string, { solves: number; median: number | null }>;
  cities?: { name: string; solves: number }[];
};
type PublicStats = {
  v: 1;
  minSolves?: number;
  attribution?: { text: string; url: string; licence?: string }[];
  totals: { solves: number; today: number; daily?: number };
  sizes?: Record<string, Times>;
  regions?: Record<string, RegionStats>;
  outside?: { solves: number; pace?: number | null };
  unknown?: { solves: number; pace?: number | null };
  daily?: {
    day: string;
    pieces: number;
    solves: number;
    median: number | null;
    best: number | null;
    regions?: Record<string, Times>;
  };
};
type MapData = {
  viewBox: string;
  attribution?: string;
  sourceUrl?: string;
  regions: Record<string, { name_en: string; name_uk: string; d: string; c: [number, number] }>;
};

const SVG = 'http://www.w3.org/2000/svg';
/** Kyiv city and Sevastopol are a few px across: they get a marker at their label point. */
const TINY = new Set(['UA-30', 'UA-40']);
/** One sequential ramp from the colour scheme (primary palette, tone rising step by step;
 *  set by theme.ts, fallback in style.css). */
const RAMP = [0, 1, 2, 3, 4].map((i) => `var(--st-ramp-${i})`);

let body: HTMLElement;
let data: PublicStats | null = null;
let fetchedAt = 0;
let state: 'idle' | 'loading' | 'ready' | 'unavailable' = 'idle';
let map: MapData | null = null;
let mapLoad: Promise<MapData | null> | null = null;
let metric: 'solves' | 'pace' = 'solves';
let selected: string | null = null;
let isOpen = false;

const num = (n: number) => fmtNum(n);
const dash = '—';
function time(s: number | null | undefined): string {
  if (s === null || s === undefined) return dash;
  const r = Math.round(s), h = Math.floor(r / 3600), m = Math.floor((r % 3600) / 60), sec = String(r % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
const regionName = (code: string) => {
  const r = map?.regions[code];
  return r ? regionTitle(code, r.name_en) : code;
};

function loadMap(): Promise<MapData | null> {
  mapLoad ??= fetch('/ua-regions.json')
    .then((r) => (r.ok && r.headers.get('content-type')?.includes('json') ? r.json() : null))
    .then((m) => (m && m.regions && typeof m.viewBox === 'string' ? (m as MapData) : null))
    .catch(() => null)
    .then((m) => {
      if (!m) mapLoad = null; // try again next time
      return m;
    });
  return mapLoad;
}

async function loadStats(): Promise<PublicStats | null> {
  try {
    const r = await fetch(`/api/stats/public?day=${dateKey()}`, { cache: 'no-cache' });
    if (!r.ok || !r.headers.get('content-type')?.includes('json')) return null;
    const d = await r.json();
    return d && d.v === 1 && d.totals && typeof d.totals.solves === 'number' ? (d as PublicStats) : null;
  } catch {
    return null;
  }
}

/** Opens the sheet's content: cached for a minute, then fetched again. */
export async function openStats(container: HTMLElement) {
  body = container;
  isOpen = true;
  if (state === 'loading') return render();
  if (data && Date.now() - fetchedAt < 60_000) {
    state = 'ready';
    return render();
  }
  state = 'loading';
  render();
  const [d, m] = await Promise.all([loadStats(), loadMap()]);
  map = m;
  data = d;
  fetchedAt = d ? Date.now() : 0;
  state = d ? 'ready' : 'unavailable';
  if (isOpen) render();
}
export function closeStats() {
  isOpen = false;
}
/** Re-renders in place (language switch). */
export function renderStats() {
  if (isOpen) render();
}

function render() {
  const scrollTop = body.scrollTop;
  body.replaceChildren();
  if (state === 'loading') {
    const box = el('div', 'st-loading');
    const ind = el('div', 'md-loading');
    ind.setAttribute('aria-hidden', 'true');
    ind.append(el('i'));
    box.append(ind, el('p', 'st-state', t('stats.loading')));
    body.append(box);
    return;
  }
  if (state === 'unavailable' || !data) {
    const p = el('p', 'st-state', t('stats.unavailable'));
    const retry = el('button', 'btn text', t('stats.retry'));
    retry.addEventListener('click', () => { state = 'idle'; void openStats(body); });
    body.append(p, retry);
    return;
  }
  const d = data;
  const empty = d.totals.solves === 0;
  if (empty) body.append(el('p', 'st-state', t('stats.empty')));
  else body.append(el('p', 'st-totals', t('stats.totals', { all: num(d.totals.solves), today: num(d.totals.today) })));

  if (map) {
    if (!empty) body.append(metricSwitch());
    body.append(mapView(d, map, empty));
    if (!empty) body.append(legend(d), detail(d));
  }
  if (!empty) {
    body.append(el('p', 'st-else', t('stats.elsewhere', { out: num(d.outside?.solves ?? 0), unk: num(d.unknown?.solves ?? 0) })));
  }
  body.append(el('p', 'st-note', t('stats.approx')));
  if (!empty) body.append(...dailyBlock(d), ...sizesBlock(d));
  body.append(credits(d));
  body.scrollTop = scrollTop;
}

function metricSwitch() {
  const wrap = el('div', 'st-metric');
  const seg = el('div', 'cbg');
  seg.setAttribute('role', 'group');
  seg.setAttribute('aria-label', t('stats.metric'));
  for (const [m, key] of [['solves', 'stats.solves'], ['pace', 'stats.speed']] as const) {
    const b = el('button', '', t(key));
    b.setAttribute('aria-pressed', String(metric === m));
    b.addEventListener('click', () => {
      metric = m;
      render();
      body.querySelector<HTMLElement>(`.st-metric [aria-pressed="true"]`)?.focus();
    });
    seg.append(b);
  }
  wrap.append(seg, el('p', 'st-explain', t(metric === 'solves' ? 'stats.solvesExplain' : 'stats.speedExplain')));
  return wrap;
}

/** Fill for a region: ramp index, 'none' (no solves) or 'few' (solves, but too few to time). */
function scaleFor(d: PublicStats) {
  const regs = d.regions ?? {};
  if (metric === 'solves') {
    const max = Math.max(1, ...Object.values(regs).map((r) => r.solves));
    return (r?: RegionStats): number | 'none' | 'few' => {
      if (!r || r.solves <= 0) return 'none';
      if (max <= 1) return RAMP.length - 1;
      return Math.min(RAMP.length - 1, Math.floor((Math.log(r.solves) / Math.log(max)) * RAMP.length));
    };
  }
  const paces = Object.values(regs).map((r) => r.pace).filter((p): p is number => typeof p === 'number');
  const lo = Math.min(...paces), hi = Math.max(...paces);
  return (r?: RegionStats): number | 'none' | 'few' => {
    if (!r || r.solves <= 0) return 'none';
    if (typeof r.pace !== 'number') return 'few';
    if (hi - lo < 0.005) return Math.floor(RAMP.length / 2);
    // Faster (lower pace) is the stronger colour.
    return Math.min(RAMP.length - 1, Math.floor(((hi - r.pace) / (hi - lo)) * RAMP.length));
  };
}
const fillOf = (s: number | 'none' | 'few') => (s === 'none' ? 'var(--st-none)' : s === 'few' ? 'url(#st-few)' : RAMP[s]);

function regionLabel(d: PublicStats, code: string) {
  const r = d.regions?.[code];
  if (!r) return t('stats.regionNone', { name: regionName(code) });
  return t('stats.regionLabel', { name: regionName(code), n: num(r.solves) });
}

function mapView(d: PublicStats, m: MapData, empty: boolean) {
  const wrap = el('div', 'st-map');
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', m.viewBox);
  svg.setAttribute('role', 'group');
  svg.setAttribute('aria-label', t('stats.mapLabel'));
  const scale = scaleFor(d);
  // "Too few to time": hatched, so it never reads as a step of the colour ramp.
  svg.innerHTML =
    '<defs><pattern id="st-few" width="9" height="9" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">' +
    '<rect width="9" height="9" style="fill:var(--st-few-b)"/><rect width="3.5" height="9" style="fill:var(--st-few-a)"/></pattern></defs>';
  const pick = (code: string) => {
    if (empty) return;
    selected = selected === code ? null : code;
    render();
    body.querySelector<SVGElement>(`[data-code="${code}"][tabindex="0"]`)?.focus({ preventScroll: true });
  };
  const target = (node: SVGElement, code: string) => {
    if (empty) return;
    node.setAttribute('tabindex', '0');
    node.setAttribute('role', 'button');
    node.setAttribute('aria-label', regionLabel(d, code));
    node.setAttribute('aria-pressed', String(selected === code));
    node.addEventListener('click', () => pick(code));
    node.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(code); }
    });
    // The focus outline is drawn again on top, so neighbours later in the map do not cover it.
    node.addEventListener('focus', () => {
      svg.querySelector('.st-focus')?.remove();
      if (!node.matches(':focus-visible')) return;
      const ring = node.cloneNode() as SVGElement;
      for (const a of ['tabindex', 'role', 'aria-label', 'aria-pressed']) ring.removeAttribute(a);
      ring.setAttribute('aria-hidden', 'true');
      ring.setAttribute('class', 'st-focus');
      svg.append(ring);
    });
    node.addEventListener('blur', () => svg.querySelector('.st-focus')?.remove());
  };
  const markers: SVGElement[] = [];
  for (const [code, r] of Object.entries(m.regions)) {
    const p = document.createElementNS(SVG, 'path');
    p.setAttribute('d', r.d);
    p.setAttribute('fill-rule', 'evenodd');
    p.style.fill = fillOf(scale(d.regions?.[code]));
    p.dataset.code = code;
    p.classList.add('st-region');
    if (selected === code) p.classList.add('sel');
    if (TINY.has(code)) {
      // The shape itself is too small to hit: the marker is the target.
      p.setAttribute('aria-hidden', 'true');
      p.addEventListener('click', () => pick(code));
      // Kyiv: a visible dot. Sevastopol has none, so it does not stand out from Crimea; its
      // own small shape still shows its colour. Both get an invisible circle for taps and focus.
      const capital = code === 'UA-30';
      if (capital) {
        const dot = document.createElementNS(SVG, 'circle');
        dot.setAttribute('cx', String(r.c[0]));
        dot.setAttribute('cy', String(r.c[1]));
        dot.setAttribute('r', '13');
        dot.style.fill = fillOf(scale(d.regions?.[code]));
        dot.setAttribute('aria-hidden', 'true');
        dot.classList.add('st-marker');
        markers.push(dot);
      }
      const hit = document.createElementNS(SVG, 'circle');
      hit.setAttribute('cx', String(r.c[0]));
      hit.setAttribute('cy', String(r.c[1]));
      // Kyiv: about 44 CSS px across on a phone. Sevastopol: smaller, so taps on Crimea stay Crimea's.
      hit.setAttribute('r', capital ? '72' : '34');
      hit.dataset.code = code;
      hit.classList.add('st-region', 'st-hit');
      if (selected === code) hit.classList.add('sel');
      target(hit, code);
      markers.push(hit);
    } else {
      target(p, code);
    }
    svg.append(p);
  }
  svg.append(...markers); // on top of everything
  // The selected outline drawn again on top (a copy, so the tab order stays put), so its
  // stroke is not covered by neighbours.
  const sel = selected && (TINY.has(selected)
    ? markers.find((m) => m.classList.contains('st-marker') && m.nextElementSibling?.getAttribute('data-code') === selected)
      ?? svg.querySelector<SVGElement>(`path[data-code="${selected}"]`)
    : svg.querySelector<SVGElement>(`.sel[tabindex]`));
  if (sel) {
    const ring = sel.cloneNode() as SVGElement;
    for (const a of ['tabindex', 'role', 'aria-label', 'aria-pressed']) ring.removeAttribute(a);
    ring.setAttribute('aria-hidden', 'true');
    ring.setAttribute('class', 'st-outline');
    svg.append(ring);
  }
  wrap.append(svg);
  return wrap;
}

function legend(d: PublicStats) {
  const box = el('div', 'st-legend');
  box.setAttribute('aria-hidden', 'true'); // the numbers are in the detail panel and labels
  const ramp = el('div', 'st-ramp');
  const lo = el('span', '', t(metric === 'solves' ? 'stats.fewer' : 'stats.slower'));
  const bar = el('span', 'st-bar');
  for (const c of RAMP) {
    const s = el('i');
    s.style.background = c;
    bar.append(s);
  }
  const hi = el('span', '', t(metric === 'solves' ? 'stats.more' : 'stats.faster'));
  ramp.append(lo, bar, hi);
  const keys = el('div', 'st-keys');
  const key = (cls: string, k: Key) => {
    const s = el('span');
    s.append(el('i', cls), document.createTextNode(t(k)));
    return s;
  };
  keys.append(key('none', 'stats.noData'));
  if (metric === 'pace' && Object.values(d.regions ?? {}).some((r) => r.solves > 0 && r.pace === null)) keys.append(key('few', 'stats.fewTimes'));
  box.append(ramp, keys);
  return box;
}

function paceText(p: number) {
  const pct = Math.round(Math.abs(1 - p) * 100);
  const how = pct < 2 ? t('stats.paceSame') : t(p < 1 ? 'stats.paceFaster' : 'stats.paceSlower', { p: pct });
  return `${num(p)}× · ${how}`;
}

function sizeTable(rows: [number, number | null, number | null, number | null | undefined][], withBest: boolean) {
  const table = el('table', 'st-table');
  const head = el('tr');
  const cols: Key[] = ['stats.colPieces', 'stats.colSolved', 'stats.colMedian', ...(withBest ? ['stats.colBest' as Key] : [])];
  for (const k of cols) {
    const th = el('th', '', t(k));
    th.scope = 'col';
    head.append(th);
  }
  const thead = el('thead');
  thead.append(head);
  const tb = el('tbody');
  for (const [n, solves, median, best] of rows) {
    const tr = el('tr');
    const th = el('th', '', String(n));
    th.scope = 'row';
    tr.append(th, el('td', '', solves ? num(solves) : dash), el('td', '', time(median)));
    if (withBest) tr.append(el('td', '', time(best)));
    tb.append(tr);
  }
  table.append(thead, tb);
  return table;
}

function detail(d: PublicStats) {
  const box = el('div', 'st-detail');
  box.setAttribute('aria-live', 'polite');
  if (!selected) {
    box.append(el('p', 'st-hint', t('stats.tapRegion')));
    return box;
  }
  const r = d.regions?.[selected];
  box.append(el('h4', '', regionName(selected)));
  if (!r) {
    box.append(el('p', '', t('stats.regionEmpty')));
    return box;
  }
  box.append(el('p', 'st-big', t('stats.solvedN', { n: num(r.solves) })));
  box.append(el('p', '', typeof r.pace === 'number' ? paceText(r.pace) : t('stats.paceNull')));
  const sizes = Object.entries(r.sizes ?? {})
    .map(([k, v]) => [Number(k), v.solves, v.median, null] as [number, number, number | null, null])
    .filter(([n]) => SIZES.includes(n))
    .sort((a, b) => a[0] - b[0]);
  if (sizes.length) box.append(sizeTable(sizes, false));
  const cities = (r.cities ?? []).filter((c) => c && typeof c.name === 'string');
  if (cities.length) {
    box.append(el('p', 'st-cities', `${t('stats.cities')}: ${cities.map((c) => `${c.name} ${num(c.solves)}`).join(' · ')}`));
  }
  return box;
}

function dailyBlock(d: PublicStats): HTMLElement[] {
  const dy = d.daily;
  if (!dy) return [];
  const h = el('h3', '', t('stats.daily', { num: dayNumber(dy.day), n: dy.pieces }));
  const out: HTMLElement[] = [h];
  if (!dy.solves) {
    out.push(el('p', 'st-line', t('stats.dailyNone')));
    return out;
  }
  out.push(el('p', 'st-line', t('stats.dailyLine', { n: num(dy.solves), median: time(dy.median), best: time(dy.best) })));
  const fastest = Object.entries(dy.regions ?? {})
    .filter(([, v]) => typeof v.median === 'number')
    .sort((a, b) => (a[1].median as number) - (b[1].median as number))
    .slice(0, 3);
  if (fastest.length) {
    out.push(el('p', 'st-line', `${t('stats.dailyFastest')}: ${fastest.map(([c, v]) => `${regionName(c)} ${time(v.median)}`).join(' · ')}`));
  }
  return out;
}

function sizesBlock(d: PublicStats): HTMLElement[] {
  const rows = SIZES.map((n) => {
    const s = d.sizes?.[String(n)];
    return [n, s?.solves ?? 0, s?.median ?? null, s?.best ?? null] as [number, number, number | null, number | null];
  });
  return [el('h3', '', t('stats.bySize')), sizeTable(rows, true)];
}

function credits(d: PublicStats | null) {
  const p = el('p', 'st-credit');
  const links: { text: string; url: string }[] = [...(d?.attribution ?? [])];
  if (map?.attribution && map.sourceUrl && !links.some((l) => l.url.replace(/\/$/, '') === map!.sourceUrl!.replace(/\/$/, ''))) {
    links.push({ text: map.attribution, url: map.sourceUrl });
  }
  links.forEach((l, i) => {
    if (typeof l.text !== 'string' || typeof l.url !== 'string' || !/^https:\/\//.test(l.url)) return;
    if (i) p.append(document.createTextNode(' · '));
    const a = el('a', '', l.text);
    a.href = l.url;
    a.target = '_blank';
    a.rel = 'noopener';
    p.append(a);
  });
  return p;
}
