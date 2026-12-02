/* Where does news about Suncorp get published, and which of it can the
   dashboard read?

   Reported: a big Suncorp article never reached the news list. The list
   reads each outlet's general "latest" RSS feed and insuranceNEWS; a
   business story can be in neither. This finds out, before anything
   changes:

     1. What was published about Suncorp in the last fortnight, and where
        -- from GDELT's open news index, which the Worker already uses.
     2. Which of those outlets the dashboard already reads, and which it
        does not.
     3. Which candidate feeds (business sections, insurance trade press,
        targeted searches) answer, and whether they carry Suncorp items --
        so a source is added because it would have caught the story, not
        on a guess.

   Run: node scripts/probe-suncorp-news.mjs   (writes data/suncorp-news-probe.json) */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const UA = 'Mozilla/5.0 (compatible; NewsRadar/1.0; +https://drec-oncall-updates-site.lacey-wood.workers.dev)';
const SUNCORP = /suncorp|aami\b|\bgio\b|apia\b|shannons|bingle|vero insurance/i;
const report = { at: new Date().toISOString(), gdelt: {}, ourDomains: [], candidates: [] };

/* The outlets the dashboard reads now, from the Worker's own list. */
const worker = readFileSync('src/worker.js', 'utf8');
const feedsBlock = (/const NEWS_FEEDS = \[[\s\S]*?\n\];/.exec(worker) || [''])[0];
report.ourDomains = [...new Set([...feedsBlock.matchAll(/domain: '([^']+)'/g)].map((m) => m[1]))];

const get = async (url, accept) => {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 25000);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: accept || '*/*' }, signal: ctrl.signal, redirect: 'follow' });
    return { status: res.status, type: (res.headers.get('content-type') || '').split(';')[0], text: await res.text(), finalUrl: res.url };
  } catch (e) { return { error: e.name === 'AbortError' ? 'timeout' : String(e.message).slice(0, 120) }; }
  finally { clearTimeout(t); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* 1. GDELT: Suncorp coverage, Australian sources and all sources. GDELT
   asks for one request every five seconds. */
for (const [label, q] of [['australian', 'suncorp sourcecountry:AS'], ['all', 'suncorp']]) {
  const url = 'https://api.gdeltproject.org/api/v2/doc/doc?query=' + encodeURIComponent(q) +
    '&mode=artlist&maxrecords=250&timespan=14d&format=json&sort=datedesc';
  const r = await get(url, 'application/json');
  let arts = [];
  try { arts = JSON.parse(r.text || '{}').articles || []; } catch (e) { report.gdelt[label] = { status: r.status, error: r.error || 'not JSON', head: String(r.text || '').slice(0, 300) }; }
  if (!report.gdelt[label]) {
    const byDomain = {};
    arts.forEach((a) => { byDomain[a.domain] = (byDomain[a.domain] || 0) + 1; });
    report.gdelt[label] = { status: r.status, count: arts.length,
      byDomain: Object.fromEntries(Object.entries(byDomain).sort((a, b) => b[1] - a[1])),
      notRead: Object.entries(byDomain).filter(([d]) => !report.ourDomains.some((o) => d === o || d.endsWith('.' + o))).sort((a, b) => b[1] - a[1]),
      articles: arts.slice(0, 120).map((a) => ({ title: a.title, domain: a.domain, seendate: a.seendate, url: a.url })) };
    console.log('GDELT ' + label + ': ' + arts.length + ' articles; top domains ' + Object.entries(byDomain).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([d, n]) => d + ' ' + n).join(', '));
  } else console.log('GDELT ' + label + ': ' + JSON.stringify(report.gdelt[label]).slice(0, 200));
  await sleep(6000);
}

/* 3. Candidate feeds. Each is fetched once; recorded: status, items, and
   how many items mention Suncorp or its brands. */
const CANDIDATES = [
  ['SMH business', 'https://www.smh.com.au/rss/business.xml'],
  ['The Age business', 'https://www.theage.com.au/rss/business.xml'],
  ['Brisbane Times business', 'https://www.brisbanetimes.com.au/rss/business.xml'],
  ['ABC business', 'https://www.abc.net.au/news/feed/51892/rss.xml'],
  ['ABC business (topic)', 'https://www.abc.net.au/news/business/rss.xml'],
  ['news.com.au finance', 'https://www.news.com.au/content-feeds/latest-news-finance/'],
  ['The Australian business', 'https://www.theaustralian.com.au/business/feed/'],
  ['AFR', 'https://www.afr.com/rss/feed.xml'],
  ['AFR companies', 'https://www.afr.com/rss/companies'],
  ['Courier-Mail', 'https://www.couriermail.com.au/feed/'],
  ['Insurance Business AU', 'https://www.insurancebusinessmag.com/au/rss/'],
  ['Insurance Business AU news', 'https://www.insurancebusinessmag.com/au/news/rss/'],
  ['Insurance Asia News', 'https://insuranceasianews.com/feed/'],
  ['Reinsurance News', 'https://www.reinsurancene.ws/feed/'],
  ['Artemis', 'https://www.artemis.bm/feed/'],
  ['Money Management', 'https://www.moneymanagement.com.au/rss.xml'],
  ['Suncorp Group newsroom', 'https://www.suncorpgroup.com.au/news/feed'],
  ['Suncorp Group newsroom (rss)', 'https://www.suncorpgroup.com.au/rss'],
  ['Google News search: Suncorp', 'https://news.google.com/rss/search?q=Suncorp&hl=en-AU&gl=AU&ceid=AU:en'],
  ['Bing News search: Suncorp', 'https://www.bing.com/news/search?q=Suncorp&format=rss&cc=AU']
];
for (const [label, url] of CANDIDATES) {
  const r = await get(url, 'application/rss+xml, application/atom+xml, application/xml;q=0.9, */*;q=0.5');
  const row = { label, url, status: r.status, error: r.error, type: r.type, finalUrl: r.finalUrl !== url ? r.finalUrl : undefined };
  const t = r.text || '';
  const items = t.match(/<item[\s>]|<entry[\s>]/g) || [];
  row.items = items.length;
  row.isFeed = /<rss|<feed|<rdf:RDF/i.test(t.slice(0, 2000));
  const titles = [...t.matchAll(/<title[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/gi)].map((m) => m[1].trim()).slice(1);
  row.suncorpItems = titles.filter((x) => SUNCORP.test(x)).slice(0, 12);
  row.sampleTitles = titles.slice(0, 4);
  /* Terms the feed itself states, if any. */
  row.copyright = ((/<copyright>([\s\S]*?)<\/copyright>/i.exec(t) || [])[1] || '').trim().slice(0, 200) || undefined;
  report.candidates.push(row);
  console.log(String(row.status || row.error).padEnd(8) + (row.isFeed ? 'feed ' : '     ') + String(row.items).padStart(4) + ' items ' +
    String(row.suncorpItems.length).padStart(3) + ' Suncorp  ' + label);
  await sleep(700);
}

mkdirSync('data', { recursive: true });
writeFileSync('data/suncorp-news-probe.json', JSON.stringify(report, null, 1) + '\n');
console.log('\nwrote data/suncorp-news-probe.json');
