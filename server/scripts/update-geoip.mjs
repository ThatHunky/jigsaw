#!/usr/bin/env node
// Downloads / refreshes the DB-IP "IP to City Lite" database (MMDB, CC BY 4.0, no account)
// into GEOIP_DB (default DATA_DIR/geoip/dbip-city-lite.mmdb). The running service picks the
// new file up within an hour (it checks the file every hour), so no restart is needed.
//
//   node scripts/update-geoip.mjs            # skip if the current month's file is installed
//   node scripts/update-geoip.mjs --force    # download anyway
//
// DB-IP publishes a new file at the start of each month:
//   https://download.db-ip.com/free/dbip-city-lite-YYYY-MM.mmdb.gz
// Licence: https://db-ip.com/db/download/ip-to-city-lite (CC BY 4.0). Pages that show
// results must link back: <a href="https://db-ip.com">IP Geolocation by DB-IP</a>.

import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { Reader } from 'mmdb-lib';
import { loadConfig } from '../src/config.mjs';
import { geoDbPath } from '../src/geo.mjs';

const MAX_BYTES = 512 * 1024 * 1024; // decompressed; the 2026 file is ~125 MB
const URL_BASE = process.env.GEOIP_URL_BASE || 'https://download.db-ip.com/free';
const force = process.argv.includes('--force');

const target = geoDbPath(process.env, join(loadConfig().pendingDir, '..'));
const month = (d) => d.toISOString().slice(0, 7);
const now = new Date();
const prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15));

function installedMonth() {
  if (!existsSync(target)) return null;
  try {
    return month(new Reader(readFileSync(target)).metadata.buildEpoch);
  } catch {
    return null;
  }
}

/** Opens the file and checks it is a City database that answers a lookup. */
function validate(path) {
  const r = new Reader(readFileSync(path));
  if (!/city/i.test(r.metadata.databaseType)) throw new Error(`unexpected database type ${r.metadata.databaseType}`);
  const probe = r.get('46.200.1.1'); // a Kyivstar address
  if (!/^[A-Z]{2}$/.test(probe?.country?.iso_code ?? '')) throw new Error('test lookup returned no country');
  return r.metadata;
}

async function download(m, tmp) {
  const url = `${URL_BASE}/dbip-city-lite-${m}.mmdb.gz`;
  const res = await fetch(url, { headers: { 'user-agent': 'geoip-updater/1.0' }, signal: AbortSignal.timeout(15 * 60_000) });
  if (res.status === 404) return false;
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  let total = 0;
  const gunzip = createGunzip();
  gunzip.on('data', (c) => {
    total += c.length;
    if (total > MAX_BYTES) gunzip.destroy(new Error('file too large'));
  });
  await pipeline(Readable.fromWeb(res.body), gunzip, createWriteStream(tmp, { mode: 0o640 }));
  console.log(`downloaded ${url} (${(total / 1e6).toFixed(1)} MB)`);
  return true;
}

const have = installedMonth();
if (!force && have === month(now)) {
  console.log(`up to date: ${target} is from ${have}`);
  process.exit(0);
}
mkdirSync(dirname(target), { recursive: true, mode: 0o750 });
const tmp = `${target}.tmp-${process.pid}`;
try {
  let ok = false;
  for (const m of [month(now), month(prev)]) {
    if (!force && have === m) {
      console.log(`newest available is ${m}, already installed`);
      process.exit(0);
    }
    if ((ok = await download(m, tmp))) break;
    console.log(`no file for ${m} yet`);
  }
  if (!ok) throw new Error('no database file found for this or last month');
  const meta = validate(tmp);
  renameSync(tmp, target); // atomic: the service never sees a half-written file
  console.log(`installed ${meta.databaseType} built ${meta.buildEpoch.toISOString().slice(0, 10)} -> ${target}`);
} catch (e) {
  rmSync(tmp, { force: true });
  console.error(`update-geoip: ${e.message}`);
  process.exit(1);
}
