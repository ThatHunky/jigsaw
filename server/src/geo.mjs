// IP -> approximate place, offline, from the DB-IP "IP to City Lite" MMDB (CC BY 4.0).
// The file is downloaded by scripts/update-geoip.mjs into DATA_DIR/geoip/ and reloaded
// here when its mtime changes, so the monthly refresh needs no restart.
//
// The IP is only used for the lookup and is never stored or logged here.

import { statSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { Reader } from 'mmdb-lib';
import { normaliseCity, regionCodeFromName } from './ua-regions.mjs';

export const GEO_ATTRIBUTION = { text: 'IP Geolocation by DB-IP', url: 'https://db-ip.com', licence: 'CC BY 4.0' };

/** GEOIP_DB, else DATA_DIR/geoip/dbip-city-lite.mmdb (scripts/update-geoip.mjs writes it there). */
export const geoDbPath = (env, dataDir) => env.GEOIP_DB || join(dataDir, 'geoip', 'dbip-city-lite.mmdb');

export const NO_PLACE = Object.freeze({ country: null, region: null, city: null });

/** True for addresses no geo DB can place: private, loopback, link-local, CGNAT, ULA, etc. */
export function isPrivateIp(ip) {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (v === 6) {
    const s = ip.toLowerCase();
    return s === '::' || s === '::1' || /^f[cd]/.test(s) || /^fe[89ab]/.test(s) || /^ff/.test(s);
  }
  return true;
}

/** "::ffff:1.2.3.4" -> "1.2.3.4"; trims; returns null if not an IP at all. */
export function cleanIp(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(s);
  if (m) s = m[1];
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  return isIP(s) ? s : null;
}

/**
 * Maps one MMDB record to { country, region, city }. Crimea and Sevastopol are part of
 * Ukraine: records the DB files under RU with those subdivisions become UA-43 / UA-40.
 */
export function placeFromRecord(rec) {
  let country = rec?.country?.iso_code;
  if (typeof country !== 'string' || !/^[A-Z]{2}$/.test(country)) return NO_PLACE;
  const sub = rec.subdivisions?.[0]?.names?.en;
  const cityRaw = rec.city?.names?.en;
  let region = null;
  if (country === 'UA') {
    region = regionCodeFromName(sub);
  } else if (country === 'RU') {
    const r = regionCodeFromName(sub);
    if (r === 'UA-43' || r === 'UA-40') {
      country = 'UA';
      region = r;
    }
  }
  let city = country === 'UA' ? normaliseCity(cityRaw) : null;
  // A Kyiv-city address filed under the oblast.
  if (region === 'UA-32' && city === 'Kyiv') region = 'UA-30';
  if (region === 'UA-40') city = 'Sevastopol';
  return { country, region, city };
}

/**
 * @param {object} opts
 * @param {string} [opts.path]  MMDB file; missing or unreadable -> every lookup returns nulls.
 * @param {{get(ip: string): any}} [opts.reader]  Injected reader (tests).
 */
export function createGeo({ path, reader = null, log = console } = {}) {
  let current = reader;
  let stamp = '';
  let info = reader ? { source: 'injected' } : null;

  function load() {
    if (!path) return;
    let st;
    try {
      st = statSync(path);
    } catch {
      if (current && !reader) log.warn('[geo] database file disappeared; keeping the loaded copy');
      return;
    }
    const key = `${st.ino}:${st.size}:${st.mtimeMs}`;
    if (key === stamp) return;
    try {
      const r = new Reader(readFileSync(path));
      current = r;
      stamp = key;
      info = { source: r.metadata.databaseType, built: new Date(r.metadata.buildEpoch).toISOString().slice(0, 10) };
      log.info(`[geo] loaded ${info.source} built ${info.built}`);
    } catch (e) {
      log.error(`[geo] cannot read ${path}: ${e.message}`);
    }
  }
  load();
  if (!current) log.warn('[geo] no IP database: places are recorded as unknown (run scripts/update-geoip.mjs)');

  return {
    /** { country, region, city } with nulls where unknown. Never throws. */
    lookup(rawIp) {
      const ip = cleanIp(rawIp);
      if (!current || !ip || isPrivateIp(ip)) return NO_PLACE;
      try {
        return placeFromRecord(current.get(ip));
      } catch {
        return NO_PLACE;
      }
    },
    /** Re-reads the file if it changed (called hourly). */
    reload: load,
    get info() {
      return info;
    },
  };
}
