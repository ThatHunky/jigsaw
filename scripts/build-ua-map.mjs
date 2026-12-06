#!/usr/bin/env node
// Builds web/public/ua-regions.json: an oblast-level map of Ukraine for inline SVG.
//
//   node scripts/build-ua-map.mjs [--src <ne_10m_admin_1_states_provinces.geojson>] [--png <preview.png>]
//
// Source: Natural Earth 1:10m "Admin 1 – States, Provinces" v5.1.2 (public domain,
// https://www.naturalearthdata.com/about/terms-of-use/), the GeoJSON copy in the
// nvkelso/natural-earth-vector repository, checked against its SHA-256 below.
// The 27 units are picked by ISO 3166-2 code (UA-xx). Natural Earth's attribute table files
// Crimea (UA-43) and Sevastopol (UA-40) under adm0_a3 = RUS; that attribute is ignored here.
// The geometry is complete, so the map shows Ukraine's internationally recognised borders.
// Its coastlines are land-clipped (geoBoundaries/OSM ADM1 runs out to the 12 nm sea limit,
// which made Crimea and the Black Sea coast look swollen at this size).
//
// Pipeline: shared borders are found from identical vertices and stored once as arcs ->
// Lambert conformal conic projection -> Douglas-Peucker per arc with the arc ends pinned
// (so neighbours stay gap-free) -> rounded to integers in a 1000-wide viewBox -> relative
// SVG path data. Each unit also gets a label point `c` (a deep interior point, not the centroid).
//
// Without --src the GeoJSON (~40 MB) is downloaded.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UA_REGIONS } from '../server/src/ua-regions.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'web/public/ua-regions.json');
const SOURCE_URL = 'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/v5.1.2/geojson/ne_10m_admin_1_states_provinces.geojson';
const SOURCE_SHA256 = '22d0e3ad85eb3e27f17cabf8ba2d50e554fbc27a87796ff891d958185da62fb5';
const WIDTH = 1000; // viewBox width; drawn ~350 px wide on a phone
const PAD = 4;
const TOLERANCE = 0.9; // Douglas-Peucker tolerance in viewBox units
const MIN_ISLAND = 40; // drop sea islands smaller than this (viewBox units²)

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : null;
};

// ---------------------------------------------------------------- projection
// Lambert conformal conic for Ukraine: standard parallels 46°N and 51°N, origin 48.5°N 31.5°E.
const rad = Math.PI / 180;
const [P1, P2, LAT0, LON0] = [46 * rad, 51 * rad, 48.5 * rad, 31.5 * rad];
const t = (phi) => Math.tan(Math.PI / 4 + phi / 2);
const N = Math.log(Math.cos(P1) / Math.cos(P2)) / Math.log(t(P2) / t(P1));
const F = (Math.cos(P1) * t(P1) ** N) / N;
const RHO0 = F / t(LAT0) ** N;
function project([lon, lat]) {
  const rho = F / t(lat * rad) ** N;
  const th = N * (lon * rad - LON0);
  return [rho * Math.sin(th), -(RHO0 - rho * Math.cos(th))]; // y down for SVG
}

// ---------------------------------------------------------------- geometry helpers
function segDist2(p, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  let k = l2 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2 : 0;
  k = Math.max(0, Math.min(1, k));
  const x = a[0] + k * dx - p[0];
  const y = a[1] + k * dy - p[1];
  return x * x + y * y;
}

function douglasPeucker(pts, tol) {
  if (pts.length <= 2) return pts.slice();
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  const tol2 = tol * tol;
  while (stack.length) {
    const [i, j] = stack.pop();
    let best = -1;
    let bi = -1;
    for (let k = i + 1; k < j; k++) {
      const d = segDist2(pts[k], pts[i], pts[j]);
      if (d > best) [best, bi] = [d, k];
    }
    if (best > tol2) {
      keep[bi] = 1;
      stack.push([i, bi], [bi, j]);
    }
  }
  return pts.filter((_, k) => keep[k]);
}

