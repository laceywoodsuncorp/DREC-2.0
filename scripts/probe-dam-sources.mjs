/* The detail of each dam-level source the first probe (probe-dams.mjs)
   found readable: the shape of its data, how current it is, and its terms.
   Only sources that answered a plain request; nothing that challenged one
   is asked again.

   Run: node scripts/probe-dam-sources.mjs   (writes data/dam-sources-probe.json) */
import { writeFileSync, mkdirSync } from 'node:fs';

const UA = 'Mozilla/5.0 (compatible; NewsRadar/1.0; +https://drec-oncall-updates-site.lacey-wood.workers.dev)';
const out = { at: new Date().toISOString(), sources: [] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (s) => String(s || '').replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/&#0?39;/g, "'").replace(/\s+/g, ' ').trim();
const get = async (url, accept, ms) => {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms || 40000);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: accept || '*/*' }, signal: ctrl.signal, redirect: 'follow' });
    return { status: res.status, type: (res.headers.get('content-type') || '').split(';')[0], text: await res.text(), finalUrl: res.url,
      lastModified: res.headers.get('last-modified') };
  } catch (e) { return { error: e.name === 'AbortError' ? 'timeout' : String(e.message).slice(0, 160) }; }
  finally { clearTimeout(t); }
};
const challenged = (t) => /just a moment|cf-chl|captcha|request unsuccessful|incapsula/i.test(String(t || '').slice(0, 5000));

