/* Captured data reaches the page without waiting for a deploy, and the
   Worker starts the capture with whichever dispatch token it has.

   Reported 6 December: the electricity and BOM refreshes "failing". Every
   capture had succeeded and been committed -- but Cloudflare had stopped
   building on 4 December, so the dashboard served the deployed copy from
   03:07 UTC that day, two days old. And the Worker's own half-hourly
   dispatch never ran: it looked only for GITHUB_DISPATCH_TOKEN, while the
   deployment has SCRAPE_TOKEN, which the refresh buttons already used.

   Run: node test/fresh_data.test.mjs */
let pass = 0, fail = 0;
const ck = (n, c, x) => {
  if (c) { pass++; console.log('  ok   ' + n); }
  else { fail++; console.log('  FAIL ' + n + (x !== undefined ? '  -> ' + JSON.stringify(x).slice(0, 400) : '')); }
};

const RAW = 'https://raw.githubusercontent.com/laceywoodsuncorp/DREC-2.0/claude/news-feed-loading-yx55qa/data/';
let repo = {}, fetchLog = [], dispatches = [];
globalThis.fetch = async (url, init) => {
  const u = String(url && url.url || url);
  fetchLog.push(u);
  if (u.startsWith(RAW)) {
    const body = repo[u.slice(RAW.length)];
    if (body === 'down') throw new Error('network');
    return body ? new Response(body, { status: 200 }) : new Response('404', { status: 404 });
  }
  if (/api\.github\.com\/.*\/dispatches$/.test(u)) {
    dispatches.push({ url: u, auth: init && init.headers && init.headers.Authorization });
    return new Response(null, { status: 204 });
  }
  return new Response('nope', { status: 503 });
};
const store = new Map();
globalThis.caches = { default: {
  match: async (k) => { const v = store.get(String(k.url || k)); return v ? v.clone() : undefined; },
  put: async (k, v) => { store.set(String(k.url || k), v.clone()); },
  delete: async (k) => store.delete(String(k.url || k))
} };
const mod = await import('../src/worker.js');
const { readFreshData, capturedAtOf } = mod;
const worker = mod.default;

