/* A feed's stories are kept between refreshes, and insurance stories are
   kept for the whole window.

   Reported: ABC's story about Suncorp never reached the news list. ABC's
   feed moves within hours; each refresh read its current top 20 and
   replaced what had been kept, so the story rolled out before the page saw
   it. And the merged list was capped newest-first, which drops a two-day-
   old insurance story however relevant.

   Run: node test/news_history.test.mjs */
globalThis.caches = { default: { match: async () => undefined, put: async () => {}, delete: async () => false } };
const { withFeedHistory, capKeepingInsurance, FEED_HISTORY_MAX } = await import('../src/worker.js');

let pass = 0, fail = 0;
const ck = (n, c, x) => {
  if (c) { pass++; console.log('  ok   ' + n); }
  else { fail++; console.log('  FAIL ' + n + (x !== undefined ? '  -> ' + JSON.stringify(x).slice(0, 400) : '')); }
};
const NOW = Date.parse('2026-12-02T00:00:00Z');
const H = 3600e3;
const art = (id, hoursAgo, title) => ({ url: 'https://example.test/' + id, title: title || 'Story ' + id, pubMs: NOW - hoursAgo * H });

console.log('== a refresh adds to what the feed had ==');
{
  const kept = [art('suncorp', 30, 'Suncorp accused of making a mockery of people\'s pain'), art('b', 31)];
  const fresh = Array.from({ length: 20 }, (_, i) => art('n' + i, i));
  const out = withFeedHistory(fresh, kept, NOW);
  ck('a story that rolled out of the feed is still kept', out.some((a) => a.url.endsWith('/suncorp')), out.map((a) => a.url));
  ck('newest first', out.every((a, i) => i === 0 || a.pubMs <= out[i - 1].pubMs));
  ck('a story in both is kept once', withFeedHistory([art('x', 1)], [art('x', 1)], NOW).length === 1);
  ck('the fresh copy wins', withFeedHistory([art('x', 1, 'New headline')], [art('x', 1, 'Old headline')], NOW)[0].title === 'New headline');
  ck('a story older than the 7-day window is dropped', withFeedHistory([], [art('old', 8 * 24)], NOW).length === 0);
  ck('a story with no date is not kept', withFeedHistory([{ url: 'https://example.test/nodate', title: 't' }], [], NOW).length === 0);
  const many = Array.from({ length: 100 }, (_, i) => art('m' + i, i));
  ck('a feed keeps at most ' + FEED_HISTORY_MAX, withFeedHistory(many.slice(0, 20), many.slice(20), NOW).length === FEED_HISTORY_MAX);
  ck('no previous state is fine', withFeedHistory([art('a', 1)], undefined, NOW).length === 1);
}

console.log('\n== the merged list keeps insurance stories past its cap ==');
{
  const list = Array.from({ length: 10 }, (_, i) => art('g' + i, i))
    .concat([art('s', 40, 'Whistleblower alleges Suncorp rewards staff for denying claims'), art('w', 41, 'Weather turns'),
      { ...art('q', 42, 'Profit update'), summary: 'QBE lifts guidance' }, art('st', 43, 'Broncos win')]);
  const out = capKeepingInsurance(list, 10);
  ck('everything inside the cap is kept', out.slice(0, 10).every((a, i) => a === list[i]));
  ck('a Suncorp story past the cap is kept', out.some((a) => a.url.endsWith('/s')));
  ck('so is one naming an insurer only in its summary', out.some((a) => a.url.endsWith('/q')));
  ck('other stories past the cap are not', !out.some((a) => /\/(w|st)$/.test(a.url)), out.map((a) => a.url));
  ck('a list under the cap is unchanged', capKeepingInsurance(list.slice(0, 5), 10).length === 5);
}

console.log('\n----------------------------------------');
console.log('passed: ' + pass + '   failed: ' + fail);
process.exit(fail ? 1 : 0);