async function take(label, url, opts = {}) {
  const r = await get(url, opts.accept, opts.ms);
  const t = r.text || '';
  const row = { label, url, status: r.status, error: r.error, type: r.type, finalUrl: r.finalUrl !== url ? r.finalUrl : undefined,
    lastModified: r.lastModified, size: t.length, challenge: challenged(t) || undefined };
  if (!row.challenge) {
    if (/json/.test(r.type) || /^\s*[[{]/.test(t)) {
      try { const j = JSON.parse(t); row.json = JSON.stringify(j).slice(0, opts.keep || 3000); } catch { row.head = t.slice(0, 1500); }
    } else if (/csv|text\/plain/.test(r.type) || opts.csv) {
      const lines = t.split(/\r?\n/).filter(Boolean);
      row.lines = lines.length; row.head = lines.slice(0, 4).join('\n'); row.tail = lines.slice(-4).join('\n');
    } else {
      row.text = strip(t).slice(0, opts.keep || 4000);
      if (opts.find) row.found = [...new Set(t.match(opts.find) || [])].slice(0, 60);
      row.scripts = [...t.matchAll(/<script\b[^>]*src=["']([^"']+)["']/gi)].map((m) => m[1]).slice(0, 20);
    }
  }
  out.sources.push(row);
  console.log(String(r.status || r.error).padEnd(8) + label.padEnd(34) + (row.challenge ? '[challenge -- not pursued] ' : '') +
    (row.size || 0) + 'B ' + (r.type || '') + (row.lines ? ' lines=' + row.lines : '') + (row.found ? ' found=' + row.found.length : ''));
  await sleep(700);
  return row;
}

if (process.env.ROUND === '1') {
/* Seqwater: the dam cards, any data endpoint in the page, and the terms. */
const seq = await take('Seqwater dam levels', 'https://www.seqwater.com.au/dam-levels', {
  keep: 12000, find: /(?:\/api\/[\w\/-]+|[\w\/-]+\.json|data-[\w-]+="[^"]{0,120}")/g });
await take('Seqwater copyright', 'https://www.seqwater.com.au/copyright', { keep: 3000 });
await take('Seqwater terms', 'https://www.seqwater.com.au/terms-use', { keep: 3000 });
await take('Seqwater disclaimer', 'https://www.seqwater.com.au/disclaimer', { keep: 3000 });

/* Sunwater (regional Queensland). */
for (const u of ['https://www.sunwater.com.au/dams/', 'https://www.sunwater.com.au/dam-storage-levels/', 'https://www.sunwater.com.au/our-dams/',
  'https://www.sunwater.com.au/water-storage-levels/', 'https://www.sunwater.com.au/?s=dam+levels']) {
  await take('Sunwater ' + new URL(u).pathname + new URL(u).search, u, { keep: 2500, find: /href="[^"]*(?:level|storage|dam)[^"]*"/gi });
}

/* Townsville: Ross River and Paluma dams, data.gov.au CSV (CC BY 4.0). */
await take('Townsville dam levels CSV', 'https://data.gov.au/data/dataset/6368b810-0d39-407c-9a4f-a10e3eb2c9e8/resource/1f03c4aa-d045-45f2-95c3-702975e9c3f3/download/tcc-water-dam-levels.csv', { csv: true });

/* Melbourne Water: ArcGIS FeatureServer (CC BY 4.0). */
const mw = 'https://services5.arcgis.com/ZSYwjtv8RKVhkXIL/arcgis/rest/services/MWC_Daily_StorageVolume_CompleteRecord/FeatureServer';
await take('Melbourne Water service', mw + '?f=json', { keep: 2000 });
await take('Melbourne Water layer 0', mw + '/0?f=json', { keep: 4000 });
await take('Melbourne Water latest rows', mw + '/0/query?where=1%3D1&outFields=*&orderByFields=OBJECTID%20DESC&resultRecordCount=12&f=json', { keep: 5000 });
await take('Melbourne Water count', mw + '/0/query?where=1%3D1&returnCountOnly=true&f=json');

/* Water Corporation (WA): the per-dam CSV the page links, and its terms. */
await take('WaterCorp dam CSV (14798)', 'https://www.watercorporation.com.au/api/sitecore/DamsAndRainfall/DailyDamComparisionAsCsv?monitoringPoints=14798&damName=', { csv: true });
await take('WaterCorp dam page detail', 'https://www.watercorporation.com.au/Our-water/Rainfall-and-dams/Dam-levels', {
  keep: 8000, find: /(?:monitoringPoints=\d+[^"'&]*|data-[\w-]+="[^"]{0,160}"|\/api\/sitecore\/DamsAndRainfall\/\w+)/g });
await take('WaterCorp terms', 'https://www.watercorporation.com.au/legal/terms-and-conditions', { keep: 5000 });

/* Hydro Tasmania: lake levels, CC BY 3.0 AU per their water information page. */
await take('Hydro Tas water information', 'https://www.hydro.com.au/water/water-information', {
  keep: 8000, find: /(?:href="[^"]*(?:lake|level|storage|data)[^"]*"|\/api\/[\w\/-]+|[\w\/-]+\.json|[\w\/-]+\.csv)/gi });
await take('Hydro Tas lake levels', 'https://www.hydro.com.au/water/lake-levels', { keep: 6000, find: /(?:\/api\/[\w\/.-]+|[\w\/.-]+\.json|[\w\/.-]+\.csv|data-[\w-]+="[^"]{0,160}")/gi });

/* Icon Water (ACT), longer wait: it timed out at 30 s. */
await take('Icon Water storage levels', 'https://www.iconwater.com.au/water-education/water-and-sewerage-system/dams/water-storage-levels', { ms: 60000, keep: 4000,
  find: /(?:\/api\/[\w\/.-]+|[\w\/.-]+\.json|[\w\/.-]+\.csv|\d{1,3}\.\d+\s?%)/gi });

/* South Australia: the state's real-time water data portal (CC BY on data.sa.gov.au). */
await take('SA water data portal', 'https://water.data.sa.gov.au/', { keep: 2000 });

/* NSW: WaterNSW's Water Insights portal (the open dataset points at it). */
await take('NSW Water Insights', 'https://waterinsights.waternsw.com.au/', { keep: 2000, find: /(?:\/api\/[\w\/.-]+|[\w\/.-]+\.json)/gi });
}

/* Round two (10 Dec): BOM, which the user points to -- its Water Storage
   dashboard covers every capital and ~300 storages. One plain request each
   to BOM's documented water web service and the dashboard; a refusal is
   recorded and not pursued. Plus a sample of the WA and Sunwater feeds the
   first round found, and Melbourne Water's latest by date. */
if (process.env.ROUND !== '1') {
  out.sources = [];
  for (const [label, url] of [
    ['BOM water web service', 'http://www.bom.gov.au/waterdata/services?service=kisters&type=queryServices&request=getRequestInfo&datasource=0&format=json'],
    ['BOM water storage dashboard', 'https://www.bom.gov.au/water/dashboards/'],
    ['BOM water storage page', 'http://www.bom.gov.au/water/waterstorage/'],
    ['BOM water data online', 'http://www.bom.gov.au/waterdata/']
  ]) {
    const r = await get(url, 'application/json, text/html;q=0.9, */*;q=0.5', 30000);
    const t = r.text || '';
    let headers = {};
    try { const h = await fetch(url, { method: 'HEAD', headers: { 'User-Agent': UA }, redirect: 'follow' });
      headers = { status: h.status, xfo: h.headers.get('x-frame-options'), csp: (h.headers.get('content-security-policy') || '').match(/frame-ancestors[^;]*/)?.[0] }; } catch (e) { headers = { error: String(e.message).slice(0, 80) }; }
    const row = { label, url, status: r.status, error: r.error, type: r.type, size: t.length, challenge: challenged(t) || /access denied|reference #/i.test(t.slice(0, 3000)) || undefined,
      head: strip(t).slice(0, 800), frame: headers };
    out.sources.push(row);
    console.log(String(r.status || r.error).padEnd(8) + label.padEnd(34) + (row.challenge ? '[refused -- not pursued] ' : '') + t.length + 'B ' + (r.type || '') + ' frame=' + JSON.stringify(headers));
    await sleep(1500);
  }
  await take('WaterCorp latest (Perth dams)', 'https://www.watercorporation.com.au/api/dams/latest?monitoringPoints=11933,11709,11347,18379,12030,11418,51048,11453,11463,11327,43543,11962,11633', { keep: 4000 });
  await take('WaterCorp terms (text)', 'https://www.watercorporation.com.au/legal/terms-and-conditions', { keep: 30000 });
  await take('Sunwater storage report', 'https://storagelevels.sunwater.com.au/win/reports/win_storages.htm', { keep: 6000 });
  await take('Sunwater terms', 'https://www.sunwater.com.au/terms-of-use/', { keep: 6000 });
  await take('Melbourne Water latest by date', 'https://services5.arcgis.com/ZSYwjtv8RKVhkXIL/arcgis/rest/services/MWC_Daily_StorageVolume_CompleteRecord/FeatureServer/0/query?where=1%3D1&outFields=*&orderByFields=recorddate%20DESC&resultRecordCount=12&f=json', { keep: 3000 });
  writeFileSync('data/dam-sources-probe-2.json', JSON.stringify(out, null, 1) + '\n');
  console.log('wrote data/dam-sources-probe-2.json');
  process.exit(0);
}

mkdirSync('data', { recursive: true });
writeFileSync('data/dam-sources-probe.json', JSON.stringify(out, null, 1) + '\n');
console.log('\nwrote data/dam-sources-probe.json');
