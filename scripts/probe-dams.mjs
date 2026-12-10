/* Where Australian dam levels are published for machines, and on what terms.

   Asked for: dam levels on the dashboard, in place of flooded roads. Before
   building anything this finds out which sources can be read:

     1. BOM's anonymous FTP (the only way this project reads BOM): is
        water-storage data anywhere on it?
     2. Open data catalogues (data.gov.au, the states' CKAN portals) --
        published datasets with a licence on them.
     3. The water authorities' own dam-level pages: whether they answer a
        plain request, and any data files or APIs they name.

   Plain requests with this project's user agent. A site that challenges
   automated requests is recorded as such and not pursued.

   Run: node scripts/probe-dams.mjs   (writes data/dams-probe.json) */
import { writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const UA = 'Mozilla/5.0 (compatible; NewsRadar/1.0; +https://drec-oncall-updates-site.lacey-wood.workers.dev)';
const report = { at: new Date().toISOString(), ftp: [], catalogues: [], pages: [], dataUrls: [] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (s) => String(s || '').replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const abs = (h, b) => { try { return new URL(h, b).href; } catch { return null; } };

const get = async (url, accept) => {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 30000);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: accept || '*/*' }, signal: ctrl.signal, redirect: 'follow' });
    const type = (res.headers.get('content-type') || '').split(';')[0];
    const text = /zip|octet|spreadsheet|excel|pdf/.test(type) ? '' : await res.text();
    return { status: res.status, type, text, finalUrl: res.url, xfo: res.headers.get('x-frame-options'), csp: (res.headers.get('content-security-policy') || '').match(/frame-ancestors[^;]*/)?.[0] };
  } catch (e) { return { error: e.name === 'AbortError' ? 'timeout' : String(e.message).slice(0, 160) }; }
  finally { clearTimeout(t); }
};

/* 1. BOM FTP. */
const ftpList = (url) => {
  try {
    return execFileSync('curl', ['-sS', '--max-time', '60', '-A', UA, '--list-only', url], { encoding: 'utf8', maxBuffer: 64 << 20 })
      .split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  } catch (e) { return { error: String(e.stderr || e.message).slice(0, 200) }; }
};
for (const dir of ['ftp://ftp.bom.gov.au/anon/gen/', 'ftp://ftp.bom.gov.au/anon/home/', 'ftp://ftp.bom.gov.au/anon2/home/',
  'ftp://ftp.bom.gov.au/anon/gen/water/', 'ftp://ftp.bom.gov.au/anon/home/water/', 'ftp://ftp.bom.gov.au/anon2/home/water/']) {
  const l = ftpList(dir);
  const row = { dir, error: l.error, count: Array.isArray(l) ? l.length : 0,
    entries: Array.isArray(l) ? (l.length <= 80 ? l : l.filter((x) => /water|stor|dam|hydro|reserv|wdo|wiski/i.test(x)).slice(0, 80)) : undefined };
  report.ftp.push(row);
  console.log('ftp ' + dir + ': ' + (l.error || l.length + ' entries; ' + JSON.stringify(row.entries).slice(0, 300)));
}
/* One level down into anything water-shaped. */
for (const row of report.ftp.slice()) {
  for (const e of (row.entries || []).filter((x) => /water|stor|dam|hydro|reserv/i.test(x) && !/\.\w{2,4}$/.test(x)).slice(0, 6)) {
    const dir = row.dir + e + '/';
    const l = ftpList(dir);
    report.ftp.push({ dir, error: l.error, count: Array.isArray(l) ? l.length : 0, entries: Array.isArray(l) ? l.slice(0, 120) : undefined });
    console.log('ftp ' + dir + ': ' + (l.error || l.length + ' entries; ' + JSON.stringify(l.slice(0, 15))));
  }
}

/* 2. Open data catalogues (CKAN). */
const CKAN = [
  ['data.gov.au', 'https://data.gov.au/data/api/3/action/package_search'],
  ['QLD', 'https://www.data.qld.gov.au/api/3/action/package_search'],
  ['NSW', 'https://data.nsw.gov.au/data/api/3/action/package_search'],
  ['VIC', 'https://discover.data.vic.gov.au/api/3/action/package_search'],
  ['SA', 'https://data.sa.gov.au/data/api/3/action/package_search'],
  ['WA', 'https://catalogue.data.wa.gov.au/api/3/action/package_search'],
  ['TAS', 'https://data.gov.au/data/api/3/action/package_search?fq=organization:tasmanian*']
];
for (const [label, base] of CKAN) {
  for (const q of ['dam levels', 'water storage levels']) {
    const url = base + (base.includes('?') ? '&' : '?') + 'rows=15&q=' + encodeURIComponent(q);
    const r = await get(url, 'application/json');
    let j = null; try { j = JSON.parse(r.text); } catch {}
    const results = j && j.result ? (j.result.results || []).map((p) => ({ title: p.title, org: p.organization && p.organization.title,
      licence: p.license_title || p.license_id, modified: p.metadata_modified, notes: strip(p.notes).slice(0, 300),
      resources: (p.resources || []).slice(0, 8).map((x) => ({ name: x.name, format: x.format, url: x.url, modified: x.last_modified || x.metadata_modified })) })) : undefined;
    report.catalogues.push({ label, q, status: r.status, error: r.error, count: j && j.result && j.result.count, results, head: j ? undefined : String(r.text || '').slice(0, 160) });
    console.log(String(r.status || r.error).padEnd(8) + label + ' "' + q + '": ' + (j && j.result ? j.result.count + '  ' + results.slice(0, 5).map((x) => x.title + ' [' + x.licence + ']').join(' | ') : (r.type || '')));
    await sleep(500);
  }
}

