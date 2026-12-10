/* Dam and reservoir levels from the Bureau of Meteorology's water data web
   service (the KiWIS service behind Water Data Online).

   BOM's web pages refuse automated requests; this service is BOM's own
   documented interface for machines and answers them (probed 10 December
   2026, scripts/probe-bom-storages.mjs). Three questions, a handful of
   requests:

     1. Every storage station, with the attributes BOM holds for it --
        FullStorageVolume (capacity, ML) and DATA_OWNER_NAME ("QLD -
        Seqwater"), which also gives the state.
     2. Every storage's daily-mean volume series. Operators name theirs
        differently (DMQaQc..., PR02TVQaQc..., PR02AVQaQc...), so the one
        with the latest reading is taken.
     3. The last fortnight of those series, in batches.

   Percent full is BOM's volume over BOM's capacity, computed here and
   rounded to one place; nothing is estimated. A storage above 100% is above
   its full supply volume -- spilling, or holding flood water in a gated
   dam -- and BOM does not say which, so neither does this. BOM receives
   operators' data on a delay (a median of three days, measured), so every
   reading carries its own date and the page shows it. */

export const KIWIS = 'http://www.bom.gov.au/waterdata/services?service=kisters&type=queryServices&datasource=0&format=json&request=';
export const STATIONS_REQ = 'getStationList&parametertype_name=Storage%20Volume&returnfields=' +
  encodeURIComponent('station_name,station_no,station_latitude,station_longitude,custom_attributes');
export const SERIES_REQ = 'getTimeseriesList&parametertype_name=Storage%20Volume&ts_name=' + encodeURIComponent('*DailyMean.24HR') +
  '&returnfields=' + encodeURIComponent('station_no,ts_id,ts_name,coverage');
export const valuesReq = (ids) => 'getTimeseriesValues&ts_id=' + ids.join(',') + '&period=P14D&returnfields=Timestamp,Value,Quality%20Code';
export const VALUES_BATCH = 40;
/* A series whose latest reading is older than this is not current. */
export const STALE_DAYS = 30;
export const STATE_CODES = ['QLD', 'NSW', 'ACT', 'VIC', 'TAS', 'SA', 'WA', 'NT'];

/* KiWIS tables are [headerRow, ...rows]. */
export function table(j) {
  return Array.isArray(j) && Array.isArray(j[0]) ? j.slice(1).map((r) => Object.fromEntries(j[0].map((k, i) => [k, r[i]]))) : null;
}

const num = (v) => { const n = Number(v); return v === '' || v === null || v === undefined || !isFinite(n) ? null : n; };

/* "WA - Water Corporation" -> { state: 'WA', owner: 'Water Corporation' }. */
export function ownerOf(name) {
  const m = /^\s*(QLD|NSW|ACT|VIC|TAS|SA|WA|NT)\s*-\s*(.+)$/i.exec(String(name || ''));
  return m ? { state: m[1].toUpperCase(), owner: m[2].trim() } : { state: null, owner: String(name || '').trim() || null };
}

/* Station names arrive as the operator wrote them: "ARTHURS LAKE - AT PUMP
   STATION", "10 Mile Brook Dam Water Level Daily Value, South W". Capitals
   are tidied and a description of the series is dropped; the place is
   never rewritten. */