/** Simplifies one arc; a closed arc (a whole ring) is split at its farthest point first. */
function simplifyArc(pts, tol) {
  const closed = pts.length > 3 && pts[0][0] === pts.at(-1)[0] && pts[0][1] === pts.at(-1)[1];
  if (!closed) return douglasPeucker(pts, tol);
  let far = 1;
  let best = -1;
  for (let k = 1; k < pts.length - 1; k++) {
    const d = (pts[k][0] - pts[0][0]) ** 2 + (pts[k][1] - pts[0][1]) ** 2;
    if (d > best) [best, far] = [d, k];
  }
  const a = douglasPeucker(pts.slice(0, far + 1), tol);
  const b = douglasPeucker(pts.slice(far), tol);
  const ring = [...a, ...b.slice(1)];
  // Keep at least a triangle.
  if (ring.length < 4) return [pts[0], pts[Math.floor(pts.length / 3)], pts[Math.floor((2 * pts.length) / 3)], pts[0]];
  return ring;
}

const area = (ring) => {
  let s = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) s += (ring[j][0] + ring[i][0]) * (ring[j][1] - ring[i][1]);
  return s / 2;
};

function inside(p, rings) {
  let c = false;
  for (const r of rings) {
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      if (r[i][1] > p[1] !== r[j][1] > p[1] && p[0] < ((r[j][0] - r[i][0]) * (p[1] - r[i][1])) / (r[j][1] - r[i][1]) + r[i][0]) c = !c;
    }
  }
  return c;
}

