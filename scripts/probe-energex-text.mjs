/* Can the dashboard read Energex's own "emergency outages text view"?

   Asked for (17 Dec): read Energex from
   https://www.energex.com.au/outages/outage-finder/emergency-outages-text-view/
   Energex's site challenged automated requests when this project first
   tried it, which is why Energex is read from the public ArcGIS layer. This
   makes ONE plain request to the page (and to the static GeoJSON files it
   may draw on) with this project's own user agent and records exactly what
   came back. A challenge is recorded and not pursued.

   If the page answers, it records the table it shows, so it can be
   compared with the ArcGIS layer the dashboard reads now.

   Run: node scripts/probe-energex-text.mjs   (writes data/energex-text-probe.json) */
import { writeFileSync, mkdirSync } from 'node:fs';

const UA = 'Mozilla/5.0 (compatible; NewsRadar/1.0; +https://drec-oncall-updates-site.lacey-wood.workers.dev)';
const out = { at: new Date().toISOString(), requests: [] };
const strip = (s) => String(s || '').replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

async function get(label, url, accept) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 30000);
  let row;
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: accept }, signal: ctrl.signal, redirect: 'follow' });
    const text = await res.text();
    const challenged = /just a moment|cf-chl|challenge-platform|captcha|incapsula|access denied|request unsuccessful/i.test(text.slice(0, 6000));
    row = { label, url, status: res.status, type: (res.headers.get('content-type') || '').split(';')[0], size: text.length,
      server: res.headers.get('server'), cfRay: !!res.headers.get('cf-ray'), challenged: challenged || undefined, finalUrl: res.url !== url ? res.url : undefined,
      title: strip((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(text) || [])[1]).slice(0, 160) };
    if (!challenged && res.ok) {
      row.tables = [...text.matchAll(/<table[\s\S]*?<\/table>/gi)].length;
      const rows = [...text.matchAll(/<tr[\s\S]*?<\/tr>/gi)].map((m) => [...m[0].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)].map((c) => strip(c[1])));
      row.rowCount = rows.length;
      row.headerRow = rows[0];
      row.sampleRows = rows.slice(1, 15);
      row.dataUrls = [...new Set(text.match(/[\w\/.:-]+\.(?:geojson|json|csv)\b|\/api\/[\w\/.-]+/gi) || [])].slice(0, 30);
      row.text = strip(text).slice(0, 3000);
      if (/json/.test(row.type)) { try { const j = JSON.parse(text); row.features = Array.isArray(j.features) ? j.features.length : undefined;
        row.sampleProps = j.features && j.features[0] && j.features[0].properties; } catch {} }
    } else row.head = strip(text).slice(0, 400);
  } catch (e) { row = { label, url, error: e.name === 'AbortError' ? 'timeout' : String(e.message).slice(0, 160) }; }
  finally { clearTimeout(t); }
  out.requests.push(row);
  console.log(String(row.status || row.error).padEnd(8) + label.padEnd(30) + (row.challenged ? '[challenge -- not pursued] ' : '') +
    (row.size || 0) + 'B ' + (row.type || '') + (row.rowCount !== undefined ? ' table rows=' + row.rowCount : '') + (row.features !== undefined ? ' features=' + row.features : ''));
  await new Promise((r) => setTimeout(r, 1500));
  return row;
}

await get('Energex text view', 'https://www.energex.com.au/outages/outage-finder/emergency-outages-text-view/', 'text/html,application/xhtml+xml,*/*;q=0.5');
await get('Energex unplanned GeoJSON', 'https://www.energex.com.au/static/Energex/energex_po_current_unplanned.geojson', 'application/json');
/* What the dashboard reads now, for comparison. */
const arc = await get('ArcGIS layer (current source)', 'https://services.arcgis.com/bfVzktoY0OhzQCDj/arcgis/rest/services/VwEnergexOutages/FeatureServer/0/query?where=1%3D1&outFields=*&outSR=4326&resultRecordCount=400&f=geojson', 'application/json');

mkdirSync('data', { recursive: true });
writeFileSync('data/energex-text-probe.json', JSON.stringify(out, null, 1) + '\n');
console.log('wrote data/energex-text-probe.json');
