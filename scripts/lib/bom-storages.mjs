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
/* Water level against full supply level is the operational test for
   "above full supply"; volume over capacity alone is not reliable for every
   operator (see buildStorageSnapshot). */
export const LEVEL_SERIES_REQ = 'getTimeseriesList&parametertype_name=Storage%20Level&ts_name=' + encodeURIComponent('*DailyMean.24HR') +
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
  /* Gauge suffixes: "HW" (headwater), "Hg", "Wsl-Logger". */
  s = s.replace(/\s+(?:HW|Hg)$/i, '').replace(/\s*-?\s*Wsl\s*-?\s*(?:Logger|Ranger)$/i, '').trim();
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

/* The latest reading, and the reading about seven days before it. */
export function readingFrom(values) {
  const rows = ((values && values.data) || []).filter((d) => Array.isArray(d) && num(d[1]) !== null && Date.parse(d[0]));
  if (!rows.length) return null;
  rows.sort((a, b) => Date.parse(a[0]) - Date.parse(b[0]));
  const last = rows[rows.length - 1];
  const at = Date.parse(last[0]);
  const weekAgo = rows.filter((d) => Date.parse(d[0]) <= at - 6.5 * 86400e3).pop();
  return { at, value: num(last[1]), quality: num(last[2]), weekAgo: weekAgo ? num(weekAgo[1]) : null };
}

/* Percent full above which a volume is trusted only if the level agrees.
   Gated flood-mitigation dams do hold far more than full supply in a flood
   (Wivenhoe reached 191% in January 2011), so a high figure is not wrong in
   itself; one the level contradicts is. Measured 10 December 2026: Hydro
   Tasmania's storages read 200-2,160% "full" against BOM's capacity figure
   while their levels sat at or under full supply -- the capacity there
   counts something other than the volume series does. */
export const CONFIRM_ABOVE_PCT = 105;
/* With no level to check against, a figure this high is not shown. */
export const IMPLAUSIBLE_PCT = 150;
/* A level this close to full supply level counts as at it (gauge noise). */
const LEVEL_TOLERANCE_M = 0.01;
/* A level further than this from BOM's full supply level is on another
   datum, or the full supply level is out of date, and is not used. Measured
   10 December: Hinze read 12.5 m "above" (its full supply level predates
   the 2011 raising) and a Warragamba station 119 m "below". */
export const LEVEL_DATUM_MAX_M = 5;
/* Above IMPLAUSIBLE_PCT, the level must stand at least this far over full
   supply for the percentage to be shown -- a dam genuinely holding half as
   much again as full supply is well over its spillway. */
export const IMPLAUSIBLE_NEEDS_M = 1;

