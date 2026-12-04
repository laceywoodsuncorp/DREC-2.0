/* The Australian Disaster Resilience Index (ADRI 2), by SA2, and which
   suburbs sit in each SA2.

   The scores come from Natural Hazards Research Australia's "Disaster
   Resilience Data Report - ADRI 2", generated from their map site and
   supplied as a PDF. Their site refuses automated requests, so the report
   is the source: its text is extracted with `pdftotext -layout` and read
   here, row by row. Nothing in it is estimated or filled in.

   ADRI 2 is published by SA2 (the ABS's Statistical Area Level 2, 2021
   edition). People ask about suburbs. A suburb is placed in the SA2 that
   contains its centre (the gazetteer's ABS centroid). That is exact for
   most suburbs, which sit inside one SA2, and an approximation for a large
   rural locality that spans several -- the page says which SA2 it used. */

export const STATES = ['ACT', 'NSW', 'VIC', 'QLD', 'SA', 'WA', 'TAS', 'NT', 'OT'];
export const CLASSES = ['Low', 'Moderate', 'High'];

const ROW_RE = new RegExp('^\\s(\\S.*?)\\s{2,}(' + STATES.join('|') +
  ')\\s{2,}(\\S.*?)\\s{2,}(\\d\\.\\d{4})\\s+(' + CLASSES.join('|') + ')\\s*$');
const BAND_RE = /(Low|Moderate|High)\s*=\s*(\d\.\d{4})\s*to\s*(\d\.\d{4})/g;
const DATE_RE = /Date generated:\s*(\d{1,2})\/(\d{1,2})\/(\d{4})/;

/* The report's text, as pdftotext -layout writes it. Every table row is
   one line: SA2, state, remoteness, score, class. A row that does not read
   that way is reported, never guessed at. */
export function parseAdriReport(text) {
  const lines = String(text || '').split(/\r?\n/);
  const rows = [];
  const unread = [];
  const seen = new Set();
  let duplicates = 0;
  for (const ln of lines) {
    const m = ROW_RE.exec(ln);
    if (m) {
      const key = m[1] + '|' + m[2];
      if (seen.has(key)) { duplicates++; continue; }
      seen.add(key);
      rows.push({ name: m[1].trim(), state: m[2], remoteness: m[3].trim(), score: Number(m[4]), class: m[5] });
    } else if (/\b\d\.\d{4}\b/.test(ln) && !/=\s*\d\.\d{4}\s*to/.test(ln)) {
      unread.push(ln.trim().slice(0, 160));
    }
  }
  const bands = {};
  for (const m of String(text || '').matchAll(BAND_RE)) {
    if (!bands[m[1]]) bands[m[1]] = [Number(m[2]), Number(m[3])];
  }
  const d = DATE_RE.exec(String(text || ''));
  const generated = d ? d[3] + '-' + d[2].padStart(2, '0') + '-' + d[1].padStart(2, '0') : null;
  /* The class is the report's own. It is checked against the report's own
     bands so a misread number cannot pass silently. */
  const misclassed = rows.filter((r) => bands[r.class] && (r.score < bands[r.class][0] || r.score > bands[r.class][1]));
  return { generated, bands, rows, unread, duplicates, misclassed };
}

/* SA2 names as the report writes them and as the ABS layer does, made
   comparable: case, dashes, "&", apostrophes and a trailing state in
   brackets ("Flynn (ACT)", "Richmond (Tas.)"). */