const T_DEPLOY = Date.parse('2026-12-04T03:07:23Z'), T_REPO = Date.parse('2026-12-06T08:59:46Z');
const rivers = (t, tag) => JSON.stringify({ capturedAt: t, source: 'BOM', tag, groups: [] });
const assets = (files) => ({ fetch: async (req) => {
  const name = new URL(req.url || req).pathname.replace(/^\/data\//, '');
  return files[name] ? new Response(files[name], { status: 200 }) : new Response('', { status: 404 });
} });
const ctx = { waitUntil() {} };

console.log('== the newer copy is served ==');
{
  ck('capturedAt is read from the head of the file', capturedAtOf(rivers(T_REPO)) === T_REPO && capturedAtOf('{"x":1}') === 0);
  repo = { 'rivers.json': rivers(T_REPO, 'repo') };
  const env = { ASSETS: assets({ 'rivers.json': rivers(T_DEPLOY, 'deploy') }) };
  const r = await readFreshData('rivers.json', env);
  ck('a capture committed after the last deploy is served from the repository', r.from === 'repository' && r.capturedAt === T_REPO, r && [r.from, r.capturedAt]);

  const env2 = { ASSETS: assets({ 'rivers.json': rivers(T_REPO + 60000, 'deploy') }) };
  const r2 = await readFreshData('rivers.json', env2);
  ck('the deployed copy when it is the newer', r2.from === 'deploy', r2 && r2.from);

  repo = { 'rivers.json': 'down' };
  const r3 = await readFreshData('rivers.json', { ASSETS: assets({ 'rivers.json': rivers(T_DEPLOY) }) });
  ck('GitHub unreachable: the deployed copy still answers', r3 && r3.from === 'deploy', r3);

  ck('only the captured files, never an arbitrary path', await readFreshData('../wrangler.jsonc', env) === null);

  repo = { 'rivers.json': rivers(T_REPO) };
  fetchLog = [];
  const env4 = { ASSETS: assets({}) };
  await readFreshData('rivers.json', env4); await readFreshData('rivers.json', env4);
  ck('read once a minute, not on every request', fetchLog.filter((u) => u.startsWith(RAW)).length === 1, fetchLog);
}

console.log('\n== the page reads it through the Worker ==');
{
  repo = { 'rivers.json': rivers(T_REPO), 'dams.json': JSON.stringify({ capturedAt: T_REPO, storages: [] }) };
  const env = { ASSETS: assets({ 'rivers.json': rivers(T_DEPLOY) }) };
  const res = await worker.fetch(new Request('https://x.test/api/data/rivers.json'), env, ctx);
  ck('/api/data/rivers.json answers with the newest copy', res.status === 200 && (await res.json()).capturedAt === T_REPO);
  ck('and says which it is', res.headers.get('X-Data-From') === 'repository' && res.headers.get('X-Captured-At') === new Date(T_REPO).toISOString());
  const dams = await worker.fetch(new Request('https://x.test/api/data/dams.json'), env, ctx);
  ck('dam levels too', dams.status === 200);
  const roads = await worker.fetch(new Request('https://x.test/api/data/road-flooding.json'), env, ctx);
  ck('flooded roads are off the page, and not served', roads.status === 404);
  repo['news-search.json'] = JSON.stringify({ capturedAt: T_REPO, articles: [] });
  const ns = await worker.fetch(new Request('https://x.test/api/data/news-search.json'), env, ctx);
  ck('the scheduled news search file too', ns.status === 200 && ns.headers.get('X-Data-From') === 'repository');
  const bad = await worker.fetch(new Request('https://x.test/api/data/secrets.json'), env, ctx);
  ck('anything else is not found', bad.status === 404);
}

console.log('\n== electricity outages from the newer capture ==');
{
  const snap = (t, n) => JSON.stringify({ capturedAt: t, states: { act: { state: 'ACT', name: 'Australian Capital Territory', count: n, customers: n,
    networks: [{ name: 'Evoenergy', ok: true, count: n, customers: n, origin: 'capture', capturedAt: t }],
    outages: Array.from({ length: n }, (_, i) => ({ id: 'X' + i, network: 'Evoenergy', location: 'Braddon', customers: 1 })) } } });
  repo = { 'outages.json': snap(Date.now() - 5 * 60000, 3) };
  const env = { ASSETS: assets({ 'outages.json': snap(Date.now() - 50 * 3600e3, 1) }) };
  const b = await (await worker.fetch(new Request('https://x.test/api/outages/act'), env, ctx)).json();
  ck('the state route reads the capture committed after the last deploy', b.count === 3, [b.count, b.error, b.networks && b.networks.map((n) => n.error)]);
}

console.log('\n== the Worker starts the capture with either token ==');
{
  const H = 3600e3;
  const tickAt = (ms) => ({ scheduledTime: ms });
  /* A daytime tick on a 30-minute boundary. */
  const at = Date.parse('2026-12-06T01:00:00Z');
  const run = async (env) => { dispatches = []; const p = []; await worker.scheduled(tickAt(at), env, { waitUntil: (x) => p.push(x) }); await Promise.allSettled(p); return dispatches; };
  const withScrape = await run({ SCRAPE_TOKEN: 'scrape-secret-value', ASSETS: assets({}) });
  ck('SCRAPE_TOKEN alone now starts the capture', withScrape.length === 1 && /capture-outages\.yml\/dispatches$/.test(withScrape[0].url), withScrape);
  ck('with that token', withScrape[0] && withScrape[0].auth === 'Bearer scrape-secret-value');
  const both = await run({ SCRAPE_TOKEN: 's', GITHUB_DISPATCH_TOKEN: 'g', ASSETS: assets({}) });
  ck('GITHUB_DISPATCH_TOKEN is preferred when both are set', both[0] && both[0].auth === 'Bearer g');
  ck('neither: nothing is dispatched', (await run({ ASSETS: assets({}) })).length === 0);

  const crons = await (await worker.fetch(new Request('https://x.test/api/crons'), { SCRAPE_TOKEN: 'scrape-secret-value', ASSETS: assets({}) }, ctx)).text();
  const j = JSON.parse(crons);
  ck('/api/crons says it is configured, and with which secret', j.captureDispatch.configured === true && j.captureDispatch.token === 'SCRAPE_TOKEN', j.captureDispatch);
  ck('and never shows the secret itself', !crons.includes('scrape-secret-value'));
}

console.log('\n== /suncorp is the same page ==');
{
  /* Like Cloudflare's asset server (html_handling auto-trailing-slash):
     "/x" serves x.html, and "/x.html" answers 307 -> "/x". */
  let asked = [];
  const PAGE = '/index_updated_abc_emergency_map';
  const env = { ASSETS: { fetch: async (req) => {
    const p = new URL(req.url).pathname; asked.push(p);
    if (p === PAGE + '.html') return new Response(null, { status: 307, headers: { Location: PAGE } });
    if (p === PAGE) return new Response('page', { status: 200 });
    return new Response('not found', { status: 404 });
  } } };
  for (const path of ['/suncorp', '/suncorp/', '/']) {
    asked = [];
    const res = await worker.fetch(new Request('https://x.test' + path), env, ctx);
    ck(path + ' serves the dashboard page itself, no redirect (the page reads its own path)',
      res.status === 200 && (await res.text()) === 'page' && asked[0] === PAGE, { status: res.status, asked });
  }
  /* Had the asset server redirected anyway, the Worker follows it rather than
     sending the browser away from /suncorp. */
  const redirecting = { ASSETS: { fetch: async (req) => new URL(req.url).pathname === '/elsewhere'
    ? new Response('page', { status: 200 }) : new Response(null, { status: 308, headers: { Location: '/elsewhere' } }) } };
  const r2 = await worker.fetch(new Request('https://x.test/suncorp'), redirecting, ctx);
  ck('a redirect from the asset server is followed, not passed to the browser', r2.status === 200, r2.status);
}

console.log('\n----------------------------------------');
console.log('passed: ' + pass + '   failed: ' + fail);
process.exit(fail ? 1 : 0);
