/* Web-search results for the /suncorp page: checked, merged, kept small.

   A scheduled Claude session searches the web every two hours for news
   about Suncorp Group and Australian general insurance (asked for on 18
   December: "do a full web search for Suncorp news and add those"; see
   docs/news-search-job.md). It writes what it found as a list of
   candidates, and scripts/merge-news-search.mjs merges them into
   data/news-search.json through mergeSearchResults() below.

   The checks are the point. A search session can be wrong about a date or
   paste a broken link, so nothing reaches the page unless it has:
     - an http(s) URL on a real host, not a search engine or aggregator page;
     - a title;
     - a publication time it actually found, not in the future, and inside
       KEEP_HOURS (the page shows 48; a little more is kept so an article
       found late still has its full time on the page);
   and the same story is kept once (by URL, then by headline). */

export const KEEP_HOURS = 72;
export const MAX_ARTICLES = 300;
/* Not articles: search engines, news aggregators and social posts link to
   stories rather than being them. */
const NOT_A_SOURCE = /(^|\.)(google\.[a-z.]+|news\.google\.com|bing\.com|msn\.com|news\.yahoo\.com|duckduckgo\.com|facebook\.com|x\.com|twitter\.com|linkedin\.com|reddit\.com|youtube\.com|tiktok\.com|instagram\.com)$/i;

const clean = (s, max) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);
export const normTitle = (t) => String(t || '').trim().toLowerCase().replace(/[^\w\s]/g, '').replace(/\s+/g, ' ');

/* One candidate as the session wrote it -> an article, or a reason not. */
export function checkCandidate(c, now) {
  if (!c || typeof c !== 'object') return { reject: 'not an object' };
  let u;
  try { u = new URL(String(c.url || '')); } catch { return { reject: 'no usable URL' }; }
  if (!/^https?:$/.test(u.protocol) || !u.hostname.includes('.')) return { reject: 'not a web URL' };
  const host = u.hostname.replace(/^www\./, '').toLowerCase();
  if (NOT_A_SOURCE.test(host)) return { reject: 'a search or social page, not an article: ' + host };
  const title = clean(c.title, 300);
  if (title.length < 8) return { reject: 'no headline' };
  const pubMs = typeof c.published === 'number' ? c.published : Date.parse(String(c.published || ''));
  if (!Number.isFinite(pubMs)) return { reject: 'no publication time' };
  if (pubMs > now + 3600e3) return { reject: 'published in the future' };
  if (now - pubMs > KEEP_HOURS * 3600e3) return { reject: 'older than ' + KEEP_HOURS + ' hours' };
  u.hash = '';
  return { article: { title, url: u.toString(), domain: host, source: clean(c.source, 80) || host,
    summary: clean(c.summary, 300), pubMs, topic: c.topic === 'suncorp' ? 'suncorp' : 'insurance', foundAt: now } };
}

/* Existing file + this run's candidates -> the new file. */
export function mergeSearchResults(existing, candidates, now) {
  const kept = [];
  const rejected = [];
  const seenUrl = new Set(), seenTitle = new Set();
  const add = (a) => {
    const t = normTitle(a.title);
    if (seenUrl.has(a.url) || seenTitle.has(t)) return false;
    seenUrl.add(a.url); seenTitle.add(t); kept.push(a); return true;
  };
  /* This run first, so a corrected title or summary replaces the old one. */
  let added = 0;
  for (const c of Array.isArray(candidates) ? candidates : []) {
    const r = checkCandidate(c, now);
    if (r.reject) { rejected.push({ url: String((c && c.url) || '').slice(0, 200), why: r.reject }); continue; }
    if (add(r.article)) added++;
  }
  /* Then what earlier runs found, still inside the window. */
  for (const a of (existing && Array.isArray(existing.articles) ? existing.articles : [])) {
    if (!a || !Number.isFinite(a.pubMs) || now - a.pubMs > KEEP_HOURS * 3600e3) continue;
    add(a);
  }
  kept.sort((x, y) => y.pubMs - x.pubMs);
  return {
    capturedAt: now,
    source: 'Web search by a scheduled Claude session (docs/news-search-job.md); each article links to its publisher',
    keepHours: KEEP_HOURS,
    articles: kept.slice(0, MAX_ARTICLES),
    lastRun: { at: now, candidates: Array.isArray(candidates) ? candidates.length : 0, added, rejected: rejected.slice(0, 50) }
  };
}
