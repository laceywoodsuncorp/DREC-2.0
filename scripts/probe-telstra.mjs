/* Can a scheduled job read Telstra's mobile outages, and on what terms?

   Asked for (17 Dec): an agent querying Telstra's outage search tool every
   couple of hours for a comprehensive list of mobile outages. Before
   building anything this finds out, with plain requests and this
   project's user agent:

     - whether Telstra's outage pages answer automated requests at all;
     - what robots.txt allows for them;
     - whether the tool works per address (which would mean querying
       thousands of addresses) or publishes a list;
     - what data addresses the page itself names (recorded, not called);
     - the website terms of use on automated access.

   A challenge or refusal is recorded and not pursued.

   Run: node scripts/probe-telstra.mjs   (writes data/telstra-probe.json) */
import { writeFileSync, mkdirSync } from 'node:fs';

const UA = 'Mozilla/5.0 (compatible; NewsRadar/1.0; +https://drec-oncall-updates-site.lacey-wood.workers.dev)';
const out = { at: new Date().toISOString(), pages: [] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (s) => String(s || '').replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/&#0?39;|&rsquo;/g, "'").replace(/\s+/g, ' ').trim();

async function take(label, url, keep) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 30000);
  let row;
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,*/*;q=0.5' }, signal: ctrl.signal, redirect: 'follow' });
    const text = await res.text();
    const challenged = /just a moment|cf-chl|challenge-platform|captcha|incapsula|access denied|reference #\d|bot manager|_abck/i.test(text.slice(0, 8000));
    row = { label, url, status: res.status, type: (res.headers.get('content-type') || '').split(';')[0], size: text.length,
      server: res.headers.get('server'), akamai: !!(res.headers.get('akamai-grn') || /akamai/i.test(res.headers.get('server') || '')),
      finalUrl: res.url !== url ? res.url : undefined, challenged: challenged || undefined,
      title: strip((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(text) || [])[1]).slice(0, 160) };
    if (/text\/plain/.test(row.type)) row.text = text.slice(0, keep || 6000);
    else if (!challenged && res.ok) {
      row.text = strip(text).slice(0, keep || 5000);
      row.forms = [...text.matchAll(/<input\b[^>]*>/gi)].map((m) => m[0].slice(0, 200)).slice(0, 15);
      row.links = [...new Set([...text.matchAll(/href=["']([^"'#]+)["']/gi)].map((m) => m[1]))]
        .filter((h) => /outage|status|network|terms|legal|conditions|api/i.test(h)).slice(0, 60);
      row.scripts = [...text.matchAll(/<script\b[^>]*src=["']([^"']+)["']/gi)].map((m) => m[1]).slice(0, 25);
      row.dataAddresses = [...new Set(text.match(/https?:\/\/[^\s"'<>]*(?:api|outage|service-status|tapi)[^\s"'<>]*/gi) || [])].slice(0, 30);
    } else row.head = strip(text).slice(0, 400);
  } catch (e) { row = { label, url, error: e.name === 'AbortError' ? 'timeout' : String(e.message).slice(0, 160) }; }
  finally { clearTimeout(t); }
  out.pages.push(row);
  console.log(String(row.status || row.error).padEnd(8) + label.padEnd(30) + (row.challenged ? '[challenge -- not pursued] ' : '') +
    (row.size || 0) + 'B ' + (row.type || '') + '  ' + (row.title || '') + (row.finalUrl ? '  -> ' + row.finalUrl : ''));
  await sleep(2000);
  return row;
}

await take('robots.txt', 'https://www.telstra.com.au/robots.txt', 12000);
await take('outages', 'https://www.telstra.com.au/outages', 8000);
await take('network outages', 'https://www.telstra.com.au/coverage-networks/network-outages', 8000);
await take('service status', 'https://www.telstra.com.au/support/service-status', 8000);
await take('website terms', 'https://www.telstra.com.au/terms-of-use', 20000);

mkdirSync('data', { recursive: true });
writeFileSync('data/telstra-probe.json', JSON.stringify(out, null, 1) + '\n');
console.log('wrote data/telstra-probe.json');
