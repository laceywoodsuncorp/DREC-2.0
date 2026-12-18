/* Can a news search fill a Suncorp news page and a general-insurance feed?

   Asked for (18 Dec): a second page of Suncorp news from the last 48 hours,
   found by searching the web for Suncorp news rather than reading a fixed
   list of outlets, plus a general-insurance category (not health). Google
   News and Bing News search feeds are excluded by their terms (personal,
   non-commercial use only), so this tries GDELT's open news index, which
   the dashboard already uses as a fallback.

   Records, for each query over 48 hours: how many articles, from which
   outlets, how long after publication GDELT had them, and sample titles.
   GDELT asks for one request every five seconds.

   Run: node scripts/probe-gdelt-insurance.mjs   (writes data/gdelt-insurance-probe.json) */
import { writeFileSync, mkdirSync } from 'node:fs';

const UA = 'Mozilla/5.0 (compatible; NewsRadar/1.0; +https://drec-oncall-updates-site.lacey-wood.workers.dev)';
const out = { at: new Date().toISOString(), queries: [] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const QUERIES = [
  ['suncorp brands', '(suncorp OR aami OR "gio insurance" OR "apia insurance" OR shannons OR "bingle insurance" OR "vero insurance")'],
  ['suncorp only', 'suncorp'],
  ['general insurance AU', '(insurer OR insurers OR "insurance claims" OR "insurance premiums" OR "home insurance" OR "car insurance" OR "general insurance") sourcecountry:AS'],
  ['general insurance AU, health excluded', '(insurer OR insurers OR "insurance claims" OR "insurance premiums" OR "home insurance" OR "car insurance" OR "general insurance") sourcecountry:AS -health -medibank -bupa']
];
for (const [label, q] of QUERIES) {
  const url = 'https://api.gdeltproject.org/api/v2/doc/doc?query=' + encodeURIComponent(q) + '&mode=artlist&maxrecords=250&timespan=48h&format=json&sort=datedesc';
  let row = { label, q };
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
      const text = await res.text();
      row.status = res.status;
      let j = null; try { j = JSON.parse(text); } catch {}
      if (!j) { row.head = text.slice(0, 300); if (res.status === 429) { await sleep(8000 * attempt); continue; } break; }
      const arts = j.articles || [];
      const parse = (s) => { const m = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(s || ''); return m ? Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null; };
      const ages = arts.map((a) => parse(a.seendate)).filter(Boolean).map((t) => Math.round((Date.now() - t) / 3600e3));
      const by = {}; arts.forEach((a) => { by[a.domain] = (by[a.domain] || 0) + 1; });
      Object.assign(row, { count: arts.length, newestHoursAgo: Math.min(...ages), domains: Object.entries(by).sort((a, b) => b[1] - a[1]).slice(0, 25),
        countries: [...new Set(arts.map((a) => a.sourcecountry))].slice(0, 15), languages: [...new Set(arts.map((a) => a.language))],
        sample: arts.slice(0, 40).map((a) => ({ title: a.title, domain: a.domain, seendate: a.seendate, url: a.url, country: a.sourcecountry, lang: a.language })) });
      break;
    } catch (e) { row.error = String(e.message).slice(0, 160); }
  }
  out.queries.push(row);
  console.log('\n' + label + ': HTTP ' + row.status + ', ' + (row.count ?? '?') + ' articles, newest ' + row.newestHoursAgo + 'h ago' + (row.head ? '  ' + row.head.slice(0, 160) : ''));
  if (row.domains) console.log('  domains: ' + row.domains.slice(0, 15).map(([d, n]) => d + ' ' + n).join(', '));
  if (row.sample) row.sample.slice(0, 12).forEach((a) => console.log('   ' + a.seendate + '  ' + a.domain + '  ' + a.title));
  await sleep(7000);
}
mkdirSync('data', { recursive: true });
writeFileSync('data/gdelt-insurance-probe.json', JSON.stringify(out, null, 1) + '\n');
console.log('\nwrote data/gdelt-insurance-probe.json');
