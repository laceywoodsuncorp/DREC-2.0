/* Why the dashboard shows almost no unplanned Energex outages.

   Reported 17 Dec: Energex unplanned outages are not showing. The capture
   that day held 155 Energex rows -- 4 unplanned, the newest 4 days old, and
   151 planned (some "Cancelled"). Energex's own site and static files
   challenge automated requests (probe-energex-text.mjs), so Energex is read
   from the QRA's public ArcGIS layer VwEnergexOutages.

   This looks at that layer whole -- what TYPE, STATUS and EXTRACTED
   (the time each row was extracted from Energex) say -- and searches ArcGIS
   Online for every other public layer carrying Energex outages, with how
   recently each was updated. Plain queries to a public service.

   Run: node scripts/probe-energex-layers.mjs   (writes data/energex-layers-probe.json) */
import { writeFileSync, mkdirSync } from 'node:fs';

const UA = 'Mozilla/5.0 (compatible; NewsRadar/1.0; +https://drec-oncall-updates-site.lacey-wood.workers.dev)';
const out = { at: new Date().toISOString(), layers: [], search: [] };
const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
async function getJson(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 45000);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: ctrl.signal });
    return { status: res.status, json: await res.json().catch(() => null) };
  } catch (e) { return { error: String(e.message).slice(0, 120) }; }
  finally { clearTimeout(t); }
}

/* A layer whole: every row's TYPE / STATUS / timing fields, summarised. */
async function summarise(label, base) {
  const meta = await getJson(base + '?f=json');
  const fields = ((meta.json && meta.json.fields) || []).map((f) => f.name);
  const editInfo = meta.json && meta.json.editingInfo;
  const rows = [];
  for (let offset = 0; offset < 4000; offset += 1000) {
    const r = await getJson(base + '/query?where=1%3D1&outFields=*&returnGeometry=false&resultOffset=' + offset + '&resultRecordCount=1000&f=json');
    const feats = (r.json && r.json.features) || [];
    rows.push(...feats.map((f) => f.attributes));
    if (feats.length < 1000) break;
  }
  const pick = (k) => fields.find((f) => new RegExp('^' + k + '$', 'i').test(f));
  const F = { type: pick('TYPE') || pick('OUTAGE_TYPE'), status: pick('STATUS'), extracted: pick('EXTRACTED') || pick('LAST_UPDATED'),
    start: pick('START') || pick('START_TIME'), cust: pick('CUSTOMERS_AFFECTED') };
  const tally = (k) => { const t = {}; rows.forEach((r) => { const v = String(r[k]); t[v] = (t[v] || 0) + 1; }); return t; };
  const ext = F.extracted ? rows.map((r) => r[F.extracted]).filter(Number.isFinite) : [];
  const unpl = F.type ? rows.filter((r) => /unplan|emerg|fault/i.test(String(r[F.type]))) : [];
  const row = { label, base, status: meta.status, name: meta.json && meta.json.name, fields, lastEdit: iso(editInfo && editInfo.lastEditDate),
    dataLastEdit: iso(editInfo && editInfo.dataLastEditDate), rows: rows.length,
    byType: F.type ? tally(F.type) : null, byStatus: F.status ? tally(F.status) : null,
    extractedNewest: iso(Math.max(...ext)), extractedOldest: iso(Math.min(...ext)),
    unplanned: unpl.map((r) => ({ id: r.EVENT_ID, status: r[F.status], start: iso(r[F.start]), customers: r[F.cust], suburbs: r.SUBURBS, extracted: iso(r[F.extracted]) })).slice(0, 30) };
  out.layers.push(row);
  console.log('\n' + label + ': ' + row.rows + ' rows; lastEdit ' + row.lastEdit + ' dataLastEdit ' + row.dataLastEdit);
  console.log('  by type ' + JSON.stringify(row.byType) + '  by status ' + JSON.stringify(row.byStatus));
  console.log('  extracted newest ' + row.extractedNewest + ' oldest ' + row.extractedOldest);
  console.log('  unplanned: ' + JSON.stringify(row.unplanned.slice(0, 8)));
}

await summarise('VwEnergexOutages layer 0 (areas)', 'https://services.arcgis.com/bfVzktoY0OhzQCDj/arcgis/rest/services/VwEnergexOutages/FeatureServer/0');
await summarise('VwEnergexOutages layer 1 (points)', 'https://services.arcgis.com/bfVzktoY0OhzQCDj/arcgis/rest/services/VwEnergexOutages/FeatureServer/1');
await summarise('VwErgonOutages-equivalent check: Ergon layer 0', 'https://services.arcgis.com/bfVzktoY0OhzQCDj/arcgis/rest/services/VwErgonOutages/FeatureServer/0');

/* Every other public layer carrying Energex outages. */
for (const q of ['energex outages', 'energex unplanned', 'energex', 'power outages south east queensland']) {
  const r = await getJson('https://www.arcgis.com/sharing/rest/search?f=json&num=40&sortField=modified&sortOrder=desc&q=' + encodeURIComponent(q + ' type:"Feature Service"'));
  const items = ((r.json && r.json.results) || []).map((x) => ({ id: x.id, title: x.title, owner: x.owner, access: x.access, url: x.url,
    modified: iso(x.modified), snippet: String(x.snippet || '').slice(0, 160) }));
  out.search.push({ q, total: r.json && r.json.total, items });
  console.log('\nsearch "' + q + '": ' + (r.json && r.json.total) + '  ' + items.slice(0, 12).map((x) => x.title + ' (' + x.owner + ', ' + x.modified + ')').join(' | '));
}

mkdirSync('data', { recursive: true });
writeFileSync('data/energex-layers-probe.json', JSON.stringify(out, null, 1) + '\n');
console.log('\nwrote data/energex-layers-probe.json');
