// The bot's /stats reply: a compact plain-text usage/performance summary for the owner.
// Days are UTC. "Devices" are unique per day only (the device hash changes every day),
// so the 7-day figure is device-days: the sum of each day's unique devices.

import { utcDay } from './stats-db.mjs';
import { shortRegionName } from './ua-regions.mjs';

const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : '—');
const fmtSecs = (s) => {
  if (s === null || s === undefined) return '—';
  s = Math.round(s);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
};
const quantile = (sorted, q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : null);
const med = (list) => {
  const s = list.filter((v) => v !== null && v !== undefined).sort((a, b) => a - b);
  if (!s.length) return null;
  const n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
};
const one = (v) => (v === null ? '—' : v.toFixed(1));

export function summaryText(db, { now = Date.now(), geo = null } = {}) {
  const today = utcDay(now);
  const from = utcDay(now - 6 * 86400_000);
  const n = (sql, ...p) => Number(db.get(sql, ...p).n);

  const counts = (cond, ...p) => ({
    opens: n(`SELECT count(*) AS n FROM events WHERE type = 'open' AND ${cond}`, ...p),
    starts: n(`SELECT count(*) AS n FROM events WHERE type = 'start' AND ${cond}`, ...p),
    abandons: n(`SELECT count(*) AS n FROM events WHERE type = 'abandon' AND ${cond}`, ...p),
    solves: n(`SELECT count(*) AS n FROM solves WHERE ${cond}`, ...p),
    devices: n(
      `SELECT count(*) AS n FROM (SELECT DISTINCT day, dev FROM events WHERE dev IS NOT NULL AND ${cond}
         UNION SELECT DISTINCT day, dev FROM solves WHERE dev IS NOT NULL AND ${cond})`,
      ...p,
      ...p,
    ),
  });
  const t = counts('day = ?', today);
  const w = counts('day >= ?', from);
  const line = (c, devLabel) =>
    `${c.opens} opens · ${c.devices} ${devLabel} · ${c.starts} starts · ${c.solves} solves · ${c.abandons} abandons`;

  const out = [
    `📊 Jigsaw stats · ${today} (UTC)`,
    `Today: ${line(t, 'devices')}`,
    `7 days: ${line(w, 'device-days')}`,
    `Completion (7d): ${pct(w.solves, w.starts)} solved · ${pct(w.abandons, w.starts)} abandoned (of starts)`,
  ];

  // By size: starts -> solves, completion, median time (7d).
  const starts = new Map(db.all(`SELECT pieces, count(*) AS n FROM events WHERE type = 'start' AND day >= ? GROUP BY pieces`, from).map((r) => [r.pieces, Number(r.n)]));
  const solveSecs = new Map();
  for (const r of db.all('SELECT pieces, secs FROM solves WHERE day >= ?', from)) {
    if (!solveSecs.has(r.pieces)) solveSecs.set(r.pieces, []);
    solveSecs.get(r.pieces).push(r.secs);
  }
  const sizes = [...new Set([...starts.keys(), ...solveSecs.keys()])].sort((a, b) => a - b);
  if (sizes.length) {
    out.push('', 'By size (7d): starts → solves · median');
    for (const p of sizes) {
      const st = starts.get(p) ?? 0;
      const sv = solveSecs.get(p) ?? [];
      out.push(` ${String(p).padStart(3)}: ${st} → ${sv.length} (${pct(sv.length, st)}) · ${fmtSecs(med(sv))}`);
    }
  }

  // Where and how (7d opens).
  const opens = db.all(`SELECT tg, pwa, platform FROM events WHERE type = 'open' AND day >= ?`, from);
  if (opens.length) {
    const tg = opens.filter((r) => r.tg === 1).length;
    const pwa = opens.filter((r) => r.pwa === 1).length;
    out.push('', `Opens (7d): Telegram ${pct(tg, opens.length)} · browser ${pct(opens.length - tg, opens.length)} · installed ${pct(pwa, opens.length)}`);
    const plat = new Map();
    for (const r of opens) plat.set(r.platform ?? 'other', (plat.get(r.platform ?? 'other') ?? 0) + 1);
    out.push(`Platforms: ${[...plat].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, v]) => `${k} ${pct(v, opens.length)}`).join(' · ')}`);
  }

  // Top regions (7d solves).
  const reg = db.all(
    `SELECT CASE WHEN country = 'UA' THEN coalesce(region, 'unknown') WHEN country IS NOT NULL THEN 'abroad' ELSE 'unknown' END AS k,
       count(*) AS n FROM solves WHERE day >= ? GROUP BY k ORDER BY n DESC LIMIT 8`,
    from,
  );
  if (reg.length) out.push('', `Top regions (7d solves): ${reg.map((r) => `${r.k.startsWith('UA-') ? shortRegionName(r.k) : r.k} ${r.n}`).join(' · ')}`);

  // Frame time by GPU family (7d).
  const perf = db.all(`SELECT gpu, ft_avg, ft_p95, load_ms, safe FROM events WHERE type = 'perf' AND day >= ?`, from);
  if (perf.length) {
    const byGpu = new Map();
    for (const r of perf) {
      const k = r.gpu ?? 'unknown';
      if (!byGpu.has(k)) byGpu.set(k, []);
      byGpu.get(k).push(r);
    }
    out.push('', 'Frame ms by GPU (7d): median avg / p95 (n)');
    for (const [k, list] of [...byGpu].sort((a, b) => b[1].length - a[1].length).slice(0, 8)) {
      out.push(` ${k}: ${one(med(list.map((r) => r.ft_avg)))} / ${one(med(list.map((r) => r.ft_p95)))} (${list.length})`);
    }
    const loads = perf.map((r) => r.load_ms).filter((v) => v !== null).sort((a, b) => a - b);
    const safe = perf.filter((r) => r.safe === 1).length;
    if (loads.length) out.push(`Load to first frame: median ${(med(loads) / 1000).toFixed(1)} s · p95 ${(quantile(loads, 0.95) / 1000).toFixed(1)} s`);
    out.push(`gl=safe: ${safe} of ${perf.length} perf reports`);
  }

  const errs = db.all(`SELECT code, count(*) AS n FROM events WHERE type = 'error' AND day >= ? GROUP BY code ORDER BY n DESC LIMIT 8`, from);
  out.push('', errs.length ? `Errors (7d): ${errs.map((r) => `${r.code} ${r.n}`).join(' · ')}` : 'Errors (7d): none');
  out.push(`Geo DB: ${geo ? `${geo.source}${geo.built ? ` ${geo.built}` : ''}` : 'not loaded (places unknown)'}`);

  const text = out.join('\n');
  return text.length > 4000 ? `${text.slice(0, 3990)}\n…` : text;
}