/** A point deep inside the shape (even-odd over all rings): best of a grid, then refined. */
function labelPoint(rings, mainRing) {
  const xs = mainRing.map((p) => p[0]);
  const ys = mainRing.map((p) => p[1]);
  let [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const edgeDist = (p) => {
    let m = Infinity;
    for (const r of rings) for (let i = 1; i < r.length; i++) m = Math.min(m, segDist2(p, r[i - 1], r[i]));
    return Math.sqrt(m);
  };
  let best = null;
  for (let pass = 0; pass < 4; pass++) {
    const G = 24;
    for (let i = 0; i <= G; i++) {
      for (let j = 0; j <= G; j++) {
        const p = [x0 + ((x1 - x0) * i) / G, y0 + ((y1 - y0) * j) / G];
        if (!inside(p, rings)) continue;
        const d = edgeDist(p);
        if (!best || d > best.d) best = { p, d };
      }
    }
    if (!best) break;
    const w = (x1 - x0) / 6;
    const h = (y1 - y0) / 6;
    [x0, x1, y0, y1] = [best.p[0] - w, best.p[0] + w, best.p[1] - h, best.p[1] + h];
  }
  return best ? best.p : mainRing[0];
}

// ---------------------------------------------------------------- build
const srcPath = arg('--src');
const raw = srcPath
  ? readFileSync(srcPath)
  : Buffer.from(await (await fetch(SOURCE_URL, { headers: { 'user-agent': 'map-builder/1.0' } })).arrayBuffer());
const sha = createHash('sha256').update(raw).digest('hex');
if (sha !== SOURCE_SHA256) console.warn(`warning: source SHA-256 ${sha} differs from the pinned v5.1.2 file`);
const features = JSON.parse(raw.toString('utf8')).features.filter((f) => /^UA-\d\d$/.test(f.properties.iso_3166_2 ?? ''));

// ---------------------------------------------------------------- topology
// Every ring is cut at junctions (vertices whose neighbours differ between the rings that
// share them); identical runs of vertices become one arc used by both neighbours.
const key = (p) => `${p[0]},${p[1]}`;
const rings = []; // { code, poly, ring, pts }
for (const f of features) {
  const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
  polys.forEach((poly, pi) => poly.forEach((pts, ri) => rings.push({ code: f.properties.iso_3166_2, poly: pi, ring: ri, pts })));
}
const neighbours = new Map();
for (const { pts } of rings) {
  const n = pts.length - 1; // closed: last == first
  for (let i = 0; i < n; i++) {
    const k = key(pts[i]);
    if (!neighbours.has(k)) neighbours.set(k, new Set());
    neighbours.get(k).add(key(pts[(i - 1 + n) % n])).add(key(pts[(i + 1) % n]));
  }
}
const isJunction = (p) => neighbours.get(key(p)).size > 2;

const lonlatArcs = [];
const arcIndex = new Map(); // "k1|k2|..." -> index
function addArc(seq) {
  const fwd = seq.map(key).join('|');
  if (arcIndex.has(fwd)) return arcIndex.get(fwd);
  const rev = seq.map(key).reverse().join('|');
  if (arcIndex.has(rev)) return ~arcIndex.get(rev);
  lonlatArcs.push(seq);
  arcIndex.set(fwd, lonlatArcs.length - 1);
  return lonlatArcs.length - 1;
}
const geomMap = new Map(); // code -> polys[ringIdx] = [arc indices]
for (const r of rings) {
  const open = r.pts.slice(0, -1);
  let starts = open.map((p, i) => (isJunction(p) ? i : -1)).filter((i) => i >= 0);
  let ringArcs;
  if (!starts.length) {
    // No junction: one closed arc, started at the smallest vertex so a twin ring matches.
    let m = 0;
    for (let i = 1; i < open.length; i++) if (key(open[i]) < key(open[m])) m = i;
    const rot = [...open.slice(m), ...open.slice(0, m)];
    ringArcs = [addArc([...rot, rot[0]])];
  } else {
    ringArcs = [];
    for (let j = 0; j < starts.length; j++) {
      const a = starts[j];
      const b = starts[(j + 1) % starts.length];
      const seq = [];
      for (let i = a; ; i = (i + 1) % open.length) {
        seq.push(open[i]);
        if (seq.length > 1 && i === b) break;
      }
      ringArcs.push(addArc(seq));
    }
  }
  if (!geomMap.has(r.code)) geomMap.set(r.code, []);
  const polys = geomMap.get(r.code);
  (polys[r.poly] ??= [])[r.ring] = ringArcs;
}
const geoms = [...geomMap].map(([code, polys]) => ({ code, polys }));
const arcs = lonlatArcs.map((a) => a.map(project));

// Fit to the viewBox.
let [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity];
for (const a of arcs) for (const [x, y] of a) [minX, minY, maxX, maxY] = [Math.min(minX, x), Math.min(minY, y), Math.max(maxX, x), Math.max(maxY, y)];
const k = (WIDTH - 2 * PAD) / (maxX - minX);
const HEIGHT = Math.ceil((maxY - minY) * k + 2 * PAD);
const fitted = arcs.map((a) => a.map(([x, y]) => [(x - minX) * k + PAD, (y - minY) * k + PAD]));

// Simplify every arc once, then round. Shared arcs round identically on both sides.
const simple = fitted.map((a) => {
  const s = simplifyArc(a, TOLERANCE).map(([x, y]) => [Math.round(x), Math.round(y)]);
  return s.filter((p, i) => i === 0 || p[0] !== s[i - 1][0] || p[1] !== s[i - 1][1]);
});

const arcUse = new Map();
for (const g of geoms) {
  const { polys } = g;
  for (const poly of polys) for (const ring of poly) for (const i of ring) arcUse.set(i < 0 ? ~i : i, (arcUse.get(i < 0 ? ~i : i) ?? 0) + 1);
}

function ringPoints(ring) {
  const out = [];
  for (const i of ring) {
    const a = i < 0 ? simple[~i].slice().reverse() : simple[i];
    for (let j = out.length ? 1 : 0; j < a.length; j++) out.push(a[j]);
  }
  return out;
}

const pathOf = (rings) =>
  rings
    .map((r) => {
      const pts = r.slice(0, -1); // closed by Z
      let s = `M${pts[0][0]} ${pts[0][1]}`;
      let cmd = '';
      for (let i = 1; i < pts.length; i++) {
        const dx = pts[i][0] - pts[i - 1][0];
        const dy = pts[i][1] - pts[i - 1][1];
        if (cmd !== 'l') {
          s += 'l';
          cmd = 'l';
        } else if (dx >= 0) s += ' ';
        s += `${dx}${dy < 0 ? '' : ' '}${dy}`;
      }
      return `${s}z`;
    })
    .join('');

const regions = {};
const dropped = [];
for (const g of geoms) {
  const { code, polys } = g;
  const meta = UA_REGIONS[code];
  if (!meta) throw new Error(`unknown unit ${code}`);
  const rings = [];
  let main = null;
  for (const poly of polys) {
    for (const [ri, ring] of poly.entries()) {
      const pts = ringPoints(ring);
      const a = Math.abs(area(pts));
      const ownOnly = ring.every((i) => arcUse.get(i < 0 ? ~i : i) === 1);
      // Islands (outer rings, borders shared with no one) below MIN_ISLAND are left out.
      if (ri === 0 && ownOnly && a < MIN_ISLAND && polys.length > 1) {
        dropped.push(`${code} island ${a.toFixed(1)}`);
        continue;
      }
      if (pts.length < 4 || a === 0) {
        dropped.push(`${code} degenerate ring`);
        continue;
      }
      rings.push(pts);
      if (ri === 0 && (!main || a > Math.abs(area(main)))) main = pts;
    }
  }
  const c = labelPoint(rings, main).map((v) => Math.round(v));
  regions[code] = { name_en: meta.en, name_uk: meta.uk, d: pathOf(rings), c, rings: rings.length };
}

// Order: oblasts first, the two cities last (drawn on top), by code otherwise.
const order = Object.keys(regions).sort((a, b) => (['UA-30', 'UA-40'].includes(a) - ['UA-30', 'UA-40'].includes(b)) || a.localeCompare(b));
if (order.length !== 27) throw new Error(`expected 27 units, got ${order.length}`);

const out = {
  viewBox: `0 0 ${WIDTH} ${HEIGHT}`,
  fillRule: 'evenodd',
  projection: 'Lambert conformal conic, standard parallels 46°N and 51°N, origin 48.5°N 31.5°E',
  source: 'Natural Earth 1:10m Admin 1 – States, Provinces v5.1.2 (selected by ISO 3166-2 UA-xx)',
  sourceUrl: 'https://www.naturalearthdata.com/',
  licence: 'Public domain',
  attribution: 'Made with Natural Earth',
  regions: Object.fromEntries(order.map((c) => {
    const { rings, ...r } = regions[c];
    return [c, r];
  })),
};
const json = JSON.stringify(out);
writeFileSync(OUT, `${json}\n`);
const { gzipSync } = await import('node:zlib');
console.log(`wrote ${OUT}: ${json.length} bytes, ${gzipSync(json).length} gzipped; viewBox ${out.viewBox}`);
if (dropped.length) console.log(`left out: ${dropped.join(', ')}`);

// ---------------------------------------------------------------- preview
const png = arg('--png');
if (png) {
  const { default: sharp } = await import('sharp');
  const fill = (i) => `hsl(${(i * 137.5) % 360} 55% ${i % 2 ? 72 : 62}%)`;
  const shapes = order.map((c, i) => `<path d="${out.regions[c].d}" fill="${fill(i)}" fill-rule="evenodd" stroke="#fff" stroke-width="1.2" stroke-linejoin="round"/>`).join('');
  const labels = order.map((c) => {
    const [x, y] = out.regions[c].c;
    return `<text x="${x}" y="${y + 4}" font-family="sans-serif" font-size="${['UA-30', 'UA-40'].includes(c) ? 9 : 13}" text-anchor="middle" fill="#222">${c.slice(3)}</text>`;
  }).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${out.viewBox}" width="${WIDTH * 1.6}" height="${HEIGHT * 1.6}"><rect width="100%" height="100%" fill="#f4f1ea"/>${shapes}${labels}</svg>`;
  await sharp(Buffer.from(svg)).png().toFile(png);
  const small = png.replace(/\.png$/, '-350.png');
  await sharp(Buffer.from(svg.replace(/width="[^"]+" height="[^"]+"/, `width="350" height="${Math.round((350 * HEIGHT) / WIDTH)}"`).replace(/<text[^>]*>[^<]*<\/text>/g, ''))).png().toFile(small);
  console.log(`preview ${png}, ${small}`);
}