/* The snapshot the page reads. */
export function buildStorageSnapshot({ stations, series, values, levelSeries, levelValues }, now) {
  const stRows = table(stations), seRows = table(series);
  if (!stRows || !seRows) return { capturedAt: now, ok: false, error: 'BOM answered in a shape this does not read', storages: [] };
  const pick = pickSeries(seRows);
  const pickLevel = pickSeries(table(levelSeries) || []);
  const byTs = new Map((values || []).concat(levelValues || []).map((v) => [String(v.ts_id), v]));
  const storages = [];
  let noCapacity = 0, noReading = 0, stale = 0, withheld = 0;
  for (const s of stRows) {
    const sel = pick.get(s.station_no);
    if (!sel) continue;
    const cap = num(s.FullStorageVolume);
    const reading = readingFrom(byTs.get(sel.tsId));
    if (!reading) { noReading++; continue; }
    if ((now - reading.at) > STALE_DAYS * 86400e3) { stale++; continue; }
    if (!cap || cap <= 0) { noCapacity++; continue; }
    const { state, owner } = ownerOf(s.DATA_OWNER_NAME);
    let pct = Math.round((reading.value / cap) * 1000) / 10;
    const pctWeek = reading.weekAgo !== null ? Math.round((reading.weekAgo / cap) * 1000) / 10 : null;

    /* The level, against full supply level, where BOM has both. */
    const fsl = num(s.FullStorageLevel);
    const lsel = pickLevel.get(s.station_no);
    const lvl = lsel ? readingFrom(byTs.get(lsel.tsId)) : null;
    const levelOk = lvl && fsl !== null && (now - lvl.at) <= STALE_DAYS * 86400e3 && Math.abs(lvl.value - fsl) <= LEVEL_DATUM_MAX_M;
    const aboveFsl = levelOk ? Math.round((lvl.value - fsl) * 100) / 100 : null;
    const overByLevel = levelOk ? lvl.value > fsl + LEVEL_TOLERANCE_M : null;

    let note;
    if (pct > CONFIRM_ABOVE_PCT && overByLevel === false) {
      note = 'BOM’s capacity figure for this storage does not match its volume readings (' + pct + '% against a level at or below full supply), so no percentage is shown';
      pct = null; withheld++;
    } else if (pct > IMPLAUSIBLE_PCT && overByLevel === null) {
      note = 'Reads ' + pct + '% of BOM’s capacity figure with no level to confirm it, so no percentage is shown';
      pct = null; withheld++;
    } else if (pct > IMPLAUSIBLE_PCT && aboveFsl < IMPLAUSIBLE_NEEDS_M) {
      note = 'Above full supply level by ' + aboveFsl + ' m, but ' + pct + '% of BOM’s capacity figure is more than that level allows, so no percentage is shown';
      pct = null; withheld++;
    }
    const over = overByLevel === true || (overByLevel === null && pct !== null && pct >= 100);
    const lat = num(s.station_latitude), lon = num(s.station_longitude);
    storages.push({
      name: tidyName(s.station_name), station: String(s.station_no), state, owner,
      volume: Math.round(reading.value), capacity: Math.round(cap), pct,
      change7d: pct !== null && pctWeek !== null ? Math.round((pct - pctWeek) * 10) / 10 : null,
      at: reading.at,
      ...(aboveFsl !== null ? { aboveFsl, levelAt: lvl.at } : {}),
      over,
      ...(note ? { note } : {}),
      ...(lat !== null && lon !== null && lat < -9 && lat > -45 && lon > 110 && lon < 155 ? { lat, lon } : {})
    });
  }
  /* One storage reported by two stations (Warragamba) appears once. */
  const seenName = new Set();
  for (let i = storages.length - 1; i >= 0; i--) {
    const k = storages[i].state + '|' + storages[i].name.toLowerCase() + '|' + storages[i].pct;
    if (seenName.has(k)) storages.splice(i, 1); else seenName.add(k);
  }
  /* Above full supply first, then fullest first: on a flooding dashboard
     those are the storages to know about. Withheld percentages last. */
  const key = (x) => (x.over ? 2 : 0) + (x.pct === null ? -1 : 0);
  storages.sort((a, b) => key(b) - key(a) || (b.pct ?? -1) - (a.pct ?? -1) || (b.aboveFsl ?? -99) - (a.aboveFsl ?? -99) || a.name.localeCompare(b.name));
  const near = (x) => !x.over && x.pct !== null && x.pct >= 90;
  const counts = { total: storages.length, over: 0, near: 0, byState: {} };
  storages.forEach((x) => {
    if (x.over) counts.over++; else if (near(x)) counts.near++;
    const k = x.state || 'Other';
    counts.byState[k] = counts.byState[k] || { total: 0, over: 0, near: 0 };
    counts.byState[k].total++; if (x.over) counts.byState[k].over++; else if (near(x)) counts.byState[k].near++;
  });
  const ats = storages.map((x) => x.at).sort((a, b) => a - b);
  return {
    capturedAt: now, ok: true,
    source: 'Bureau of Meteorology, Water Data Online web service (storage volumes and levels from each storage operator)',
    counts, newestReading: ats.length ? ats[ats.length - 1] : null, medianReading: ats.length ? ats[Math.floor(ats.length / 2)] : null,
    skipped: { noCapacity, noReading, stale }, withheld,
    storages
  };
}
