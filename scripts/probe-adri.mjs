/* Where the Australian Disaster Resilience Index is published, in what
   shape, and on what terms.

   Asked for: a suburb lookup, beside the census explorer, on the Natural
   Hazards Research Australia resilience map (the Australian Disaster
   Resilience Index, made by the Bushfire and Natural Hazards CRC). Before
   building anything this finds out:

     1. What the map site loads -- its pages, its scripts, and any data
        files or services those name.
     2. Whether the index is offered as a download (data.gov.au, AURIN, the
        research centre's own pages), and the licence it is offered under.
     3. Whether the ABS still serves the 2016 SA2 boundaries the index is
        built on, so a suburb can be placed in its SA2.

   Plain requests with this project's own user agent. Nothing that refuses
   an automated request is retried another way.

   Run: node scripts/probe-adri.mjs   (writes data/adri-probe.json) */
import { writeFileSync, mkdirSync } from 'node:fs';

const UA = 'Mozilla/5.0 (compatible; NewsRadar/1.0; +https://drec-oncall-updates-site.lacey-wood.workers.dev)';
const report = { at: new Date().toISOString(), pages: [], scripts: [], catalogues: [], abs: [], dataUrls: [] };

const get = async (url, accept) => {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 30000);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: accept || '*/*' }, signal: ctrl.signal, redirect: 'follow' });
    const type = (res.headers.get('content-type') || '').split(';')[0];
    const len = Number(res.headers.get('content-length') || 0);
    const binary = /zip|octet|spreadsheet|excel|pdf/.test(type);
    const text = binary ? '' : await res.text();
    return { status: res.status, type, len, text, finalUrl: res.url };
  } catch (e) { return { error: e.name === 'AbortError' ? 'timeout' : String(e.message).slice(0, 160) }; }
  finally { clearTimeout(t); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (s) => String(s || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const abs = (href, base) => { try { return new URL(href, base).href; } catch { return null; } };

/* Data-looking URLs anywhere in a body. */
const DATA_RE = /https?:\/\/[^\s"'`<>)]+?\.(?:geojson|json|csv|xlsx?|zip|pbf|mvt|topojson)(?:\?[^\s"'`<>)]*)?|https?:\/\/[^\s"'`<>)]*(?:arcgis|FeatureServer|MapServer|\/api\/|tiles|mapbox|carto|s3\.amazonaws|blob\.core|storage\.googleapis)[^\s"'`<>)]*/gi;
const noteData = (text, from) => {
  for (const m of String(text || '').match(DATA_RE) || []) {
    if (report.dataUrls.length < 300 && !report.dataUrls.some((d) => d.url === m)) report.dataUrls.push({ url: m, from });
  }
};
/* Relative fetch targets in a script: fetch("/data/x.json"), axios.get('...'). */
const RELATIVE_RE = /["'`](\/?[\w./-]+\.(?:geojson|json|csv|xlsx?|zip|pbf|topojson))["'`]/gi;

const LICENCE_RE = /(creative commons|cc[ -]by[^.;,<]{0,20}|licen[cs]e[^.<]{0,160}|copyright[^.<]{0,160}|terms of use[^.<]{0,160}|attribution[^.<]{0,160})/gi;

async function page(url, label, follow) {
  const r = await get(url, 'text/html,application/xhtml+xml,*/*;q=0.5');
  const t = r.text || '';
  const row = { label, url, status: r.status, error: r.error, type: r.type, finalUrl: r.finalUrl !== url ? r.finalUrl : undefined,
    title: strip((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(t) || [])[1]).slice(0, 160) };
  row.challenge = /just a moment|cf-chl|captcha|access denied/i.test(t.slice(0, 4000)) || undefined;
  const links = [...t.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)]
    .map((m) => ({ href: abs(m[1], r.finalUrl || url), text: strip(m[2]).slice(0, 100) }))
    .filter((l) => l.href);
  row.relevantLinks = links.filter((l) => /adri|resilien|download|data|\.csv|\.xlsx?|\.zip|\.geojson|licen|terms|method|technical/i.test(l.href + ' ' + l.text)).slice(0, 60);
  row.scripts = [...t.matchAll(/<script\b[^>]*src=["']([^"']+)["']/gi)].map((m) => abs(m[1], r.finalUrl || url)).filter(Boolean).slice(0, 30);
  row.licence = [...new Set((strip(t).match(LICENCE_RE) || []).map((s) => s.slice(0, 220)))].slice(0, 12);
  row.text = strip(t.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ')).slice(0, 2500);
  noteData(t, url);
  report.pages.push(row);
  console.log(String(row.status || row.error).padEnd(8) + label + '  ' + (row.title || '') + (row.challenge ? '  [challenge -- not pursued]' : ''));
  if (follow && !row.challenge && r.status === 200) {
    const origin = new URL(r.finalUrl || url).origin;
    const same = [...new Set(links.map((l) => l.href.split('#')[0]).filter((h) => h.startsWith(origin) && h !== url))].slice(0, follow);
    for (const h of same) { await sleep(500); await page(h, label + ' > ' + h.slice(origin.length), 0); }
  }
  return row;
}

/* 1. The map site and the research centre's pages. */
/* The map site and the research centre's site answered the first run
   with a bot challenge. An operator who challenges automated requests has
   decided against them, so they are not asked again, by any route. */
const SKIP_CHALLENGED = process.env.ADRI_SKIP_SITES !== '0';
const adriHome = SKIP_CHALLENGED ? { finalUrl: 'https://adri.naturalhazards.com.au/' } : await page('https://adri.bnhcrc.com.au/', 'ADRI map site', 15);
for (const [label, url] of SKIP_CHALLENGED ? [['AIDR knowledge hub search', 'https://knowledge.aidr.org.au/search/?q=australian+disaster+resilience+index']] : [
  ['NHRA ADRI project', 'https://www.naturalhazards.com.au/research/research-projects/australian-disaster-resilience-index'],
  ['NHRA site search', 'https://www.naturalhazards.com.au/search?search_api_fulltext=disaster%20resilience%20index'],
  ['BNHCRC ADRI page', 'https://www.bnhcrc.com.au/research/resilience-index'],
  ['BNHCRC ADRI hazard note', 'https://www.bnhcrc.com.au/hazardnotes/66'],
  ['AIDR knowledge hub search', 'https://knowledge.aidr.org.au/search/?q=australian+disaster+resilience+index']
]) { await sleep(600); await page(url, label, 0); }

/* The map site's scripts, for the data they load. */
const scriptUrls = [...new Set(report.pages.filter((p) => p.url.includes('adri.')).flatMap((p) => p.scripts))].slice(0, 20);
for (const s of scriptUrls) {
  const r = await get(s, '*/*');
  const t = r.text || '';
  const rel = [...new Set([...t.matchAll(RELATIVE_RE)].map((m) => m[1]))].slice(0, 60);
  noteData(t, s);
  report.scripts.push({ url: s, status: r.status, size: t.length, relativeData: rel,
    hints: [...new Set((t.match(/(?:SA2|sa2_[a-z_]+|SA2_MAIN16|SA2_NAME16|adri_[a-z_]+|coping|adaptive|resilience)[\w]*/gi) || []))].slice(0, 60) });
  console.log('script ' + r.status + ' ' + t.length + 'B rel=' + rel.length + '  ' + s);
  await sleep(300);
}

/* Data files the site names, relative to it: what they are, how big, and
   the first of their contents. Only those the site itself loads. */
const candidates = [...new Set([
  ...report.scripts.flatMap((s) => s.relativeData.map((p) => abs(p, adriHome.finalUrl || 'https://adri.bnhcrc.com.au/'))),
  ...report.dataUrls.map((d) => d.url).filter((u) => /adri|bnhcrc|resilien/i.test(u))
])].filter(Boolean).slice(0, 25);
report.dataFiles = [];
for (const u of candidates) {
  const r = await get(u, 'application/json, text/csv, */*');
  const row = { url: u, status: r.status, error: r.error, type: r.type, len: r.len || (r.text || '').length, head: String(r.text || '').slice(0, 1200) };
  try {
    const j = JSON.parse(r.text);
    row.json = { keys: Object.keys(j).slice(0, 20), features: Array.isArray(j.features) ? j.features.length : undefined,
      sampleProps: j.features && j.features[0] && j.features[0].properties };
  } catch {}
  report.dataFiles.push(row);
  console.log('data ' + (r.status || r.error) + ' ' + row.len + 'B ' + r.type + '  ' + u);
  await sleep(400);
}

/* 2. Open data catalogues. */
for (const [label, url] of [
  ['data.gov.au', 'https://data.gov.au/data/api/3/action/package_search?q=%22disaster%20resilience%20index%22&rows=20'],
  ['data.gov.au (ADRI)', 'https://data.gov.au/data/api/3/action/package_search?q=ADRI&rows=20'],
  ['AURIN', 'https://data.aurin.org.au/api/3/action/package_search?q=disaster%20resilience&rows=20'],
  ['AURIN (ADRI)', 'https://data.aurin.org.au/api/3/action/package_search?q=ADRI&rows=20']
]) {
  const r = await get(url, 'application/json');
  const row = { label, url, status: r.status, error: r.error };
  try {
    const j = JSON.parse(r.text);
    row.count = j.result && j.result.count;
    row.results = ((j.result && j.result.results) || []).map((p) => ({
      title: p.title, name: p.name, org: p.organization && p.organization.title, licence: p.license_title || p.license_id,
      notes: strip(p.notes).slice(0, 400),
      resources: (p.resources || []).map((x) => ({ name: x.name, format: x.format, url: x.url, size: x.size }))
    }));
  } catch { row.head = String(r.text || '').slice(0, 300); }
  report.catalogues.push(row);
  console.log(String(r.status || r.error).padEnd(8) + label + ': ' + (row.count ?? '?') + ' results' +
    (row.results ? '  ' + row.results.slice(0, 5).map((x) => x.title + ' [' + x.licence + ']').join(' | ') : ''));
  await sleep(600);
}

/* 2b. Public catalogues of hosted map layers: an owner who publishes a
   layer there publicly, with its licence on the item, has published it. */
report.arcgis = [];
for (const q of ['"disaster resilience index"', 'ADRI resilience', 'adri sa2', 'bnhcrc resilience']) {
  const url = 'https://www.arcgis.com/sharing/rest/search?f=json&num=30&q=' + encodeURIComponent(q);
  const r = await get(url, 'application/json');
  let j = null; try { j = JSON.parse(r.text); } catch {}
  const rows = ((j && j.results) || []).map((x) => ({ id: x.id, title: x.title, owner: x.owner, type: x.type, access: x.access,
    url: x.url, licence: strip(x.licenseInfo).slice(0, 300), accessInfo: strip(x.accessInformation).slice(0, 200),
    snippet: strip(x.snippet).slice(0, 200), modified: x.modified && new Date(x.modified).toISOString().slice(0, 10) }));
  report.arcgis.push({ q, status: r.status, total: j && j.total, results: rows });
  console.log('ArcGIS "' + q + '": ' + (j && j.total) + '  ' + rows.slice(0, 8).map((x) => x.title + ' (' + x.owner + ', ' + x.type + ')').join(' | '));
  await sleep(600);
}
for (const [label, url] of [
  ['data.gov.au (resilience index)', 'https://data.gov.au/data/api/3/action/package_search?q=resilience%20index&rows=20'],
  ['AURIN catalogue API', 'https://data.aurin.org.au/api/datasets?q=disaster%20resilience'],
  ['AURIN catalogue API (alt)', 'https://data.aurin.org.au/api/v1/datasets?search=disaster%20resilience']
]) {
  const r = await get(url, 'application/json');
  let j = null; try { j = JSON.parse(r.text); } catch {}
  report.catalogues.push({ label, url, status: r.status, type: r.type,
    results: j && j.result ? (j.result.results || []).map((p) => ({ title: p.title, org: p.organization && p.organization.title, licence: p.license_title,
      resources: (p.resources || []).map((x) => ({ name: x.name, format: x.format, url: x.url })) })) : undefined,
    json: j && !j.result ? JSON.stringify(j).slice(0, 1500) : undefined, head: j ? undefined : String(r.text || '').slice(0, 200) });
  console.log(String(r.status || r.error).padEnd(8) + label + '  ' + (j && j.result ? j.result.count + ' results: ' + j.result.results.slice(0, 6).map((p) => p.title).join(' | ') : (j ? 'json' : r.type)));
  await sleep(600);
}

/* 3. ABS boundaries the index is built on. */
for (const [label, url] of [
  ['ABS ASGS2016 SA2 layer', 'https://geo.abs.gov.au/arcgis/rest/services/ASGS2016/SA2/MapServer/0?f=json'],
  ['ABS ASGS2016 SA2 count', 'https://geo.abs.gov.au/arcgis/rest/services/ASGS2016/SA2/MapServer/0/query?where=1%3D1&returnCountOnly=true&f=json'],
  ['ABS ASGS2016 services', 'https://geo.abs.gov.au/arcgis/rest/services/ASGS2016?f=json'],
  ['ABS ASGS2021 SA2 layer', 'https://geo.abs.gov.au/arcgis/rest/services/ASGS2021/SA2/MapServer/0?f=json']
]) {
  const r = await get(url, 'application/json');
  let j = null; try { j = JSON.parse(r.text); } catch {}
  report.abs.push({ label, url, status: r.status, error: r.error,
    name: j && j.name, count: j && j.count, maxRecordCount: j && j.maxRecordCount,
    fields: j && j.fields && j.fields.map((f) => f.name), services: j && j.services && j.services.map((s) => s.name + ':' + s.type),
    copyright: j && j.copyrightText, head: j ? undefined : String(r.text || '').slice(0, 200) });
  console.log(String(r.status || r.error).padEnd(8) + label + '  ' + JSON.stringify(j && (j.count ?? j.name ?? (j.services || []).length)));
  await sleep(400);
}

mkdirSync('data', { recursive: true });
writeFileSync('data/adri-probe.json', JSON.stringify(report, null, 1) + '\n');
console.log('\nwrote data/adri-probe.json; data URLs seen: ' + report.dataUrls.length);
