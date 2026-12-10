/* Captures dam and reservoir levels into data/dams.json, from BOM's water
   data web service. See scripts/lib/bom-storages.mjs for what is read.

   Runs in the outage capture workflow, but BOM's storage figures are daily
   means that reach BOM days late, so a capture every half hour would ask
   BOM the same question forty times a day. This refreshes when the file is
   older than REFRESH_HOURS, or when FORCE=1 (the page's refresh button).

   A capture that reads nothing leaves the previous file in place; the page
   shows its age.

   Run: node scripts/capture-dams.mjs */
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { KIWIS, STATIONS_REQ, SERIES_REQ, valuesReq, VALUES_BATCH, pickSeries, table, buildStorageSnapshot } from './lib/bom-storages.mjs';

const UA = 'Mozilla/5.0 (compatible; NewsRadar/1.0; +https://drec-oncall-updates-site.lacey-wood.workers.dev)';
const OUT = 'data/dams.json';
const REFRESH_HOURS = 3;

if (existsSync(OUT) && process.env.FORCE !== '1') {
  try {
    const age = (Date.now() - JSON.parse(readFileSync(OUT, 'utf8')).capturedAt) / 3600e3;
    if (age < REFRESH_HOURS) { console.log('dams: last capture ' + age.toFixed(1) + ' h old; not due'); process.exit(0); }
  } catch (e) { /* unreadable: capture */ }
}

async function kiwis(req) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 120000);
    try {
      const res = await fetch(KIWIS + req, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: ctrl.signal });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.json();
    } catch (e) {
      if (attempt === 3) throw e;
      await new Promise((r) => setTimeout(r, 4000 * attempt));
    } finally { clearTimeout(t); }
  }
}

const t0 = Date.now();
let stations, series;
try {
  [stations, series] = await Promise.all([kiwis(STATIONS_REQ), kiwis(SERIES_REQ)]);
} catch (e) { console.log('dams: BOM did not answer (' + e.message + '); previous file kept'); process.exit(0); }

const stationNos = new Set((table(stations) || []).map((s) => s.station_no));
const ids = [...pickSeries(table(series) || []).entries()].filter(([no]) => stationNos.has(no)).map(([, s]) => s.tsId);
const values = [];
/* Two batches at a time: a light load, and about half a minute in all. */
const batches = [];
for (let i = 0; i < ids.length; i += VALUES_BATCH) batches.push(ids.slice(i, i + VALUES_BATCH));
let failed = 0;
for (let i = 0; i < batches.length; i += 2) {
  const got = await Promise.allSettled(batches.slice(i, i + 2).map((b) => kiwis(valuesReq(b))));
  got.forEach((g) => { if (g.status === 'fulfilled' && Array.isArray(g.value)) values.push(...g.value); else failed++; });
}

const snap = buildStorageSnapshot({ stations, series, values }, Date.now());
snap.batchesFailed = failed || undefined;
console.log('dams: ' + snap.storages.length + ' storages (' + snap.counts?.over + ' at or above full supply, ' + snap.counts?.near + ' at 90-100%), ' +
  ids.length + ' series, ' + failed + ' batches failed, ' + Math.round((Date.now() - t0) / 1000) + 's; skipped ' + JSON.stringify(snap.skipped));
if (!snap.ok || !snap.storages.length) { console.log('dams: nothing read; previous file kept'); process.exit(0); }
writeFileSync(OUT, JSON.stringify(snap));