export function normName(s) {
  return String(s || '').toLowerCase()
    .replace(/\s*\((?:act|nsw|vic|qld|sa|wa|tas|nt|ot)\.?\)\s*$/i, '')
    .replace(/[‐-―]/g, '-')
    .replace(/&/g, ' and ')
    .replace(/['’.]/g, '')
    .replace(/\s*-\s*/g, ' - ')
    .replace(/\s+/g, ' ')
    .trim();
}

/* Joins the report's rows to the ABS SA2s by name within a state, first
   exactly and then normalised. A name that matches two SA2s is not joined
   (it would be a guess). */
export function matchAreas(rows, sa2s) {
  const exact = new Map(), loose = new Map();
  const add = (map, k, v) => { map.set(k, map.has(k) ? null : v); };
  for (const s of sa2s) {
    add(exact, s.state + '|' + s.name, s);
    add(loose, s.state + '|' + normName(s.name), s);
  }
  const matched = [], unmatched = [];
  for (const r of rows) {
    const s = exact.get(r.state + '|' + r.name) || loose.get(r.state + '|' + normName(r.name));
    if (s) matched.push(Object.assign({}, r, { code: String(s.code) }));
    else unmatched.push(r);
  }
  return { matched, unmatched };
}

/* Even-odd point in polygon over every ring, so holes count as outside.
   Rings are ArcGIS's: arrays of [x (lon), y (lat)]. */
export function pointInRings(lat, lon, rings) {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i], [xj, yj] = ring[j];
      if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

export function bboxOf(rings) {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  for (const ring of rings) for (const [x, y] of ring) {
    if (x < w) w = x; if (x > e) e = x; if (y < s) s = y; if (y > n) n = y;
  }
  return [w, s, e, n];
}

/* The ABS tells same-named places apart with a bracket: "RICHMOND (VIC.)",
   "RICHMOND (MACKAY - QLD)". The state is shown beside every name already,
   so the state is dropped; the LGA is kept, because two Richmonds in one
   state need it: "RICHMOND (MACKAY)". */
export function cleanLocality(name) {
  const ST = '(?:NSW|VIC|QLD|SA|WA|TAS|NT|ACT|OT)';
  return String(name || '').trim()
    .replace(new RegExp('\\s*\\(([^()]*?)\\s*-\\s*' + ST + '\\.?\\)$', 'i'), ' ($1)')
    .replace(new RegExp('\\s*\\(' + ST + '\\.?\\)$', 'i'), '');
}

/* Kilometres from a point to a polygon's nearest edge. */
export function kmToRings(lat, lon, rings) {
  const kx = 111.32 * Math.cos(lat * Math.PI / 180), ky = 110.57;
  let best = Infinity;
  for (const ring of rings) {
    for (let i = 1; i < ring.length; i++) {
      const ax = (ring[i - 1][0] - lon) * kx, ay = (ring[i - 1][1] - lat) * ky;
      const bx = (ring[i][0] - lon) * kx, by = (ring[i][1] - lat) * ky;
      const dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy;
      const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
      const px = ax + t * dx, py = ay + t * dy;
      const d = Math.sqrt(px * px + py * py);
      if (d < best) best = d;
    }
  }
  return best;
}

/* How far offshore a centroid may sit and still be placed in the nearest
   SA2. Coastal localities (Palm Beach, Narrabeen, Stockton, Coffin Bay)
   are drawn over the water beside them, so their centre is in no SA2 at
   all; a few kilometres takes them to the land they belong to, while an
   island group or a sea ("Coral Sea", "Moreton Bay") stays unplaced. */
export const NEAREST_MAX_KM = 4;

/* Each locality to the SA2 whose boundary contains its centroid, looking at
   the locality's own state first; failing that, the nearest SA2 in its
   state within NEAREST_MAX_KM, and it is marked as placed that way.
   polys: [{ code, state, rings, bbox }]. */
export function assignLocalities(items, polys) {
  const bySa2 = new Map();
  const unplaced = [];
  const nearest = [];
  for (const it of items) {
    const [raw, state, lat, lon] = it;
    const name = cleanLocality(raw);
    const inBox = (p) => lon >= p.bbox[0] && lon <= p.bbox[2] && lat >= p.bbox[1] && lat <= p.bbox[3];
    let hit = null;
    for (const pass of [true, false]) {
      hit = polys.find((p) => (p.state === state) === pass && inBox(p) && pointInRings(lat, lon, p.rings));
      if (hit) break;
    }
    if (!hit) {
      const pad = NEAREST_MAX_KM / 80;
      let bestKm = Infinity;
      for (const p of polys) {
        if (p.state !== state || lon < p.bbox[0] - pad || lon > p.bbox[2] + pad || lat < p.bbox[1] - pad || lat > p.bbox[3] + pad) continue;
        const d = kmToRings(lat, lon, p.rings);
        if (d < bestKm) { bestKm = d; hit = p; }
      }
      if (hit && bestKm <= NEAREST_MAX_KM) nearest.push(name + '|' + state);
      else hit = null;
    }
    if (!hit) { unplaced.push(name + ' ' + state); continue; }
    if (!bySa2.has(hit.code)) bySa2.set(hit.code, []);
    bySa2.get(hit.code).push(name);
  }
  return { bySa2, unplaced, nearest };
}

/* The file the page reads. Compact rows, with the field list written down
   beside them, and the provenance carried with the data. */
export function buildAdriData({ report, sa2s, polys, gazetteer, source }) {
  const { matched, unmatched } = matchAreas(report.rows, sa2s);
  const { bySa2, unplaced, nearest } = assignLocalities(gazetteer.items || [], polys);
  const scoredCodes = new Set(matched.map((r) => r.code));
  const areas = matched
    .sort((a, b) => a.state.localeCompare(b.state) || a.name.localeCompare(b.name))
    .map((r) => [r.code, r.name, r.state, r.remoteness, r.score, r.class, (bySa2.get(r.code) || []).sort()]);
  /* SA2s the index does not score, with their suburbs, so a lookup there
     says so instead of finding nothing. */
  const unscored = sa2s.filter((s) => !scoredCodes.has(String(s.code)) && bySa2.has(s.code))
    .map((s) => [String(s.code), s.name, s.state, bySa2.get(s.code).sort()]);
  return {
    source,
    generated: report.generated,
    bands: report.bands,
    fields: ['code', 'name', 'state', 'remoteness', 'score', 'class', 'localities'],
    areas,
    unscoredFields: ['code', 'name', 'state', 'localities'],
    unscored,
    /* "NAME|STATE" for localities whose centre is offshore and that were
       placed in the nearest SA2 instead. */
    nearest,
    counts: { scored: areas.length, reportRows: report.rows.length, unmatched: unmatched.length,
      localitiesPlaced: (gazetteer.items || []).length - unplaced.length, localitiesNearest: nearest.length, localitiesUnplaced: unplaced.length },
    unmatched: unmatched.map((r) => r.name + ' (' + r.state + ')'),
    unplacedSample: unplaced.slice(0, 50)
  };
}