/* 3. Water authorities' dam-level pages. */
const DATA_RE = /https?:\/\/[^\s"'`<>)]+?\.(?:json|csv|xlsx?|xml)(?:\?[^\s"'`<>)]*)?|https?:\/\/[^\s"'`<>)]*(?:\/api\/|arcgis|FeatureServer|MapServer|kiwis|KiWIS|webservice)[^\s"'`<>)]*/gi;
const PAGES = [
  ['QLD Seqwater', 'https://www.seqwater.com.au/dam-levels'],
  ['QLD Sunwater', 'https://www.sunwater.com.au/dam-levels/'],
  ['NSW WaterNSW', 'https://www.waternsw.com.au/nsw-dams/dam-levels'],
  ['NSW WaterNSW realtime', 'https://realtimedata.waternsw.com.au/'],
  ['VIC Melbourne Water', 'https://www.melbournewater.com.au/water-and-environment/water-management/water-storage-levels'],
  ['VIC Melbourne Water API', 'https://api.melbournewater.com.au/'],
  ['VIC Goulburn-Murray Water', 'https://www.g-mwater.com.au/water-resources/storage-levels'],
  ['SA Water', 'https://www.sawater.com.au/water-and-the-environment/water-sources/reservoir-levels'],
  ['WA Water Corporation', 'https://www.watercorporation.com.au/Our-water/Rainfall-and-dams/Dam-levels'],
  ['ACT Icon Water', 'https://www.iconwater.com.au/water-education/water-and-sewerage-system/dams/water-storage-levels'],
  ['TAS Hydro Tasmania', 'https://www.hydro.com.au/water/lake-levels'],
  ['NT Power and Water', 'https://www.powerwater.com.au/community-and-education/drinking-water/darwin-river-dam-levels'],
  ['MDBA river murray', 'https://riverdata.mdba.gov.au/'],
  ['MDBA storage', 'https://www.mdba.gov.au/water-management/river-murray-system/river-murray-system-storages']
];
for (const [label, url] of PAGES) {
  const r = await get(url, 'text/html,application/xhtml+xml,*/*;q=0.5');
  const t = r.text || '';
  const row = { label, url, status: r.status, error: r.error, type: r.type, finalUrl: r.finalUrl !== url ? r.finalUrl : undefined,
    title: strip((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(t) || [])[1]).slice(0, 140),
    challenge: /just a moment|cf-chl|captcha|access denied|request unsuccessful|incapsula/i.test(t.slice(0, 5000)) || undefined,
    frame: { xfo: r.xfo, csp: r.csp },
    percentHits: (strip(t).match(/[A-Z][\w' ]{2,40}?(?:Dam|Lake|Reservoir|Weir)[^%]{0,60}?\d{1,3}(?:\.\d+)?\s?%/g) || []).slice(0, 12),
    links: [...t.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)].map((m) => ({ href: abs(m[1], r.finalUrl || url), text: strip(m[2]).slice(0, 80) }))
      .filter((l) => l.href && /api|json|csv|download|data|terms|copyright|licen|open/i.test(l.href + ' ' + l.text)).slice(0, 30),
    licence: [...new Set((strip(t).match(/(creative commons[^.]{0,80}|cc[ -]by[^.;,<]{0,20}|copyright[^.]{0,120}|terms of use[^.]{0,80})/gi) || []).map((x) => x.slice(0, 160)))].slice(0, 6),
    text: strip(t).slice(0, 1500) };
  for (const m of t.match(DATA_RE) || []) if (report.dataUrls.length < 300 && !report.dataUrls.some((d) => d.url === m)) report.dataUrls.push({ url: m, from: label });
  report.pages.push(row);
  console.log(String(r.status || r.error).padEnd(8) + label.padEnd(28) + (row.challenge ? '[challenge -- not pursued] ' : '') + row.title +
    '  %hits=' + row.percentHits.length + '  frame=' + JSON.stringify(row.frame));
  await sleep(700);
}

mkdirSync('data', { recursive: true });
writeFileSync('data/dams-probe.json', JSON.stringify(report, null, 1) + '\n');
console.log('\nwrote data/dams-probe.json; data URLs seen: ' + report.dataUrls.length);
