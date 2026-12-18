/* The scheduled web search's results are checked before the page sees them.

   Run: node test/news_search.test.mjs */
import { checkCandidate, mergeSearchResults, KEEP_HOURS } from '../scripts/lib/news-search.mjs';

let pass = 0, fail = 0;
const ck = (n, c, x) => {
  if (c) { pass++; console.log('  ok   ' + n); }
  else { fail++; console.log('  FAIL ' + n + (x !== undefined ? '  -> ' + JSON.stringify(x).slice(0, 300) : '')); }
};
const NOW = Date.parse('2026-12-18T02:00:00Z');
const iso = (hAgo) => new Date(NOW - hAgo * 3600e3).toISOString();
const good = (over) => Object.assign({ title: 'Suncorp lifts home insurance premiums', url: 'https://www.abc.net.au/news/2026-12-18/suncorp-premiums/1#top',
  source: 'ABC News', published: iso(3), summary: 'Suncorp says reinsurance costs rose.', topic: 'suncorp' }, over);

console.log('== a candidate is checked ==');
{
  const r = checkCandidate(good(), NOW);
  ck('a good one becomes an article', r.article && r.article.domain === 'abc.net.au' && r.article.pubMs === NOW - 3 * 3600e3, r);
  ck('its URL loses the fragment', r.article.url === 'https://www.abc.net.au/news/2026-12-18/suncorp-premiums/1');
  ck('and keeps its topic', r.article.topic === 'suncorp' && checkCandidate(good({ topic: 'x' }), NOW).article.topic === 'insurance');
  ck('no publication time: rejected, never guessed', /no publication time/.test(checkCandidate(good({ published: 'recently' }), NOW).reject));
  ck('in the future: rejected', /future/.test(checkCandidate(good({ published: iso(-5) }), NOW).reject));
  ck('older than the window: rejected', /older than/.test(checkCandidate(good({ published: iso(KEEP_HOURS + 1) }), NOW).reject));
  ck('a search page is not an article', /search or social/.test(checkCandidate(good({ url: 'https://news.google.com/articles/abc' }), NOW).reject));
  ck('nor a social post', /search or social/.test(checkCandidate(good({ url: 'https://www.linkedin.com/posts/x' }), NOW).reject));
  ck('a non-web link is rejected', /not a web URL/.test(checkCandidate(good({ url: 'javascript:alert(1)' }), NOW).reject));
  ck('no headline is rejected', /no headline/.test(checkCandidate(good({ title: '' }), NOW).reject));
}

console.log('\n== runs are merged ==');
{
  const first = mergeSearchResults(null, [good(), good({ url: 'https://afr.com/a', title: 'QBE profit beats forecast', topic: 'insurance', published: iso(10) }),
    good({ url: 'https://bad', published: 'x' })], NOW);
  ck('good candidates kept, newest first', first.articles.length === 2 && first.articles[0].domain === 'abc.net.au', first.articles.map((a) => a.domain));
  ck('rejections are recorded with the reason', first.lastRun.rejected.length === 1 && first.lastRun.added === 2, first.lastRun);
  const later = NOW + 2 * 3600e3;
  const second = mergeSearchResults(first, [good({ title: 'Suncorp lifts home insurance premiums by 12%' }),
    good({ url: 'https://www.smh.com.au/business/x', title: 'Suncorp lifts home insurance premiums' })], later);
  ck('the same URL again: one article, with the newer headline', second.articles.filter((a) => a.domain === 'abc.net.au').length === 1 &&
    second.articles.find((a) => a.domain === 'abc.net.au').title.endsWith('12%'), second.articles.map((a) => a.title));
  const dup = mergeSearchResults(null, [good(), good({ url: 'https://www.smh.com.au/business/y', source: 'SMH' })], NOW);
  ck('the same headline from two outlets in one run: kept once', dup.articles.length === 1, dup.articles.map((a) => a.domain));
  ck('earlier finds are kept', second.articles.some((a) => a.domain === 'afr.com'));
  const muchLater = mergeSearchResults(second, [], NOW + (KEEP_HOURS + 12) * 3600e3);
  ck('and dropped once they pass the window', muchLater.articles.length === 0, muchLater.articles.length);
  ck('a run that finds nothing still writes a valid file', Array.isArray(mergeSearchResults(null, [], NOW).articles));
}

console.log('\n----------------------------------------');
console.log('passed: ' + pass + '   failed: ' + fail);
process.exit(fail ? 1 : 0);