export function tidyName(raw) {
  let s = String(raw || '').trim()
    .replace(/\s+(?:Water Level|Storage Level|Storage Volume|Daily Value|Level|Volume)\b.*$/i, (m, off, all) => (off > 3 ? '' : m))
    .replace(/\s+/g, ' ');
  if (s === s.toUpperCase()) {
    s = s.toLowerCase().replace(/(^|[\s\-(/'])([a-z])/g, (m, a, b) => a + b.toUpperCase())
      .replace(/\b(At|Of|The|And|On|In)\b/g, (w) => w.toLowerCase()).replace(/^./, (c) => c.toUpperCase());
  }
  return s;
}

/* Per station, the daily-mean volume series with the latest reading. */
export function pickSeries(seriesRows) {
  const best = new Map();
  for (const r of seriesRows || []) {
    const to = Date.parse(r.to || '') || 0;
    const cur = best.get(r.station_no);
    if (!cur || to > cur.to) best.set(r.station_no, { tsId: String(r.ts_id), tsName: r.ts_name, to });
  }
  return best;
}

/* The latest reading, and the change over the seven days before it. */
export function readingFrom(values) {
  const rows = ((values && values.data) || []).filter((d) => Array.isArray(d) && num(d[1]) !== null && Date.parse(d[0]));
  if (!rows.length) return null;
  rows.sort((a, b) => Date.parse(a[0]) - Date.parse(b[0]));
  const last = rows[rows.length - 1];
  const at = Date.parse(last[0]);
  const weekAgo = rows.filter((d) => Date.parse(d[0]) <= at - 6.5 * 86400e3).pop();
  return { at, volume: num(last[1]), quality: num(last[2]), weekAgoVolume: weekAgo ? num(weekAgo[1]) : null };
}

/* The snapshot the page reads. */
export function buildStorageSnapshot({ stations, series, values }, now) {
  const stRows = table(stations), seRows = table(series);
  if (!stRows || !seRows) return { capturedAt: now, ok: false, error: 'BOM answered in a shape this does not read', storages: [] };
  const pick = pickSeries(seRows);
  const byTs = new Map((values || []).map((v) => [String(v.ts_id), v]));
  const storages = [];
  let noCapacity = 0, noReading = 0, stale = 0;
  for (const s of stRows) {
    const sel = pick.get(s.station_no);
    if (!sel) continue;
    const cap = num(s.FullStorageVolume);
    const reading = readingFrom(byTs.get(sel.tsId));
    if (!reading) { noReading++; continue; }
    if ((now - reading.at) > STALE_DAYS * 86400e3) { stale++; continue; }
    if (!cap || cap <= 0) { noCapacity++; continue; }
    const { state, owner } = ownerOf(s.DATA_OWNER_NAME);
    const pct = Math.round((reading.volume / cap) * 1000) / 10;
    const pctWeek = reading.weekAgoVolume !== null ? Math.round((reading.weekAgoVolume / cap) * 1000) / 10 : null;
    const lat = num(s.station_latitude), lon = num(s.station_longitude);
    storages.push({
      name: tidyName(s.station_name), station: String(s.station_no), state, owner,
      volume: Math.round(reading.volume), capacity: Math.round(cap), pct,
      change7d: pctWeek !== null ? Math.round((pct - pctWeek) * 10) / 10 : null,
      at: reading.at,
      ...(lat !== null && lon !== null && lat < -9 && lat > -45 && lon > 110 && lon < 155 ? { lat, lon } : {})
    });
  }
  /* Fullest first: on a flooding dashboard a storage at or over full supply
     is the one to know about. */
  storages.sort((a, b) => b.pct - a.pct || a.name.localeCompare(b.name));
  const counts = { total: storages.length, over: 0, near: 0, byState: {} };
  storages.forEach((x) => {
    if (x.pct >= 100) counts.over++; else if (x.pct >= 90) counts.near++;
    const k = x.state || 'Other';
    counts.byState[k] = counts.byState[k] || { total: 0, over: 0, near: 0 };
    counts.byState[k].total++; if (x.pct >= 100) counts.byState[k].over++; else if (x.pct >= 90) counts.byState[k].near++;
  });
  const ats = storages.map((x) => x.at).sort((a, b) => a - b);
  return {
    capturedAt: now, ok: true,
    source: 'Bureau of Meteorology, Water Data Online web service (water storage volumes from each storage operator)',
    counts, newestReading: ats.length ? ats[ats.length - 1] : null, medianReading: ats.length ? ats[Math.floor(ats.length / 2)] : null,
    skipped: { noCapacity, noReading, stale },
    storages
  };
}
