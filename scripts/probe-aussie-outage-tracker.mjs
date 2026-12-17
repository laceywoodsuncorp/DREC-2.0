/* Can Energex be read from Aussie Outage Tracker, and on what terms?

   Asked for (17 Dec): read Energex from Aussie Outage Tracker
   (aussieoutagetracker.com.au), a national aggregator, because the public
   ArcGIS layer the dashboard reads shows only 5 unplanned Energex outages
   and Energex's own site challenges automated requests.

   Plain requests with this project's user agent. Finds: whether the site
   answers them; robots.txt; its terms; whether it publishes data for
   machines (API, JSON, feeds) and what its pages load; its Queensland /
   Energex figures, to compare with the ArcGIS layer. A challenge is
   recorded and not pursued.

   Run: node scripts/probe-aussie-outage-tracker.mjs   (writes data/aot-probe.json) */
import { writeFileSync, mkdirSync } from 'node:fs';

const UA = 'Mozilla/5.0 (compatible; NewsRadar/1.0; +https://drec-oncall-updates-site.lacey-wood.workers.dev)';
const BASE = 'https://aussieoutagetracker.com.au';
const out = { at: new Date().toISOString(), pages: [], dataUrls: [] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (s) => String(s || '').replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/&#0?39;|&rsquo;/g, "'").replace(/\s+/g, ' ').trim();

async function take(label, path, accept, keep) {
  const url = path.startsWith('http') ? path : BASE + path;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 30000);
  let row;
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: accept || 'text/html,*/*;q=0.5' }, signal: ctrl.signal, redirect: 'follow' });
    const text = await res.text();
    const challenged = /just a moment|cf-chl|challenge-platform|captcha|incapsula|access denied/i.test(text.slice(0, 6000));
    row = { label, url, status: res.status, type: (res.headers.get('content-type') || '').split(';')[0], size: text.length,
      server: res.headers.get('server'), challenged: challenged || undefined,
      title: strip((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(text) || [])[1]).slice(0, 160) };
    if (!challenged && res.ok) {
      if (/json/.test(row.type)) row.json = text.slice(0, keep || 4000);
      else if (/text\/plain/.test(row.type)) row.text = text.slice(0, keep || 4000);
      else {
        row.text = strip(text).slice(0, keep || 4000);
        row.scripts = [...text.matchAll(/<script\b[^>]*src=["']([^"']+)["']/gi)].map((m) => m[1]).slice(0, 25);
        row.links = [...new Set([...text.matchAll(/href=["']([^"'#]+)["']/gi)].map((m) => m[1]))]
          .filter((h) => /api|json|feed|rss|data|terms|privacy|about|licen|queensland|qld|energex|network/i.test(h)).slice(0, 60);
        row.nextData = /__NEXT_DATA__|__NUXT__|window\.__INITIAL/i.test(text) || undefined;
        row.inline = [...new Set(text.match(/["'](\/(?:api|_next\/data|data)\/[^"']{1,120})["']/gi) || [])].slice(0, 30);
      }
      for (const m of text.match(/https?:\/\/[^\s"'<>]+?(?:\/api\/|\.json|\/feed|\.geojson)[^\s"'<>]*/gi) || []) {
        if (out.dataUrls.length < 200 && !out.dataUrls.some((d) => d.url === m)) out.dataUrls.push({ url: m, from: label });
      }
    } else row.head = strip(text).slice(0, 300);
  } catch (e) { row = { label, url, error: e.name === 'AbortError' ? 'timeout' : String(e.message).slice(0, 160) }; }
  finally { clearTimeout(t); }
  out.pages.push(row);
  console.log(String(row.status || row.error).padEnd(8) + label.padEnd(30) + (row.challenged ? '[challenge -- not pursued] ' : '') +
    (row.size || 0) + 'B ' + (row.type || '') + '  ' + (row.title || ''));
  await sleep(1500);
  return row;
}

/* Round two: the terms, pricing and feeds pages the first round found
   linked, and whether the site lets other pages frame it. */
if (process.env.ROUND !== '1') {
  for (const pth of ['/legal/terms/', '/pricing/', '/feeds/']) await take(pth, pth, null, 20000);
  out.frame = [];
  for (const pth of ['/', '/locations/qld/', '/locations/qld/brisbane/', '/embed/', '/map/']) {
    try {
      const res = await fetch(BASE + pth, { headers: { 'User-Agent': UA }, redirect: 'follow' });
      await res.text();
      const csp = res.headers.get('content-security-policy') || '';
      const row = { path: pth, status: res.status, xfo: res.headers.get('x-frame-options'), frameAncestors: (csp.match(/frame-ancestors[^;]*/) || [])[0] || null };
      out.frame.push(row);
      console.log('frame ' + pth + ': ' + JSON.stringify(row));
    } catch (e) { console.log('frame ' + pth + ': ' + e.message); }
    await sleep(1200);
  }
  mkdirSync('data', { recursive: true });
  writeFileSync('data/aot-probe-2.json', JSON.stringify(out, null, 1) + '\n');
  console.log('wrote data/aot-probe-2.json');
  process.exit(0);
}
const home = await take('home', '/', null, 6000);
if (home.challenged || home.status !== 200) {
  mkdirSync('data', { recursive: true });
  writeFileSync('data/aot-probe.json', JSON.stringify(out, null, 1) + '\n');
  console.log('home did not answer a plain request; stopping');
  process.exit(0);
}
await take('robots.txt', '/robots.txt', 'text/plain', 3000);
for (const p of ['/terms/', '/terms-of-use/', '/terms-and-conditions/', '/about/', '/api/', '/data/', '/developers/']) await take(p, p, null, 5000);
await take('locations: qld', '/locations/qld/', null, 8000);
await take('network: energex', '/networks/energex/', null, 8000);
await take('locations: act (known page)', '/locations/act/', null, 3000);

mkdirSync('data', { recursive: true });
writeFileSync('data/aot-probe.json', JSON.stringify(out, null, 1) + '\n');
console.log('wrote data/aot-probe.json; data URLs seen: ' + out.dataUrls.length);
