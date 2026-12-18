/* Web-search results for the /suncorp page: checked, merged, kept small.

   A scheduled Claude session searches the web every four hours for news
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

/* The date an outlet wrote into the article's own address, when the
   search session could not find a publication time (its first run, 18
   Dec, could not open articles at all). Day precision only: the article is
   marked dateOnly, and the page shows its date, not "3 hours ago". Taken
   as midday Australian Eastern time that day, so a story is neither pushed
   out of nor kept in the 48-hour window by more than half a day.
     ABC        /news/2026-12-18/...
     many       /2026/12/18/...
     Guardian   /2026/dec/18/...
     Nine/Fairfax mastheads (SMH, The Age, AFR, Brisbane Times) ...-20261218-p5abcd.html */
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
export function dateFromUrl(url) {
  const s = String(url || '');
  let m;
  let y, mo, d;
  if ((m = /\/(20\d\d)-(\d\d)-(\d\d)(?:\/|$)/.exec(s))) [y, mo, d] = [m[1], m[2], m[3]];
  else if ((m = /\/(20\d\d)\/(\d\d)\/(\d\d)(?:\/|$)/.exec(s))) [y, mo, d] = [m[1], m[2], m[3]];
  else if ((m = /\/(20\d\d)\/(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\/(\d\d)(?:\/|$)/i.exec(s))) [y, mo, d] = [m[1], MONTHS[m[2].toLowerCase()], m[3]];
  else if ((m = /-(20\d\d)(\d\d)(\d\d)-p5[a-z0-9]+(?:\.html)?/i.exec(s))) [y, mo, d] = [m[1], m[2], m[3]];
  else return null;
  const yy = Number(y), mm = Number(mo), dd = Number(d);
  const ms = Date.UTC(yy, mm - 1, dd, 2, 0, 0);   // 12:00 AEST
  const check = new Date(ms);
  if (check.getUTCFullYear() !== yy || check.getUTCMonth() !== mm - 1 || check.getUTCDate() !== dd) return null;
  return ms;
}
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
  const pubStr = String(c.published || '').trim();
  let pubMs = typeof c.published === 'number' ? c.published : Date.parse(pubStr);
  let dateOnly = false;
  /* A date with no time ("2026-12-16", as search results often give it):
     a date only, midday Australian Eastern time, as for a date in the URL. */
  const dayOnly = /^(20\d\d)-(\d\d)-(\d\d)$/.exec(pubStr);
  if (dayOnly) {
    pubMs = dateFromUrl('/' + pubStr + '/');
    if (pubMs === null) return { reject: 'not a real date: ' + pubStr };
    dateOnly = true;
    if (pubMs > now) pubMs = now;
  } else if (!Number.isFinite(pubMs)) {
    /* No time found: the date in the article's own address, if it has one. */
    pubMs = dateFromUrl(c.url);
    if (pubMs === null) return { reject: 'no publication time, and none in its address' };
    dateOnly = true;
    /* Midday today has not happened yet: it was published today, so now. */
    if (pubMs > now) pubMs = now;
  }
  if (pubMs > now + 3600e3) return { reject: 'published in the future' };
  if (now - pubMs > KEEP_HOURS * 3600e3) return { reject: 'older than ' + KEEP_HOURS + ' hours' };
  u.hash = '';
  return { article: { title, url: u.toString(), domain: host, source: clean(c.source, 80) || host,
    summary: clean(c.summary, 300), pubMs, ...(dateOnly ? { dateOnly: true } : {}), topic: c.topic === 'suncorp' ? 'suncorp' : 'insurance', foundAt: now } };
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
