/* Builds data/adri.json, the file the "Disaster resilience" suburb lookup
   reads: every SA2 the ADRI 2 report scores, with the suburbs that sit in
   it.

   Inputs:
     data/adri-scores.json  the report's scores (scripts/parse-adri-report.mjs)
     data/gazetteer.json    every ABS suburb and locality, with its centroid
     the ABS's own ArcGIS server, ASGS 2021 SA2 boundaries (CC BY 4.0) --
       the edition ADRI 2 is published on, and the gazetteer's edition, so
       pinned rather than "newest"

   Fetched generalised (about 50 m), which is far finer than the question
   "which SA2 is this suburb's centre in" needs, and keeps the download
   small. The boundaries are used here and not kept.

   Run: node scripts/build-adri.mjs   (needs the network; see adri.yml) */
import { readFileSync, writeFileSync } from 'node:fs';
import { buildAdriData, bboxOf } from './lib/adri.mjs';

const LAYER_SERVICE = 'https://geo.abs.gov.au/arcgis/rest/services/ASGS2021/SA2/MapServer';
const PAGE = 100;
const STATE_CODES = {
  'NEW SOUTH WALES': 'NSW', 'VICTORIA': 'VIC', 'QUEENSLAND': 'QLD', 'SOUTH AUSTRALIA': 'SA',
  'WESTERN AUSTRALIA': 'WA', 'TASMANIA': 'TAS', 'NORTHERN TERRITORY': 'NT',
  'AUSTRALIAN CAPITAL TERRITORY': 'ACT', 'OTHER TERRITORIES': 'OT'
};

const get = async (url) => {
  for (let attempt = 1; ; attempt++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 90000);
    try {
      const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: ctrl.signal });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const body = await res.json();
      if (body.error) throw new Error(body.error.message);
      return body;
    } catch (e) {
      if (attempt >= 3) throw new Error(e.message + ' for ' + url.slice(0, 140));
      await new Promise((r) => setTimeout(r, 3000 * attempt));
    } finally { clearTimeout(t); }
  }
};

const scores = JSON.parse(readFileSync('data/adri-scores.json', 'utf8'));
const gazetteer = JSON.parse(readFileSync('data/gazetteer.json', 'utf8'));
if (!/2021/.test(gazetteer.edition || '')) throw new Error('gazetteer is ' + gazetteer.edition + '; ADRI 2 is on ASGS 2021');

const meta = await get(LAYER_SERVICE + '?f=json');
const layerId = (meta.layers || [])[0] && meta.layers[0].id;
if (layerId === undefined) throw new Error('no layer in ' + LAYER_SERVICE);
const layerUrl = LAYER_SERVICE + '/' + layerId;
const lm = await get(layerUrl + '?f=json');
const names = (lm.fields || []).map((f) => f.name);
const F = {
  code: names.find((n) => /^SA2_CODE/i.test(n)) || names.find((n) => /^SA2_MAIN/i.test(n)),
  name: names.find((n) => /^SA2_NAME/i.test(n)),
  state: names.find((n) => /^STATE_NAME|^STE_NAME/i.test(n))
};
if (!F.code || !F.name || !F.state) throw new Error('fields not found in: ' + names.join(', '));
console.log('layer ' + layerUrl + '  fields ' + JSON.stringify(F));

const count = (await get(layerUrl + '/query?where=1%3D1&returnCountOnly=true&f=json')).count;
console.log('SA2s: ' + count);
const sa2s = [], polys = [];
for (let offset = 0; offset < count; offset += PAGE) {
  const page = await get(layerUrl + '/query?where=1%3D1&outFields=' + encodeURIComponent([F.code, F.name, F.state].join(',')) +
    '&returnGeometry=true&outSR=4326&maxAllowableOffset=0.0005&geometryPrecision=5' +
    '&orderByFields=' + encodeURIComponent(F.code) + '&resultOffset=' + offset + '&resultRecordCount=' + PAGE + '&f=json');
  for (const feat of page.features || []) {
    const a = feat.attributes || {};
    const code = String(a[F.code]);
    const state = STATE_CODES[String(a[F.state] || '').toUpperCase()] || String(a[F.state] || '');
    sa2s.push({ code, name: String(a[F.name] || '').trim(), state });
    const rings = feat.geometry && feat.geometry.rings;
    if (rings && rings.length) polys.push({ code, state, rings, bbox: bboxOf(rings) });
  }
  console.log('  ' + Math.min(offset + PAGE, count) + '/' + count);
}

const report = {
  generated: scores.generated, bands: scores.bands,
  rows: scores.rows.map(([name, state, remoteness, score, cls]) => ({ name, state, remoteness, score, class: cls }))
};
const out = buildAdriData({ report, sa2s, polys, gazetteer, source: {
  scores: scores.report + ', ' + scores.publisher + ' (' + scores.site + '), generated ' + scores.generated,
  licence: scores.licence, attribution: scores.attribution,
  boundaries: layerUrl + ' (ASGS 2021 SA2, © Australian Bureau of Statistics, CC BY 4.0)',
  localities: 'data/gazetteer.json (' + gazetteer.edition + ' suburbs and localities)',
  method: 'Each suburb is placed in the SA2 that contains its ABS centroid; one whose centroid is offshore, in the nearest SA2 within 4 km.'
} });
out.builtAt = Date.now();
writeFileSync('data/adri.json', JSON.stringify(out));
console.log('\nwrote data/adri.json  ' + Math.round(JSON.stringify(out).length / 1024) + ' KB  ' + JSON.stringify(out.counts));
if (out.unmatched.length) console.log('report rows with no ABS SA2: ' + out.unmatched.join('; '));
/* A report row that matches no SA2 is a name the join could not read --
   a handful is a naming difference worth looking at, many is a wrong
   edition. */
if (out.counts.unmatched > 20) { console.error('too many unmatched rows; not trusting this build'); process.exit(1); }
