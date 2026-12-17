/* Electricity outage feeds: shape-tolerant normalisation, per-operator
   failure isolation, the per-state attempt budget, and the two routes.
   No network -- fetch and the Cache API are both stubbed, so this runs
   anywhere and asserts on what the Worker does with a response rather than
   on any operator actually being up.

   Run: node test/worker_outages.test.mjs */

const store = new Map();
/* The Worker warms cold states behind the response, so a block's background
   work can still be in flight when the next block starts. Clearing the store
   is not enough on its own -- the stale task lands afterwards and the next
   block reads a snapshot built from the previous block's stubs, which looks
   exactly like a real failure and moves whenever timing does. Each block gets
   a generation, and a write from a finished one is dropped. */
let generation = 0;
globalThis.caches = {
  default: {
    async match(url) {
      const e = store.get(url);
      return e ? new Response(e.body, { status: 200, headers: e.headers }) : undefined;
    },
    async put(url, res) {
      const born = generation;
      const body = await res.text();
      if (born !== generation) return;
      store.set(url, { body, headers: Object.fromEntries(res.headers) });
    }
  }
};

let upstream = {};
let fetchLog = [];
/* Most-specific match first; the bare 'http' key is a catch-all consulted
   only when nothing else matches. Plain insertion order bit this suite's
   predecessor twice. */
/* The request options too, for the one caller whose method, headers and
   body are the point: the capture dispatch to GitHub. */
let fetchInits = [];
globalThis.fetch = async (url, init) => {
  fetchLog.push(String(url));
  fetchInits.push({ url: String(url), init: init || {} });
  const keys = Object.keys(upstream).filter((k) => k !== 'http').sort((a, b) => b.length - a.length);
  for (const k of keys) if (String(url).includes(k)) return upstream[k]();
  if (upstream.http) return upstream.http();
  return new Response('not stubbed', { status: 404 });
};

const workerModule = await import('../src/worker.js');
const worker = workerModule.default;
/* Every block below exercises LIVE fetching, which the deployed Worker no
   longer does by default -- outages are served from a capture made on an
   Actions runner (see outageLiveFetch). The live path still exists behind
   OUTAGE_LIVE_FETCH, for the capture itself and for a paid plan, so these
   tests set it. Capture mode has its own section near the end. */
const env = { OUTAGE_LIVE_FETCH: '1', ASSETS: { fetch: async () => new Response('asset', { status: 200 }) } };

/* Fixture timestamps, relative to now.

   Every dated fixture in this file was written with a fixed day in
   September 2026 and they all aged at once: when outages gained a
   staleness filter -- which drops a record whose restoration time is more
   than two days past, because Western Power was still publishing one from
   31 May -- these fixtures became history and a dozen assertions about
   grouping, columns and town splitting failed for a reason that had
   nothing to do with what they test.

   A fixture that is meant to describe a CURRENT outage has to stay
   current. T(-2) is two hours ago, T(3) is three hours from now. */
const T = (hours) => new Date(Date.now() + hours * 3600000).toISOString().replace(/\.\d+Z$/, 'Z');
const STARTED = T(-2);
const RESTORE_AT = T(3);
/* The same, in the day-first format Western Power publishes
   ("31/05/2026 12:08 PM"), for the fixtures copied verbatim from it. */
/* Evoenergy's CSV is month-first ("9/24/2026 6:05:00 AM") where Western
   Power is day-first -- which is why latestPossibleMs falls back to a
   month-first reading when the day-first one is not a real date. */
const US_FIRST = (hours) => {
  const d = new Date(Date.now() + hours * 3600000);
  const p2 = (n) => String(n).padStart(2, '0');
  let h = d.getUTCHours();
  const ap = h >= 12 ? 'PM' : 'AM';
  h = h % 12 === 0 ? 12 : h % 12;
  return (d.getUTCMonth() + 1) + '/' + d.getUTCDate() + '/' + d.getUTCFullYear()
    + ' ' + h + ':' + p2(d.getUTCMinutes()) + ':00 ' + ap;
};
/* Western Power's own API: ISO 8601's compact form with its zone,
   "20260925T073000+08:00" -- AWST wall time. */
const COMPACT_AWST = (hours) => {
  const d = new Date(Date.now() + hours * 3600000 + 8 * 3600000);
  const p2 = (n) => String(n).padStart(2, '0');
  return d.getUTCFullYear() + p2(d.getUTCMonth() + 1) + p2(d.getUTCDate()) + 'T'
    + p2(d.getUTCHours()) + p2(d.getUTCMinutes()) + '00+08:00';
};
const DAY_FIRST = (hours) => {
  const d = new Date(Date.now() + hours * 3600000);
  const p2 = (n) => String(n).padStart(2, '0');
  let h = d.getUTCHours();
  const ap = h >= 12 ? 'PM' : 'AM';
  h = h % 12 === 0 ? 12 : h % 12;
  return p2(d.getUTCDate()) + '/' + p2(d.getUTCMonth() + 1) + '/' + d.getUTCFullYear()
    + ' ' + p2(h) + ':' + p2(d.getUTCMinutes()) + ' ' + ap;
};
const call = (p) => worker.fetch(new Request('https://example.test' + p), env, { waitUntil: () => {} });

let pass = 0, fail = 0;
const check = (n, c, extra) => {
  if (c) { pass++; console.log('  ok   ' + n); }
  else { fail++; console.log('  FAIL ' + n + (extra !== undefined ? '  -> ' + JSON.stringify(extra) : '')); }
};
const json = (obj) => () => new Response(JSON.stringify(obj), { status: 200, headers: { 'Content-Type': 'application/json' } });
const readSharedCacheAge = async (key) => {
  const e = store.get(key);
  if (!e) return Infinity;
  return (Date.now() - Number(e.headers['x-fetched-at'] || 0)) / 1000;
};
/* The committed snapshot is read from the repository as well as the
   deployed copy (readFreshData). That is not a fetch to an operator. */
const operatorFetches = () => fetchLog.filter((u) => !String(u).startsWith('https://raw.githubusercontent.com/'));
const reset = () => { generation++; store.clear(); upstream = {}; fetchLog = [];
  workerModule.clearSharedSources(); };

console.log('\n== the shapes operators actually publish ==');
{
  reset();
  // A GeoJSON FeatureCollection, the most common of the three
  upstream['energex_po_current_unplanned'] = json({
    type: 'FeatureCollection',
    features: [{
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [153.02, -27.47] },
      properties: {
        EVENT_ID: 'EQ-1', LOCALITY: 'Newtown', CUSTOMERSAFFECTED: 412,
        CAUSE: 'Equipment fault', STATUS: 'Crew on site',
        STARTTIME: STARTED, ESTIMATEDRESTORATIONTIME: RESTORE_AT
      }
    }]
  });
  // A bare array with completely different field names
  upstream['energex_po_current_planned'] = json([
    { id: 'EQ-2', locality: 'Penrith', numCustomers: '1,205', reason: 'Storm damage',
      jobStatus: 'Assessing', reportedTime: Date.now() - 2 * 3600000, etr: RESTORE_AT }
  ]);
  // An object wrapping the list under an arbitrary key
  upstream['ergon_po_current_unplanned'] = json({
    result: { generated: 'now' },
    currentOutages: [{ outageID: 'ER-3', location: 'Dubbo', impactedCustomers: 37, faultType: 'Vegetation' }]
  });
  upstream['ergon_po_current_planned'] = json([]);

  const r = await call('/api/outages/qld');
  const b = await r.json();
  check('both operators reported', (b.networks || []).filter(n => n.ok).length === 2,
    (b.networks || []).map(n => n.name + ':' + n.ok));
  check('state is marked complete', b.complete === true, b.complete);
  check('rows merged across operators', b.count === 3, b.count);

  const ag = b.outages.find(o => o.location === 'Newtown');
  check('GeoJSON properties read', ag && ag.customers === 412 && ag.cause === 'Equipment fault', ag);
  check('coordinates carried through', ag && ag.lat === -27.47 && ag.lon === 153.02, ag);
  check('every row is tagged with its operator', b.outages.every(o => !!o.network),
    b.outages.map(o => o.network));

  const ee = b.outages.find(o => o.location === 'Penrith');
  check('"1,205" parses as a number', ee && ee.customers === 1205, ee && ee.customers);
  check('epoch-millisecond times get an ISO form', ee && !!ee.startIso, ee);
  check('the file a row came from decides planned vs unplanned',
    ee && ee.kind === 'planned' && ag.kind === 'unplanned', [ee && ee.kind, ag && ag.kind]);

  check('biggest outage sorts first', b.outages[0].location === 'Penrith', b.outages.map(o => o.location));
  check('customer totals add up', b.customers === 412 + 1205 + 37, b.customers);
}

console.log('\n== the text views: a table read by its own headings ==');
{
  reset();
  /* No operator's markup could be inspected from here, so the scraper is
     driven by the headings rather than by column positions. These three
     tables are deliberately different from each other. */
  const page = (inner) => () => new Response('<html><body>' + inner + '</body></html>',
    { status: 200, headers: { 'Content-Type': 'text/html' } });

  upstream['ausgrid.com.au'] = page(
    '<table><tr><td>nav</td></tr></table>' +           // a layout table, to be ignored
    '<table>' +
    '<tr><th>Suburb</th><th>Customers affected</th><th>Cause</th><th>Status</th>' +
    '<th>Estimated restoration</th></tr>' +
    '<tr><td>Newtown</td><td>412</td><td>Equipment fault</td><td>Crew on site</td>' +
    '<td>' + RESTORE_AT + '</td></tr>' +
    '<tr><td>Gosford</td><td>1,205</td><td>Storm damage</td><td>Assessing</td><td></td></tr>' +
    '</table>');

  // headings in a different order, different words, no <th> at all
  upstream['essentialenergy.com.au'] = page(
    '<table>' +
    '<tr><td>Outage type</td><td>Areas affected</td><td>No. of premises</td><td>Time off supply</td></tr>' +
    '<tr><td>Planned</td><td>Penrith</td><td>88</td><td>' + STARTED + '</td></tr>' +
    '</table>');

  const b = await (await call('/api/outages/nsw')).json();
  const ausgrid = b.networks.find(n => n.name === 'Ausgrid');
  check('the outage table is found among other tables', ausgrid.ok && ausgrid.count === 2, ausgrid);
  const newtown = b.outages.find(o => o.location === 'Newtown');
  check('columns map by heading, not position',
    newtown && newtown.customers === 412 && newtown.cause === 'Equipment fault', newtown);
  check('an estimated restoration is read', newtown && !!newtown.restoreIso, newtown);
  check('an empty cell does not become a value',
    b.outages.find(o => o.location === 'Gosford').restore === undefined,
    b.outages.find(o => o.location === 'Gosford'));

  const essential = b.networks.find(n => n.name === 'Essential Energy');
  check('a table with no <th> and different wording still reads', essential.ok && essential.count === 1, essential);
  const penrith = b.outages.find(o => o.location === 'Penrith');
  check('"Areas affected" is a location, not a customer count',
    penrith && penrith.location === 'Penrith' && penrith.customers === 88, penrith);
  check('"Outage type" sets planned', penrith && penrith.kind === 'planned', penrith && penrith.kind);
}

console.log('\n== a page that draws its list in the browser is diagnosed ==');
{
  reset();
  upstream['tasnetworks.com.au'] = () => new Response('<html><body><div id="app"></div></body></html>',
    { status: 200, headers: { 'Content-Type': 'text/html' } });
  const b = await (await call('/api/outages/tas')).json();
  const net = b.networks[0];
  check('reported as a page with no table, not "failed"',
    net.diagnostics && net.diagnostics.envelope === 'no-table', net.diagnostics);
  check('and says what would actually fix it',
    net.diagnostics && /JavaScript/.test(net.diagnostics.note), net.diagnostics);
}

console.log('\n== Endeavour: two datasets merged, their fallbacks not double-counted ==');
{
  reset();
  /* The outage map draws its list in the browser, so Endeavour is read from
     their Opendatasoft open data portal instead. Unplanned and planned are
     separate datasets; each has an export and a capped /records fallback. */
  const ods = (rows) => json({ total_count: rows.length, results: rows });
  upstream['outagecustomerlive/exports/geojson'] = json({ type: 'FeatureCollection', features: [
    { geometry: { type: 'Point', coordinates: [150.99, -33.82] },
      properties: { reference: 'INC 1115105492', suburb: 'Greystanes',
        customers_affected: 120, estimated_restoration_time: RESTORE_AT } }] });
  upstream['plannedoutagecustomer/exports/geojson'] = json({ type: 'FeatureCollection', features: [
    { properties: { reference: 'INC 1115105769', suburb: 'Vineyard', customers_affected: 30 } }] });
  /* Both /records fallbacks also answer. If a part's fallback ran after its
     primary succeeded, every row would be counted twice. */
  upstream['outagecustomerlive/records'] = ods([{ reference: 'DUP-1', suburb: 'Greystanes' }]);
  upstream['plannedoutagecustomer/records'] = ods([{ reference: 'DUP-2', suburb: 'Vineyard' }]);

  const b = await (await call('/api/outages/nsw')).json();
  const e = b.networks.find(n => n.name === 'Endeavour Energy');
  check('both datasets contribute', e.ok && e.count === 2, e.count);
  check('and the fallbacks did not also run',
    !b.outages.some(o => /^DUP-/.test(o.id || '')), b.outages.map(o => o.id));
  const gs = b.outages.find(o => o.location === 'Greystanes');
  check('snake_case fields are read', gs && gs.customers === 120, gs);
  check('including the restoration estimate', gs && !!gs.restoreIso, gs);
  check('the INC reference is kept', gs && /1115105492/.test(gs.id || ''), gs && gs.id);
  check('the dataset decides planned vs unplanned',
    gs.kind === 'unplanned' && b.outages.find(o => o.location === 'Vineyard').kind === 'planned',
    b.outages.map(o => [o.location, o.kind]));
}

console.log('\n== Opendatasoft\'s /records envelope is read too ==');
{
  reset();
  upstream['outagecustomerlive/exports/geojson'] = () => new Response('down', { status: 503 });
  upstream['outagecustomerlive/records'] = json({ total_count: 1, results: [
    { reference: 'INC 9', suburb: 'Penrith', customers_affected: 7,
      geo_point_2d: { lon: 150.69, lat: -33.75 } }] });
  const b = await (await call('/api/outages/nsw')).json();
  const e = b.networks.find(n => n.name === 'Endeavour Energy');
  check('the fallback answers when the export is down', e.ok && e.count === 1, [e.ok, e.count, e.error]);
  const one = b.outages.find(o => o.location === 'Penrith');
  check('records are found inside the results envelope', !!one, b.outages);
  check('and a nested geo_point_2d becomes coordinates',
    one && one.lat === -33.75 && one.lon === 150.69, one);
}

console.log('\n== a table we cannot map reports its headings ==');
{
  reset();
  upstream['tasnetworks.com.au'] = () => new Response(
    '<html><table><tr><th>Widget</th><th>Sprocket</th></tr><tr><td>a</td><td>b</td></tr></table></html>',
    { status: 200, headers: { 'Content-Type': 'text/html' } });
  const b = await (await call('/api/outages/tas')).json();
  const d = b.networks[0].diagnostics;
  check('the mismatch is reported', d && d.envelope === 'table-unmapped', d);
  check('naming the headings it actually saw',
    d && d.sampleKeys.includes('Widget') && d.sampleKeys.includes('Sprocket'), d);
}

console.log('\n== an unreported count is absent, never zero ==');
{
  reset();
  upstream['sapowernetworks.com.au'] = json([
    { id: 'SA-1', suburb: 'Glenelg', cause: 'Fault' },                 // says nothing
    { id: 'SA-2', suburb: 'Prospect', customersAffected: 0, cause: 'Fault' } // says none
  ]);
  const b = await (await call('/api/outages/sa')).json();
  const quiet = b.outages.find(o => o.location === 'Glenelg');
  const zero = b.outages.find(o => o.location === 'Prospect');
  check('no count reported stays null', quiet && quiet.customers === null, quiet);
  check('a reported zero stays zero', zero && zero.customers === 0, zero);
}

console.log('\n== one operator failing never takes the state down ==');
{
  reset();
  upstream['ausgrid.com.au'] = () => new Response(
    '<html><table><tr><th>Suburb</th><th>Customers affected</th></tr>' +
    '<tr><td>Bondi</td><td>5</td></tr></table></html>',
    { status: 200, headers: { 'Content-Type': 'text/html' } });
  upstream['endeavourenergy.com.au'] = () => new Response('<html>Access denied</html>', { status: 403 });
  upstream['essentialenergy.com.au'] = () => new Response('nope', { status: 500 });

  const b = await (await call('/api/outages/nsw')).json();
  check('the state still reports', b.ok === true, b.ok);
  check('but is flagged incomplete', b.complete === false, b.complete);
  check('the working operator still lists its outage', b.count === 1, b.count);
  const dead = (b.networks || []).filter(n => !n.ok);
  check('both failures are named', dead.length === 2, dead.map(n => n.name));
  check('with the HTTP status, not a generic message',
    dead.every(n => /HTTP (403|500)/.test(n.error)), dead.map(n => n.error));
  check('and each keeps a link to its own map', dead.every(n => /^https:\/\//.test(n.site)), dead.map(n => n.site));
}

console.log('\n== reachable but unreadable is a parser fix, not an outage ==');
{
  reset();
  // A JSON feed answering 200 with records whose fields mean nothing to us
  upstream['WP_Outage_Prod'] = json([{ zzz: 1, qqq: 2 }, { zzz: 3, qqq: 4 }]);
  const b = await (await call('/api/outages/wa')).json();
  const net = b.networks.find(n => n.name === 'Western Power');
  /* Not counted as reporting. This asserted net.ok === true, and that was
     the bug: ok put the operator into `reporting`, which drives both the
     state's ok flag and `complete` -- so South Australia answered ok:true,
     complete:true, count:0 while all four of its sources had failed. A
     confident zero is the worst way for this dashboard to be wrong, because
     nobody investigates a quiet state. */
  check('an unreadable operator is not counted as reporting', net.ok === false, net);
  check('but it is marked unreadable rather than simply down', net.unreadable === true, net);
  check('and it is not confused with being blocked', !net.blocked, net);
  check('the message says the layout changed, not that there are no outages',
    /could not be read/.test(net.error || ''), net.error);
  check('and says what it actually sent', net.diagnostics && net.diagnostics.recordsSeen === 2, net.diagnostics);
  check('naming the keys it did have',
    net.diagnostics && net.diagnostics.sampleKeys.includes('zzz'), net.diagnostics);
}

console.log('\n== a quiet network is not a broken one ==');
{
  reset();
  /* What an operator with nothing out actually publishes: the outage table,
     with its headings and no rows. */
  upstream['evoenergy.com.au'] = () => new Response(
    '<html><table><tr><th>Suburb</th><th>Customers affected</th><th>Cause</th></tr></table></html>',
    { status: 200, headers: { 'Content-Type': 'text/html' } });
  const b = await (await call('/api/outages/act')).json();
  check('empty list is ok', b.networks[0].ok === true, b.networks[0]);
  check('with no diagnostics attached', !b.networks[0].diagnostics, b.networks[0].diagnostics);
  check('and the state reads as complete', b.complete === true && b.count === 0, [b.complete, b.count]);
}

console.log('\n== the per-state attempt budget holds ==');
{
  reset();
  upstream.http = () => new Response('down', { status: 503 });   // everything fails
  fetchLog = [];
  await call('/api/outages/vic');                                // five operators, most with 1-2 URLs
  check('upstream attempts are capped', fetchLog.length <= 12, fetchLog.length);
  const b = await (await call('/api/outages/vic')).json();
  check('operators past the cap are not reported as failed',
    b.networks.some(n => /Not checked/.test(n.error || '')) || fetchLog.length < 12,
    b.networks.map(n => n.error));

  /* The ceiling has to clear the busiest state, not just bound it: at seven,
     NSW's eighth source -- Essential Energy's fallback -- was never reached
     and nothing said so. */
  reset();
  upstream.http = () => new Response('down', { status: 503 });
  fetchLog = [];
  await call('/api/outages/nsw');
  const nswSources = 8;
  check('every source in the busiest state gets a turn', fetchLog.length >= nswSources,
    [fetchLog.length, nswSources]);
}

console.log('\n== the routes ==');
{
  reset();
  upstream.http = json([{ id: 'x', suburb: 'Somewhere', customersAffected: 3 }]);
  const all = await call('/api/outages');
  const a = await all.json();
  check('/api/outages covers all eight states', (a.states || []).length === 8, (a.states || []).length);
  check('and carries per-network status', (a.states[0].networks || []).length > 0, a.states[0]);
  /* The aggregate is for the tab counts; shipping every row for every state
     would be a storm-sized payload the page never displays. */
  check('but not the rows themselves', a.states.every(s => s.outages === undefined),
    a.states.filter(s => s.outages !== undefined).map(s => s.state));

  const one = await call('/api/outages/qld');
  check('a state route does carry the rows', ((await one.json()).outages || []).length > 0);

  const bad = await call('/api/outages/xyz');
  check('an unknown state is a 404, not a crash', bad.status === 404, bad.status);
}

console.log('\n== the cron refreshes outages in shards ==');
{
  reset();
  upstream.http = json([]);
  /* Outages run on odd ticks only -- they alternate with the incident
     refresh so one invocation never carries both. So the two ticks that
     cover the shards are 5 and 15 minutes apart, not 5. */
  /* Read the per-state cache keys directly rather than through /api/outages:
     that route warms this location as a side effect, which would count as
     work the cron did. */
  const cached = () => [...store.keys()]
    .filter(k => k.includes('/outages/'))
    .map(k => k.split('/outages/')[1].toUpperCase());
  /* Driven by TICK NUMBER, not minute-of-hour.
  
     This used to pass minutes -- 0, 5, 15 -- which mapped to even, odd, odd
     only while the cron fired every five minutes. The moment it fired every
     two, minute 5 became an even tick, the "odd tick" assertions were
     running the incident refresh instead, and the shard coverage check
     failed for a reason that had nothing to do with shards.
  
     The period is read from the Worker so this follows the cron wherever it
     goes. The handler computes floor(scheduledTime / CRON_PERIOD_MS), so
     multiplying gives the tick asked for exactly. */
  const PERIOD_MS = Number(/const CRON_PERIOD_MS = (\d+)/.exec(
    (await import('node:fs')).readFileSync('./src/worker.js', 'utf8'))[1]);
  const runTick = async (tickNo) => {
    const waits = [];
    await worker.scheduled({ scheduledTime: tickNo * PERIOD_MS }, env,
      { waitUntil: (p) => waits.push(p) });
    await Promise.allSettled(waits);
    return cached();
  };

  /* An even tick does the incidents instead. Asserted positively -- that the
     incident caches get written -- rather than by checking that no outage
     cache did: warming promises started by an earlier block's /api/outages
     call are still in flight and can land in this store, which would make a
     negative assertion flap for reasons that have nothing to do with the
     cron. */
  const even = await runTick(100);
  const incidentKeys = [...store.keys()].filter(k => k.includes('/incidents/'));
  check('an even tick runs the incident refresh', incidentKeys.length > 0, incidentKeys.length);

  const first = await runTick(101);
  check('an odd tick refreshes outage states', first.length > 0, first);
  check('but only its own shard', first.length < 8, first);

  const second = await runTick(103);
  check('the next odd tick covers the rest', second.length === 8,
    ['NSW','QLD','VIC','SA','WA','TAS','NT','ACT'].filter(s => second.indexOf(s) === -1));
}

console.log('\n== Queensland: two complementary files, merged ==');
{
  reset();
  /* Energy Queensland splits planned from unplanned across separate files
     rather than flagging it per record, so the file is the only thing that
     knows which it is. */
  upstream['energex_po_current_unplanned'] = json({ type: 'FeatureCollection', features: [
    { properties: { EVENT_ID: 'EQ1', LOCALITY: 'Ipswich', CUSTOMERSAFFECTED: 60 } }] });
  upstream['energex_po_current_planned'] = json({ type: 'FeatureCollection', features: [
    { properties: { EVENT_ID: 'EQ2', LOCALITY: 'Redcliffe', CUSTOMERSAFFECTED: 20 } }] });
  upstream['ergon_po_current_unplanned'] = json({ type: 'FeatureCollection', features: [
    { properties: { EVENT_ID: 'ER1', LOCALITY: 'Cairns', CUSTOMERSAFFECTED: 300 } }] });
  upstream['ergon_po_current_planned'] = json({ type: 'FeatureCollection', features: [] });

  const b = await (await call('/api/outages/qld')).json();
  check('both files contribute to one operator', b.count === 3, b.count);
  const energex = b.networks.find(n => n.name === 'Energex');
  check('Energex merges rather than stopping at the first file', energex.count === 2, energex.count);
  const planned = b.outages.find(o => o.location === 'Redcliffe');
  const unplanned = b.outages.find(o => o.location === 'Ipswich');
  check('the planned file marks its rows planned', planned && planned.kind === 'planned', planned);
  check('and the unplanned file marks its own', unplanned && unplanned.kind === 'unplanned', unplanned);
  check('an empty complementary file is not a failure',
    b.networks.find(n => n.name === 'Ergon Energy').ok === true);
}

console.log('\n== Western Power: a boolean flag, not a word ==');
{
  reset();
  /* The real column names from its feature service.

     Times are relative to now, not the fixed epochs this used to carry.
     Those were written once and aged: by the time outages gained a
     staleness filter the fixture's restoration time was 36 days in the
     past, so the record was correctly dropped as history and three
     assertions failed for a reason that had nothing to do with what they
     were testing. A fixture describing a CURRENT outage has to stay
     current. */
  const HOUR = 3600000;
  upstream['WP_Outage_Prod'] = json({ type: 'FeatureCollection', features: [
    { properties: { INCIDENTREF: 'WP-1', AFFECTED_AREA: 'Mandurah', NOCUSTOMERSIMPACTED: 730,
      AFFECTED_AREA_NOCUSTOMERS: 12, PLANNEDOUTAGE: 'No', OUTAGETYPE: 'Distribution',
      OUTAGESTARTTIME: Date.now() - 2 * HOUR, ESTIMATEDRESTORATIONTIME: Date.now() + 4 * HOUR } },
    { properties: { INCIDENTREF: 'WP-2', AFFECTED_AREA: 'Bunbury', NOCUSTOMERSIMPACTED: 12,
      PLANNEDOUTAGE: true, OUTAGETYPE: 'Distribution' } }]});
  const b = await (await call('/api/outages/wa')).json();
  const wp = b.networks.find(n => n.name === 'Western Power');
  check('the service is read', wp.ok && wp.count === 2, wp);
  const one = b.outages.find(o => o.location === 'Mandurah');
  check('AFFECTED_AREA is the location', !!one, b.outages.map(o => o.location));
  check('the total count wins over the per-area breakdown', one.customers === 730, one.customers);
  check('"No" means unplanned, not unlabelled', one.kind === 'unplanned', one.kind);
  check('a true flag means planned',
    b.outages.find(o => o.location === 'Bunbury').kind === 'planned',
    b.outages.find(o => o.location === 'Bunbury'));
  check('epoch times become ISO', !!one.startIso && !!one.restoreIso, one);
  check('INCIDENTREF is carried as the id', one.id === 'WP-1', one.id);
}

console.log('\n== Western Power through its fallback API ==');
{
  /* On a GitHub runner both of Western Power's ArcGIS queries failed and
     its own website API answered instead, with times in ISO 8601's compact
     form ("20261020T080000+08:00") and no planned flag. Date.parse returns
     NaN for that form, so no row could be called upcoming, and every
     scheduled job counted as a live fault: 14,801 "customers off" in WA
     where the true figure was about eighty.

     The field names are the API's real ones, as recorded in the "array of
     towns" block above -- outageId, outageType "F", affectedCustomers, an
     areas array, startTime and restorationTime. */
  reset();
  upstream['WP_Outage_Prod'] = () => new Response('Service unavailable', { status: 503 });
  upstream['api/corp/outage/all-outages'] = json([
    { outageId: 'INCD-2163641-U', outageType: 'F', affectedCustomers: 4, areas: ['HOLT ROCK'],
      startTime: COMPACT_AWST(4 * 24), restorationTime: COMPACT_AWST(4 * 24 + 8) },
    { outageId: 'INCD-LIVE-U', outageType: 'U', affectedCustomers: 6, areas: ['HARVEY'],
      startTime: COMPACT_AWST(-2), restorationTime: COMPACT_AWST(3) }]);
  const b = await (await call('/api/outages/wa')).json();
  const wp = b.networks.find((n) => n.name === 'Western Power');
  check('the fallback API answers', wp && wp.ok && /all-outages/.test(wp.sourceUrl || ''), wp);
  check('and the failed ArcGIS attempts are recorded', wp && (wp.attempts || []).length >= 1, wp && wp.attempts);
  const holt = b.outages.find((o) => (o.towns || []).includes('HOLT ROCK'));
  check('a compact-ISO start gets a real timestamp', holt && !!holt.startIso, holt);
  check('so next week\'s job is upcoming', holt && holt.upcoming === true && holt.kind === 'planned', holt);
  check('the operator\'s code is kept beside it', holt && !!holt.kindReported, holt && holt.kindReported);
  check('"customers off" is only the live fault', b.unplannedCustomers === 6, b.unplannedCustomers);
}

console.log('\n== capture mode: the deployed default ==');
{
  /* Cloudflare's free plan allows 10ms of CPU per invocation and outage
     parsing measured at ~300ms for NSW alone, so the deployed Worker no
     longer parses outages at all. A runner captures them with this same
     code and the Worker serves the result. These are the guarantees that
     make that true: no outage fetch from any route or from the cron, the
     capture's rows and reasons served as they are, and "has it started"
     still decided against the clock at request time. */
  const H = 3600000;
  const capturedAt = Date.now() - 20 * 60000;
  const ausnetReadAt = Date.now() - 4 * H;
  const snapshot = { capturedAt, states: {
    wa: { networks: [
      { name: 'Western Power', ok: true, count: 3, source: 'feed', origin: 'feed', capturedAt, staleDropped: 2 },
      { name: 'Horizon Power', ok: false, count: 0, source: 'none', error: 'Their site blocks automated access', blocked: true }],
      outages: [
        { network: 'Western Power', location: 'Harvey', towns: ['Harvey'], customers: 6, kind: 'unplanned',
          start: DAY_FIRST(-3), restore: DAY_FIRST(2) },
        /* Marked upcoming when captured twenty minutes ago; its start has
           since passed. Served as it stands it would still read
           "scheduled", which is the request-time rule's whole reason. */
        { network: 'Western Power', location: 'Kelmscott', towns: ['Kelmscott'], customers: 10,
          kind: 'planned', kindReported: 'unplanned', upcoming: true,
          start: DAY_FIRST(-0.1), restore: DAY_FIRST(5) },
        /* Marked upcoming at capture, and still is. */
        { network: 'Western Power', location: 'Holt Rock', towns: ['Holt Rock'], customers: 4,
          kind: 'planned', kindReported: 'unplanned', upcoming: true,
          start: DAY_FIRST(96), restore: DAY_FIRST(104) }] },
    vic: { networks: [
      { name: 'AusNet Services', ok: true, count: 1, source: 'previous', origin: 'browser', capturedAt: ausnetReadAt }],
      outages: [{ network: 'AusNet Services', location: 'Lilydale', customers: 30, kind: 'unplanned' }] }
  } };
  const capEnv = (snap) => ({ ASSETS: { fetch: async (req) => (String(req.url || req).includes('outages.json')
    ? (snap ? new Response(JSON.stringify(snap), { status: 200, headers: { 'Content-Type': 'application/json' } })
      : new Response('not found', { status: 404 }))
    : new Response('asset', { status: 200 })) } });
  const hit = (path, e) => worker.fetch(new Request('https://example.test' + path), e, { waitUntil: () => {} });

  reset();
  upstream.http = () => new Response('should not be called', { status: 500 });
  fetchLog = [];
  const res = await hit('/api/outages/wa', capEnv(snapshot));
  const b = await res.json();
  check('no fetch is made to any operator', operatorFetches().length === 0, operatorFetches());
  check('the response says where it came from', res.headers.get('X-Outage-Source') === 'capture',
    res.headers.get('X-Outage-Source'));
  check('and carries the build', b.build && res.headers.get('X-Worker-Build') === b.build, b.build);
  const wp = b.networks.find((n) => n.name === 'Western Power');
  check('Western Power is served from the capture', wp && wp.ok && wp.count === 3 && wp.source === 'snapshot', wp);
  check('with its staleDropped count', wp && wp.staleDropped === 2, wp);
  const hz = b.networks.find((n) => n.name === 'Horizon Power');
  check('an operator the capture could not read keeps its reason', hz && !hz.ok && /blocks/.test(hz.error || '') && hz.blocked, hz);
  check('the capture age is reported', b.snapshotAgeSeconds >= 1190 && b.snapshotAgeSeconds <= 1210, b.snapshotAgeSeconds);

  const kel = b.outages.find((o) => o.location === 'Kelmscott');
  check('a job that has started since the capture is no longer "scheduled"', kel && !kel.upcoming, kel);
  check('and is back to what the operator called it', kel && kel.kind === 'unplanned', kel && kel.kind);
  check('so it counts as customers off again', b.unplannedCustomers === 16, b.unplannedCustomers);
  /* Seen live on the first deploy: every state served upcomingCount 0
     while the capture held 105 upcoming WA jobs, because the count was only
     ever adjusted by changes and rows marked at capture time did not change. */
  check('a job still upcoming from the capture is counted as upcoming',
    b.upcomingCount === 1 && b.upcomingCustomers === 4, { upcomingCount: b.upcomingCount, upcomingCustomers: b.upcomingCustomers });

  fetchLog = [];
  const v = await (await hit('/api/outages/vic', capEnv(snapshot))).json();
  const aus = v.networks.find((n) => n.name === 'AusNet Services');
  /* Rows only a browser can read are carried between captures, so they are
     older than the file holding them. Their own time has to be the one
     shown, or four-hour-old outages would read as twenty minutes old. */
  check('a network\'s own read time is kept, not the file\'s', aus && aus.capturedAt === ausnetReadAt, aus && aus.capturedAt);
  check('as is where it came from', aus && aus.origin === 'browser', aus && aus.origin);
  const cp = v.networks.find((n) => n.name === 'CitiPower');
  check('an operator missing from the capture says so', cp && !cp.ok && /Not in the latest capture/.test(cp.error || ''), cp);
  check('still no fetch', operatorFetches().length === 0, operatorFetches());

  fetchLog = [];
  const none = await (await hit('/api/outages/nsw', capEnv(null))).json();
  check('with no capture published, the state says exactly that',
    /No outage capture has been published yet/.test(none.error || ''), none.error);
  check('every network reads as not reporting', none.networks.every((n) => !n.ok), none.networks);
  check('and it still does not go and fetch', operatorFetches().length === 0, operatorFetches());

  fetchLog = [];
  const agg = await (await hit('/api/outages', capEnv(snapshot))).json();
  check('the national route works from the capture', agg.outageSource === 'capture'
    && agg.states.length === 8 && agg.states.every((x) => x.outages === undefined), agg);
  check('WA is live in it', agg.liveStates.includes('WA'), agg.liveStates);
  check('and it fetched nothing either', operatorFetches().length === 0, operatorFetches());

  /* The cron's odd tick used to run an outage shard -- up to ~450ms of CPU.
     In capture mode it must run news and nothing else. */
  const outageHosts = new Set();
  Object.values((await import('../src/worker.js')).OUTAGE_NETWORKS).forEach((g) =>
    g.networks.forEach((n) => (n.sources || []).forEach((src) => {
      try { outageHosts.add(new URL(src.url).host); } catch (e) { /* not a URL */ }
    })));
  const src = (await import('node:fs')).readFileSync('./src/worker.js', 'utf8');
  const MAIN_CRON = /const MAIN_CRON = '([^']+)'/.exec(src)[1];
  const PERIOD = Number(/const CRON_PERIOD_MS = (\d+)/.exec(src)[1]);
  for (const t of [1001, 1003]) {
    reset();
    upstream.http = () => new Response('down', { status: 503 });
    fetchLog = [];
    const waits = [];
    await worker.scheduled({ scheduledTime: t * PERIOD, cron: MAIN_CRON }, capEnv(snapshot),
      { waitUntil: (p) => waits.push(p) });
    await Promise.allSettled(waits);
    const touched = fetchLog.filter((u) => { try { return outageHosts.has(new URL(u).host); } catch (e) { return false; } });
    check('odd tick ' + t + ' fetches no outage operator in capture mode', touched.length === 0, touched);
  }
}

console.log('\n== the Worker starts the capture, because GitHub\'s scheduler is not a clock ==');
{
  /* Measured on this repository: GitHub started scheduled runs a median of
     199 minutes late, the worst 580, and dropped about a third. The Worker's
     cron is reliable, so with GITHUB_DISPATCH_TOKEN set it asks GitHub to
     run the capture -- every half hour by day, every two hours overnight. */
  const src = (await import('node:fs')).readFileSync('./src/worker.js', 'utf8');
  const MAIN_CRON = /const MAIN_CRON = '([^']+)'/.exec(src)[1];
  const PERIOD = Number(/const CRON_PERIOD_MS = (\d+)/.exec(src)[1]);
  const TOKEN = 'github_pat_TEST_ONLY_not_a_real_token';
  const capEnv = { GITHUB_DISPATCH_TOKEN: TOKEN,
    ASSETS: { fetch: async () => new Response('not found', { status: 404 }) } };
  const fire = async (tick, e) => {
    const waits = [];
    await worker.scheduled({ scheduledTime: tick * PERIOD, cron: MAIN_CRON }, e,
      { waitUntil: (p) => waits.push(p) });
    await Promise.allSettled(waits);
  };
  const dispatches = () => fetchInits.filter((x) => /api\.github\.com/.test(x.url));

  /* A tick that is a multiple of the day cadence, at 02:00 UTC (noon AEST). */
  const dayTick = 15 * 2 * (24 * 20000 + 2);
  reset(); fetchInits = [];
  upstream['api.github.com'] = () => new Response(null, { status: 204 });
  upstream.http = () => new Response('down', { status: 503 });
  await fire(dayTick, capEnv);
  const d = dispatches();
  check('a due daytime tick dispatches once', d.length === 1, d.map((x) => x.url));
  check('to the capture workflow\'s dispatch endpoint',
    d[0] && /\/repos\/laceywoodsuncorp\/DREC-2\.0\/actions\/workflows\/capture-outages\.yml\/dispatches$/.test(d[0].url),
    d[0] && d[0].url);
  check('as a POST', d[0] && d[0].init.method === 'POST', d[0] && d[0].init.method);
  check('with the token as a bearer credential',
    d[0] && d[0].init.headers && d[0].init.headers.Authorization === 'Bearer ' + TOKEN);
  check('with a User-Agent, which GitHub requires',
    d[0] && d[0].init.headers && !!d[0].init.headers['User-Agent']);
  check('naming the branch to run', d[0] && JSON.parse(d[0].init.body).ref === 'claude/news-feed-loading-yx55qa',
    d[0] && d[0].init.body);

  /* Not due: the next tick. */
  reset(); fetchInits = [];
  await fire(dayTick + 1, capEnv);
  check('a tick that is not due does not dispatch', dispatches().length === 0, dispatches().map((x) => x.url));

  /* Overnight: every two hours, not every thirty minutes. 14:00 UTC is
     midnight AEST; tick + 15 is 14:30, due by day but not by night. */
  const nightTick = 60 * (12 * 20000 + 7);
  reset(); fetchInits = [];
  await fire(nightTick, capEnv);
  check('a two-hourly overnight tick dispatches', dispatches().length === 1);
  reset(); fetchInits = [];
  await fire(nightTick + 15, capEnv);
  check('a half-hour overnight tick does not', dispatches().length === 0);

  /* No token: nothing. The workflow's own schedule is then the trigger. */
  reset(); fetchInits = [];
  await fire(dayTick, { ASSETS: capEnv.ASSETS });
  check('without the secret there is no dispatch', dispatches().length === 0);
  /* Live mode: the Worker fetches outages itself, so there is nothing to
     capture on its behalf. */
  reset(); fetchInits = [];
  await fire(dayTick, Object.assign({ OUTAGE_LIVE_FETCH: '1' }, capEnv));
  check('in live mode there is no dispatch', dispatches().length === 0);

  /* What /api/crons says about it -- and does not say. */
  reset(); fetchInits = [];
  upstream['api.github.com'] = () => new Response('{"message":"Bad credentials"}', { status: 401 });
  await fire(dayTick, capEnv);
  const res = await worker.fetch(new Request('https://example.test/api/crons'), capEnv, { waitUntil: () => {} });
  const text = await res.text();
  const cr = JSON.parse(text);
  check('/api/crons says the dispatch is configured', cr.captureDispatch && cr.captureDispatch.configured === true,
    cr.captureDispatch);
  check('and states the cadence', cr.captureDispatch.everyMinutesDay === 30 && cr.captureDispatch.everyMinutesNight === 120,
    cr.captureDispatch);
  const last = (cr.captureDispatch.recent || [])[0] || {};
  check('a failed dispatch is recorded with its status', last.status === 401, last);
  check('and GitHub\'s own reason', /Bad credentials/.test(last.error || ''), last.error);
  /* The one that matters most. */
  check('the token appears nowhere in the response', text.indexOf(TOKEN) === -1);
  const noSecret = await (await worker.fetch(new Request('https://example.test/api/crons'),
    { ASSETS: capEnv.ASSETS }, { waitUntil: () => {} })).json();
  check('without the secret it says so', noSecret.captureDispatch.configured === false, noSecret.captureDispatch);
  delete upstream['api.github.com'];
}

console.log('\n== a job that has not started is not a fault ==');
{
  /* Seen live on 16 October: HOLT ROCK, "Customers off 4, Started
     20/10/2026", a red fault four days early. Western Power flagged it
     "Unplanned" with OUTAGETYPE "F", as it did 107 of the 123 future jobs
     in its layer that day -- so a hundred scheduled jobs were counted as
     people without power. End to end here, because the point is the
     headline number, not the flag. */
  reset();
  upstream['WP_Outage_Prod'] = json({ type: 'FeatureCollection', features: [
    { properties: { INCIDENTREF: 'INCD-2163641-U', AFFECTED_AREA: 'HOLT ROCK', NOCUSTOMERSIMPACTED: 4,
      PLANNEDOUTAGE: 'Unplanned', OUTAGETYPE: 'F',
      OUTAGESTARTTIME: DAY_FIRST(4 * 24), ESTIMATEDRESTORATIONTIME: DAY_FIRST(4 * 24 + 8) } },
    { properties: { INCIDENTREF: 'WP-LIVE', AFFECTED_AREA: 'Harvey', NOCUSTOMERSIMPACTED: 6,
      PLANNEDOUTAGE: 'Unplanned', OUTAGETYPE: 'U',
      OUTAGESTARTTIME: Date.now() - 3600000, ESTIMATEDRESTORATIONTIME: Date.now() + 3600000 } }]});
  const b = await (await call('/api/outages/wa')).json();
  const holt = b.outages.find(o => o.location === 'HOLT ROCK');
  const harvey = b.outages.find(o => o.location === 'Harvey');
  check('the future job is still listed', !!holt, b.outages.map(o => o.location));
  check('as scheduled work, not a fault', holt && holt.kind === 'planned' && holt.upcoming === true, holt);
  check('with Western Power\'s own label kept', holt && holt.kindReported === 'unplanned', holt && holt.kindReported);
  check('the live fault is untouched', harvey && harvey.kind === 'unplanned' && !harvey.upcoming, harvey);
  /* The number that was wrong on the dashboard. */
  check('"customers off" counts only the live fault', b.unplannedCustomers === 6, b.unplannedCustomers);
  check('one unplanned outage, not two', b.unplannedCount === 1, b.unplannedCount);
  check('the scheduled job is counted as upcoming', b.upcomingCount === 1 && b.upcomingCustomers === 4,
    { upcomingCount: b.upcomingCount, upcomingCustomers: b.upcomingCustomers });
  check('and the override is reported, not silent', b.reclassifiedUpcoming === 1, b.reclassifiedUpcoming);
}

console.log('\n== an outage payload says which build made it ==');
{
  /* The incident payloads gained a build stamp after a mismatch was
     repeatedly mistaken for a code fault. The outage payloads were left
     without one, and it cost a diagnosis: when the staleness filter
     shipped, WA still reported the same row count and there was no way to
     tell a payload cached from before the deploy from a filter that was
     not working. */
  reset();
  upstream.http = () => new Response('down', { status: 503 });
  const b = await (await call('/api/outages/wa')).json();
  const build = /const WORKER_BUILD = '([^']+)'/
    .exec((await import('node:fs')).readFileSync('./src/worker.js', 'utf8'))[1];
  check('the state payload carries the build', b.build === build, b.build);
}

console.log('\n== an outage the operator never took down ==');
{
  /* Seen live: Western Power still publishes a record from 31 May, and it
     reached the dashboard beside today's incidents reading "Started
     31/05/2026, Estimated back 01/06/2026". Measured on that layer, 121 of
     124 records started today and exactly two were months old.

     End to end here, through the real pipeline, because the unit-level
     rules are tested in test/stale_outages.test.mjs and what matters is
     that a stale row never reaches the payload. */
  reset();
  const DAY = 86400000;
  upstream['WP_Outage_Prod'] = json({ type: 'FeatureCollection', features: [
    { properties: { INCIDENTREF: 'WP-OLD', AFFECTED_AREA: 'Nairibin', NOCUSTOMERSIMPACTED: 134,
      PLANNEDOUTAGE: 'No', OUTAGESTARTTIME: '31/05/2026 12:08 PM',
      ESTIMATEDRESTORATIONTIME: '01/06/2026 06:30 PM' } },
    { properties: { INCIDENTREF: 'WP-NOW', AFFECTED_AREA: 'Harvey', NOCUSTOMERSIMPACTED: 6,
      PLANNEDOUTAGE: 'No', OUTAGESTARTTIME: Date.now() - DAY / 4,
      ESTIMATEDRESTORATIONTIME: Date.now() + DAY / 4 } }]});
  const b = await (await call('/api/outages/wa')).json();
  const places = b.outages.map(o => o.location);
  check('the four-month-old record is gone', !places.includes('Nairibin'), places);
  check('and the current one is still there', places.includes('Harvey'), places);
  /* Dropped, but never silently: "no outages" and "we filtered them" must
     not look the same from outside. */
  const wp2 = b.networks.find(n => n.name === 'Western Power');
  check('the drop is reported', wp2 && wp2.staleDropped === 1, wp2);
  check('the operator still reads as ok', wp2 && wp2.ok, wp2);
  check('and its customer total excludes the stale row',
    b.customers === 6, { customers: b.customers });
}

console.log('\n== an unconnected feed is not a reported outage ==');
{
  reset();
  upstream.http = () => new Response('not found', { status: 404 });
  const nsw = await (await call('/api/outages/nsw')).json();
  const guessed = nsw.networks.filter(n => n.name !== 'Endeavour Energy');
  check('operators with no confirmed feed say so',
    guessed.every(n => n.unconfirmed === true), guessed.map(n => [n.name, n.unconfirmed]));
  check('a confirmed one does not', !nsw.networks.find(n => n.name === 'Endeavour Energy').unconfirmed);
  const wa = await (await call('/api/outages/wa')).json();
  const wp = wa.networks.find(n => n.name === 'Western Power');
  check('a confirmed feed failing is a plain failure, not "unconnected"',
    wp.ok === false && !wp.unconfirmed, wp);
  check('and still reports the status it got', /404/.test(wp.error), wp.error);
}


console.log('\n== every API response says which build answered ==');
{
  reset();
  upstream.http = json([]);
  const src = (await import('node:fs')).readFileSync('./src/worker.js', 'utf8');
  const build = /const WORKER_BUILD = '([^']+)'/.exec(src)[1];
  for (const route of ['/api/outages', '/api/outages/qld', '/api/incidents', '/api/incidents/nt', '/api/news']) {
    const r = await call(route);
    check(route + ' carries the build', r.headers.get('X-Worker-Build') === build,
      [route, r.headers.get('X-Worker-Build')]);
  }
  /* The build stamp is about the code, the cache age is about the data --
     a cached body from before a deploy must still report the running build,
     or "did it deploy?" stays unanswerable. */
  await call('/api/outages/qld');
  const again = await call('/api/outages/qld');
  check('a cache hit still reports the running build',
    again.headers.get('X-Worker-Build') === build && again.headers.get('X-Cache-Age') !== null,
    [again.headers.get('X-Worker-Build'), again.headers.get('X-Cache-Age')]);
}


console.log('\n== a datacentre the cron never ran in fills itself ==');
{
  /* The Cache API is per datacentre and the cron only warms the one it runs
     in. The aggregate is built purely from cache reads and makes no upstream
     call of its own, so every other location answered "eight states, none
     reporting" -- and cached that non-answer for two hours. That is how every
     tab showed (!) while the feeds themselves were fine. */
  const coldStart = () => { reset(); upstream.http = json([{ suburb: 'Somewhere', customersAffected: 10 }]); };

  let waits = [];
  const callWarm = async (p) => {
    const r = await worker.fetch(new Request('https://example.test' + p), env,
      { waitUntil: (q) => waits.push(q) });
    await Promise.all(waits); waits = [];
    return r;
  };
  const okStates = (b) => b.states.filter(s => s.ok).length;
  const AGG = 'https://newsradar-internal-cache.example/outages-all';
  const MARKER = 'https://newsradar-internal-cache.example/outages-warmed-at';

  coldStart();
  const first = await (await callWarm('/api/outages')).json();
  check('the first request still answers', first.states.length === 8, first.states.length);
  /* Warming runs after the response, so the visitor who triggers it is not
     the one who benefits -- their answer is the empty one, and the next
     request is where it shows. Paying for the wait would defeat the point. */
  check('and does not wait for the warming it started', okStates(first) === 0, okStates(first));
  const shown = await (await callWarm('/api/outages')).json();
  check('the next request sees what was warmed', okStates(shown) > 0, okStates(shown));
  check('a couple of states at a time', okStates(shown) <= 2, okStates(shown));

  /* If the empty aggregate were cached, warming could never show through:
     every later request in this location would be served the non-answer.
     Observed with warming discarded, since a warm that has already run would
     have replaced it with a real one. */
  coldStart();
  await worker.fetch(new Request('https://example.test/api/outages'), env, { waitUntil: () => {} });
  check('an aggregate with nothing in it is not cached', !store.has(AGG), [...store.keys()]);

  /* Rate limited per datacentre, so a burst of visitors doesn't each start
     their own sweep of the same operators. */
  coldStart();
  await callWarm('/api/outages');
  const b = await (await callWarm('/api/outages')).json();
  const c = await (await callWarm('/api/outages')).json();
  check('a request within the interval warms nothing more',
    okStates(c) === okStates(b), [okStates(b), okStates(c)]);

  let last = c;
  for (let i = 0; i < 6; i++) {
    store.delete(MARKER);
    last = await (await callWarm('/api/outages')).json();
  }
  /* Measured as "every state has been looked at", not "every state is ok".
     This asserted okStates === 8 and passed only because a state that could
     not be read was counted as reporting -- the same bug as above, and the
     reason it went unnoticed: in this harness two states are deliberately
     unreadable, so demanding eight reporting states was demanding that two
     failures look like successes.
  
     A network never reached on this pass still carries 'Not checked on this
     pass', so the absence of that is what completeness actually means. */
  const unchecked = last.states.flatMap(s => (s.networks || [])
    .filter(n => /Not checked on this pass/.test(n.error || ''))
    .map(n => s.state + '/' + n.name));
  check('and over a few page loads every state has been looked at',
    unchecked.length === 0, unchecked);
  check('and at least most of them are reporting', okStates(last) >= 6,
    last.states.filter(s => !s.ok).map(s => s.state));
  check('once something is reporting, the aggregate is cached', store.has(AGG));
}


console.log('\n== one cron tick stays inside the subrequest ceiling ==');
{
  /* A Worker invocation may make at most 50 subrequests and everything the
     cron queues shares one. Doing all three refreshes every tick reached 58,
     so the last requests issued threw -- and since they run concurrently,
     which refresh got starved varied tick to tick. That is what "some feeds
     populate and some never do" looked like from outside.

     Measured with every upstream failing, which is the worst case: failures
     are what make a feed try its fallbacks. */
  const CEILING = 50;
  const ticks = [];
  for (const minute of [0, 5, 10, 15, 20, 25]) {
    reset();
    upstream.http = () => new Response('down', { status: 503 });
    fetchLog = [];
    const waits = [];
    await worker.scheduled({ scheduledTime: Date.UTC(2026, 8, 24, 0, minute) }, env,
      { waitUntil: (p) => waits.push(p) });
    await Promise.allSettled(waits);
    ticks.push(fetchLog.length);
  }
  const worst = Math.max.apply(null, ticks);
  check('no tick comes close to the ceiling', worst <= CEILING - 8, { ticks, worst, CEILING });

  /* Both halves of the alternation have to be affordable, not just the
     average -- a cheap tick does not pay for an expensive one. */
  check('both tick parities do real work', ticks.every(t => t > 10), ticks);
}

console.log('\n== the named schedule, costed against both ceilings ==');
{
  /* The block above fires scheduled() with no cron, which exercises the
     FALLBACK path. The named schedule is what production runs and needs
     measuring too.

     This section used to cost TWO triggers, because outages briefly had
     their own every-minute one. Cloudflare reported the account hitting the
     free plan's CPU limit and it was withdrawn: the subrequest arithmetic
     was right and CPU was never costed. Fetching is I/O and free; parsing
     is CPU, and a second trigger tripled the invocations doing it.

     Read out of the Worker rather than written here, so renaming the
     schedule cannot leave this quietly measuring nothing. */
  const src = (await import('node:fs')).readFileSync('./src/worker.js', 'utf8');
  const MAIN_CRON = /const MAIN_CRON = '([^']+)'/.exec(src)[1];
  const CEILING = 50;

  const costOf = async (minute) => {
    reset();
    upstream.http = () => new Response('down', { status: 503 });
    fetchLog = [];
    const waits = [];
    await worker.scheduled({ scheduledTime: Date.UTC(2026, 8, 24, 0, minute), cron: MAIN_CRON },
      env, { waitUntil: (p) => waits.push(p) });
    await Promise.allSettled(waits);
    return fetchLog.length;
  };

  /* Four consecutive ticks, so both parities are covered twice. */
  const hostsOf = (log) => [...new Set(log.map((u) => {
    try { return new URL(u).host; } catch (e) { return String(u); }
  }))].sort().join(',');
  const logs = [];
  const costOfLogging = async (minute) => { const n = await costOf(minute); logs.push(fetchLog.slice()); return n; };
  const costs = [await costOfLogging(0), await costOfLogging(2),
                 await costOfLogging(4), await costOfLogging(6)];
  console.log('  per tick: ' + JSON.stringify(costs));
  check('every tick stays well inside the subrequest ceiling',
    Math.max.apply(null, costs) <= CEILING - 8, { costs, CEILING });
  /* Both halves must be affordable, not just the average -- a cheap tick
     does not pay for an expensive one. */
  check('every tick does real work', costs.every((c) => c > 10), costs);
  /* The alternation, asserted by WHAT is fetched rather than by how much.
     Counts vary legitimately between ticks because the news shard rotates
     through four shards of differing size -- an earlier version of this
     compared counts by parity and failed on that, which was the test being
     wrong about a property the code never had. Hosts are the real signal:
     consecutive ticks must hit different ones, or something is running on
     every tick that should be alternating. */
  const h = logs.map(hostsOf);
  check('consecutive ticks fetch different sets of hosts',
    h[0] !== h[1] && h[1] !== h[2] && h[2] !== h[3], h.map((x) => x.length));
  /* There used to be an assertion here that "the same parity two ticks
     later fetches a comparable set". It compared two DIFFERENT outage
     shards, passed while they happened to cost about the same, and failed
     when CitiPower and Powercor gained a second source each. A replacement
     comparing ticks four apart failed too: the news discovery slot rotates
     with the tick, so no two ticks fetch identical hosts. There is no stable
     rotation property to assert at this level, so none is -- the ones above
     (inside the ceiling, real work on every tick, consecutive ticks differ)
     and the one below (never both sweeps at once) are the real guarantees. */
  /* The CPU regression to catch by name. If incidents AND outages both ran
     every tick the cost would jump toward the 59 that broke it before --
     on subrequests, and on the CPU nobody was counting. */
  check('no tick runs both the incident sweep and an outage shard',
    Math.max.apply(null, costs) < 45, costs);
}

console.log('\n== the cron log, because every other way of asking measures the asker ==');
{
  /* "Are outages refreshing more often now" had no honest answer. Every
     outage read calls warmColdOutages() behind the response, so reading a
     state refreshes it: a diagnostic that swept eight states saw cache ages
     of 1 to 15 seconds and that was a measurement of the sweep, not of the
     cron. And because cron triggers are configured in wrangler.jsonc rather
     than in the code, a deployed build stamp proves the code shipped while
     saying nothing about whether the second schedule was registered.

     So the Worker records its own firings and serves them. This checks the
     recording works, the gaps are computed, and -- most importantly -- that
     a location which has seen NO firing says so instead of looking fine. */
  const src = (await import('node:fs')).readFileSync('./src/worker.js', 'utf8');
  const MAIN_CRON = /const MAIN_CRON = '([^']+)'/.exec(src)[1];

  const fire = async (cron, atMs) => {
    const waits = [];
    await worker.scheduled({ scheduledTime: atMs, cron }, env, { waitUntil: (p) => waits.push(p) });
    await Promise.allSettled(waits);
  };
  const crons = async () => {
    const r = await worker.fetch(new Request('https://example.test/api/crons'), env,
      { waitUntil: () => {} });
    return r.json();
  };

  reset();
  upstream.http = () => new Response('down', { status: 503 });

  /* Before any firing. This is the assertion that matters most: a cold
     location must not present as healthy. */
  const cold = await crons();
  check('a location with no firing reports null, not an empty success',
    cold.seen === null, cold.seen);
  check('and still says which schedule it expects',
    cold.expected.main === MAIN_CRON, cold.expected);
  check('and what gap that schedule implies',
    cold.expectedGapSeconds.main === 120, cold.expectedGapSeconds);

  /* Three firings two minutes apart, as the trigger would. */
  const t0 = Date.UTC(2026, 9, 13, 22, 0, 0);
  await fire(MAIN_CRON, t0);
  await fire(MAIN_CRON, t0 + 120000);
  await fire(MAIN_CRON, t0 + 240000);

  const seen = (await crons()).seen;
  check('the cron is logged', !!seen && !!seen[MAIN_CRON], Object.keys(seen || {}));
  const oc = (seen || {})[MAIN_CRON] || {};
  check('all three firings are counted', oc.count === 3, oc.count);
  /* The number the question actually wanted -- and the number that would
     reveal a second trigger quietly left registered at Cloudflare after
     being removed from the config, which would keep spending CPU. */
  check('the measured gap is 120 seconds', oc.medianGapSeconds === 120, oc);
  check('newest firing first', oc.lastFiredAt === new Date(t0 + 240000).toISOString(), oc.lastFiredAt);

  /* An unrecognised schedule must appear as itself. If it were silently
     folded into one of the known keys, the one failure this whole design
     guards against would be invisible in the very report meant to show it. */
  await fire('', t0 + 300000);
  const seen2 = (await crons()).seen;
  check('a firing with no cron field is logged under its own key',
    Object.keys(seen2).some((k) => /no cron field/.test(k)), Object.keys(seen2));

  /* Bookkeeping must never be the thing that breaks a refresh. */
  reset();
  upstream.http = () => new Response('down', { status: 503 });
  const brokenCaches = { default: {
    match: () => { throw new Error('cache exploded'); },
    put: () => { throw new Error('cache exploded'); } } };
  const realCaches = globalThis.caches;
  globalThis.caches = brokenCaches;
  let threw = false;
  try { await fire(MAIN_CRON, t0 + 360000); } catch (e) { threw = true; }
  globalThis.caches = realCaches;
  check('a failing cache does not make the scheduled handler throw', !threw);
}

console.log('\n== a day-first date is never silently transposed ==');
{
  reset();
  /* Ausgrid's list gives dates as 23/09/2026. Date.parse reads d/m/y as US
     month-first, so "09/03/2026" -- 3 March here -- comes back as 3
     September. A confidently wrong date is worse than no date, so none is
     invented and the raw string is what gets shown.

     That literal 09/03/2026 is what this fixture used to carry, and it
     aged: once outages gained a staleness filter the row was seven months
     old and correctly dropped as history, so this test crashed for a
     reason unrelated to dates being transposed. The date is now generated
     relative to today. The day-first shape is what is being tested, not
     any particular day. */
  const d = new Date(Date.now() - 3 * 86400000);
  const pad2 = (n) => String(n).padStart(2, '0');
  const dayFirst = pad2(d.getUTCDate()) + '/' + pad2(d.getUTCMonth() + 1) + '/' + d.getUTCFullYear();
  upstream['ausgrid.com.au'] = () => new Response(
    '<html><table><tr><th>Suburb</th><th>Customers affected</th><th>Start</th></tr>' +
    '<tr><td>Waterloo</td><td>158</td><td>' + dayFirst + '</td></tr></table></html>',
    { status: 200, headers: { 'Content-Type': 'text/html' } });
  const b = await (await call('/api/outages/nsw')).json();
  const one = b.outages.find(o => o.location === 'Waterloo');
  check('the row still reads', !!one && one.customers === 158, one);
  check('the date is kept exactly as published', one.start === dayFirst, one.start);
  check('and no ISO is invented from it', one.startIso === undefined, one.startIso);
  /* The guard against the fixture quietly ageing into the filter again. */
  check('the fixture date is recent enough not to be filtered',
    Date.now() - d.getTime() < 14 * 86400000);
}

console.log('\n== a scrape reports the columns it saw ==');
{
  reset();
  upstream['ausgrid.com.au'] = () => new Response(
    '<html><table>' +
    '<tr><th>Suburb</th><th>Customers affected</th><th>Start</th><th>Job reason</th></tr>' +
    '<tr><td>Coogee</td><td>13</td><td>' + DAY_FIRST(-2).split(' ')[0] + '</td><td>Storm</td></tr></table></html>',
    { status: 200, headers: { 'Content-Type': 'text/html' } });
  const b = await (await call('/api/outages/nsw')).json();
  const ag = b.networks.find(n => n.name === 'Ausgrid');
  /* Reported on success, not only on failure: a scrape that works but yields
     three fields is how you learn the table has columns you aren't reading,
     and the headings are the only way to find out which. */
  check('the headings come back with a working scrape',
    (ag.columns || []).includes('Customers affected'), ag.columns);
  check('including ones that were not mapped', (ag.columns || []).includes('Job reason'), ag.columns);
}

console.log('\n== an operator that blocks robots is not a broken URL ==');
{
  reset();
  /* Essential Energy answers a Cloudflare challenge rather than the page. */
  upstream['essentialenergy.com.au'] = () => new Response(
    '<html><head><title>Just a moment...</title></head><body>Enable JavaScript and cookies to continue</body></html>',
    { status: 403, headers: { 'Content-Type': 'text/html' } });
  const b = await (await call('/api/outages/nsw')).json();
  const ee = b.networks.find(n => n.name === 'Essential Energy');
  check('it is marked as blocking, not as unavailable', ee.blocked === true, ee);
  check('and not as a feed we have yet to find', !ee.unconfirmed, ee);
  check('the reason says what it actually is', /blocks automated access/i.test(ee.error), ee.error);
  /* The fallback not answering is a separate fact and is reported as one --
     "this operator blocks us" stays true either way, and it is the part that
     says no amount of URL-fixing will help. */
  check('and mentions the fallback separately', /fallback did not answer/i.test(ee.error), ee.error);
  check('their own map is still offered', /^https:\/\//.test(ee.site), ee.site);
}


console.log('\n== a JSON feed whose field names were never seen before ==');
{
  reset();
  /* An exhaustive list of field names can't be kept for a publisher whose
     schema has never been inspected. When the exact names miss, the keys are
     read the way a table's headings are read -- same vocabulary, substring
     rather than exact. This is the difference between reading the feed and
     declaring the whole thing unreadable over one unlisted word. */
  upstream['outagecustomerlive/exports/geojson'] = json({ type: 'FeatureCollection', features: [
    { properties: {
      outage_reference_no: 'INC 42',
      affected_locality_name: 'Katoomba',
      number_of_customers_impacted: 64,
      customer_type: 'Residential',          // matches the word, is not a count
      outage_reason_description: 'Fallen branch'
    } }] });
  const b = await (await call('/api/outages/nsw')).json();
  const e = b.networks.find(n => n.name === 'Endeavour Energy');
  check('the feed reads instead of being declared unreadable', e.ok && e.count === 1, [e.ok, e.count, e.diagnostics]);
  const one = b.outages.find(o => o.location === 'Katoomba');
  check('an unlisted location field is still found', !!one, b.outages);
  check('an unlisted count field too', one && one.customers === 64, one && one.customers);
  check('and a non-numeric near-match is not mistaken for the count',
    one && one.customers !== 'Residential', one && one.customers);
  check('the field names are reported either way', (e.columns || []).includes('outage_reference_no'), e.columns);
}

console.log('\n== an aggregator is used, and said to be an aggregator ==');
{
  reset();
  /* Essential Energy blocks automated access to its own page, so the
     fallback is a third party -- which the payload has to admit to. */
  upstream['essentialenergy.com.au'] = () => new Response(
    '<html><title>Just a moment...</title></html>', { status: 403 });
  /* POA's national feed, which its own map reads: every distributor in
     one response, each network taking its own rows. */
  upstream['poa-outages-api'] = json({
    generatedAt: new Date().toISOString(),
    sources: [{ name: 'Essential Energy', ok: true, count: 1 }, { name: 'Ausgrid', ok: true, count: 1 }],
    byDistributor: { 'Essential Energy': {}, Ausgrid: {} },
    outages: [
      { id: 'EE1', distributor: 'Essential Energy', state: 'NSW', type: 'unplanned', scheduled: false,
        customersAffected: 107, suburbs: ['Armidale'], startTime: new Date(Date.now() - 3600e3).toISOString(),
        centre: [151.67, -30.51] },
      { id: 'AG1', distributor: 'Ausgrid', state: 'NSW', type: 'unplanned', customersAffected: 5, suburbs: ['Newtown'] }
    ] });

  const b = await (await call('/api/outages/nsw')).json();
  const ee = b.networks.find(n => n.name === 'Essential Energy');
  check('the fallback answers', ee.ok && ee.count === 1, [ee.ok, ee.count, ee.error]);
  check('and is attributed, not passed off as the operator', ee.via === 'Power Outages Australia', ee.via);
  check('the operator own page is still what is linked',
    /essentialenergy\.com\.au/.test(ee.site), ee.site);
  check('the operator own page was tried first',
    /essentialenergy\.com\.au/.test((ee.attempts || [])[0].url), ee.attempts);
}


console.log('\n== a state written once does not stay frozen forever ==');
{
  /* The failure this reproduces: a datacentre the cron never runs in writes
     a state once on a cold start, and from then on every request is served
     that same entry. It keeps answering, so nothing looks broken -- while the
     figures, and the build that produced them, stay fixed. A payload written
     before a deploy was still being served after it, old URLs and all. */
  reset();
  upstream.http = json([{ suburb: 'Somewhere', customersAffected: 10 }]);
  let waits = [];
  const callWarm = async (p) => {
    const r = await worker.fetch(new Request('https://example.test' + p), env,
      { waitUntil: (q) => waits.push(q) });
    await Promise.all(waits); waits = [];
    return r;
  };
  const MARKER = 'https://newsradar-internal-cache.example/outages-warmed-at';
  const KEY = 'https://newsradar-internal-cache.example/outages/nsw';
  const nswHits = () => fetchLog.filter(u => /ausgrid|endeavour|essential|poweroutagesaustralia/.test(u)).length;

  const first = await (await callWarm('/api/outages/nsw')).json();
  check('a cold state populates on request', first.ok === true, first.ok);

  /* Fill the rest, so what follows is about staleness rather than about
     states that were simply never fetched -- those are warmed first, by
     design. */
  for (let i = 0; i < 8; i++) { store.delete(MARKER); await callWarm('/api/outages'); }

  /* Measured in upstream calls rather than timestamps: two builds a
     millisecond apart carry the same Date.now(), so comparing them proves
     nothing on a fast machine. */
  store.delete(MARKER);
  fetchLog = [];
  await callWarm('/api/outages/nsw');
  check('a fresh state is not refetched', nswHits() === 0, fetchLog);

  /* Age it past the threshold, the way a real entry ages. */
  const aged = store.get(KEY);
  aged.headers['x-fetched-at'] = String(Date.now() - 30 * 60 * 1000);
  store.set(KEY, aged);
  store.delete(MARKER);

  fetchLog = [];
  await callWarm('/api/outages/nsw');
  check('a stale state is refetched', nswHits() > 0, fetchLog);
  check('and its entry is fresh again', (await readSharedCacheAge(KEY)) < 60,
    await readSharedCacheAge(KEY));
}


console.log('\n== unplanned and planned in two tables are both read ==');
{
  reset();
  /* Publishers routinely split the list under two headings. Taking only the
     largest table dropped the smaller one silently -- and on a calm day the
     smaller one is the unplanned faults, which is the half people care
     about. */
  upstream['ausgrid.com.au'] = () => new Response(
    '<html>' +
    '<table><tr><td>nav</td></tr></table>' +
    '<h2>Unplanned</h2><table>' +
    '<tr><th>Suburb</th><th>Customers affected</th></tr>' +
    '<tr><td>Waterloo</td><td>158</td></tr></table>' +
    '<h2>Planned</h2><table>' +
    '<tr><th>Suburb</th><th>Customers affected</th></tr>' +
    '<tr><td>Coogee</td><td>13</td></tr>' +
    '<tr><td>Bateau Bay</td><td>42</td></tr></table>' +
    '</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });

  const b = await (await call('/api/outages/nsw')).json();
  const ag = b.networks.find(n => n.name === 'Ausgrid');
  check('rows from both tables are kept', ag.count === 3, ag.count);
  check('including the smaller table', b.outages.some(o => o.location === 'Waterloo'),
    b.outages.map(o => o.location));
  check('customer totals span both', ag.customers === 158 + 13 + 42, ag.customers);
}

console.log('\n== the same row twice is still one row ==');
{
  reset();
  /* A page carrying both a summary and a detail table would otherwise count
     its rows twice -- worse than undercounting, because it looks plausible. */
  const one = '<table><tr><th>Suburb</th><th>Customers affected</th></tr>' +
    '<tr><td>Waterloo</td><td>158</td></tr></table>';
  upstream['ausgrid.com.au'] = () => new Response('<html>' + one + one + '</html>',
    { status: 200, headers: { 'Content-Type': 'text/html' } });
  const b = await (await call('/api/outages/nsw')).json();
  const ag = b.networks.find(n => n.name === 'Ausgrid');
  check('an identical row is not counted twice', ag.count === 1, ag.count);
  check('and the total is not doubled', ag.customers === 158, ag.customers);
}


console.log('\n== the scraped snapshot is the primary source ==');
{
  const withSnapshot = (snap) => ({
    OUTAGE_LIVE_FETCH: '1', ASSETS: { fetch: async (req) => (String(req.url).includes('data/outages.json')
      ? new Response(JSON.stringify(snap), { status: 200 })
      : new Response('asset', { status: 200 })) }
  });
  const callEnv = (p, e) => worker.fetch(new Request('https://example.test' + p), e, { waitUntil: () => {} });

  reset();
  /* Live feeds answer for everyone, but the snapshot covers Ausgrid. */
  upstream.http = () => new Response(
    '<html><table><tr><th>Suburb</th><th>Customers affected</th></tr>' +
    '<tr><td>Live Suburb</td><td>5</td></tr></table></html>',
    { status: 200, headers: { 'Content-Type': 'text/html' } });

  const snap = { capturedAt: Date.now() - 3600 * 1000, states: { nsw: {
    state: 'NSW', name: 'New South Wales',
    networks: [{ name: 'Ausgrid', ok: true, count: 2, shape: 'cards' }],
    outages: [
      { network: 'Ausgrid', location: 'Greystanes', customers: 120, kind: 'unplanned' },
      { network: 'Ausgrid', location: 'Vineyard', customers: 30, kind: 'planned' }
    ] } } };

  const b = await (await callEnv('/api/outages/nsw', withSnapshot(snap))).json();
  const ag = b.networks.find(n => n.name === 'Ausgrid');
  check('the snapshot replaces that operator', ag.source === 'snapshot', ag);
  check('its rows are the ones shown', b.outages.some(o => o.location === 'Greystanes'),
    b.outages.map(o => o.location));
  check('and the live rows for it are not also included',
    !b.outages.some(o => o.location === 'Live Suburb' && o.network === 'Ausgrid'),
    b.outages);

  /* The other operators have nothing in the snapshot, so they keep their
     feed -- a manual scrape that nobody has run must not blank the page. */
  const other = b.networks.find(n => n.name === 'Endeavour Energy');
  check('an operator the snapshot misses keeps its feed', other.source !== 'snapshot', other);

  /* The snapshot's own split survives the overlay. The unplanned total also
     picks up rows from operators still on their live feed, which is correct
     -- it is a state total, not a per-source one. */
  check('faults and planned work stay counted apart',
    b.plannedCount === 1 && b.unplannedCount >= 1, [b.unplannedCount, b.plannedCount]);
  check('a planned row from the snapshot is labelled planned',
    b.outages.find(o => o.location === 'Vineyard').kind === 'planned',
    b.outages.find(o => o.location === 'Vineyard'));
  check('the age of the capture is reported', b.snapshotAgeSeconds >= 3500, b.snapshotAgeSeconds);
}

console.log('\n== a snapshot that has never been run changes nothing ==');
{
  reset();
  upstream.http = json([{ suburb: 'Feedville', customersAffected: 9 }]);
  const placeholder = { OUTAGE_LIVE_FETCH: '1', ASSETS: { fetch: async () => new Response(
    JSON.stringify({ capturedAt: 0, states: {} }), { status: 200 }) } };
  const b = await worker.fetch(new Request('https://example.test/api/outages/qld'), placeholder,
    { waitUntil: () => {} }).then(r => r.json());
  /* capturedAt 0 is the file committed with the workflow. Treating it as a
     real capture would wipe every operator off the page before anyone had
     run the scraper once. */
  check('the placeholder is ignored', b.snapshotAgeSeconds === undefined, b.snapshotAgeSeconds);
  check('and the feeds still answer', b.ok === true, b.ok);
}


console.log('\n== a thin capture does not beat a verified feed ==');
{
  const withSnapshot = (snap) => ({
    OUTAGE_LIVE_FETCH: '1', ASSETS: { fetch: async (req) => (String(req.url).includes('data/outages.json')
      ? new Response(JSON.stringify(snap), { status: 200 })
      : new Response('asset', { status: 200 })) }
  });
  const callEnv = (p, e) => worker.fetch(new Request('https://example.test' + p), e, { waitUntil: () => {} });

  reset();
  /* Endeavour's open data API answers with three outages. */
  upstream['outagecustomerlive/exports/geojson'] = json({ type: 'FeatureCollection', features: [
    { properties: { reference: 'A', suburb: 'Greystanes', customers_affected: 120 } },
    { properties: { reference: 'B', suburb: 'Penrith', customers_affected: 40 } },
    { properties: { reference: 'C', suburb: 'Katoomba', customers_affected: 12 } }] });

  /* The browser capture reached the page but its list is behind a panel the
     scraper never opens, so it came back with one row. */
  const thin = { capturedAt: Date.now(), states: { nsw: {
    networks: [{ name: 'Endeavour Energy', ok: true, count: 1, shape: 'cards' }],
    outages: [{ network: 'Endeavour Energy', location: 'Somewhere', customers: 3 }] } } };

  const b = await (await callEnv('/api/outages/nsw', withSnapshot(thin))).json();
  const e = b.networks.find(n => n.name === 'Endeavour Energy');
  check('the verified feed is kept', e.source !== 'snapshot', e);
  check('and its rows are the ones shown', b.outages.some(o => o.location === 'Greystanes'),
    b.outages.map(o => o.location));

  /* A capture that genuinely reads more still wins -- the rule is "not
     worse", not "never". */
  const fuller = { capturedAt: Date.now(), states: { nsw: {
    networks: [{ name: 'Endeavour Energy', ok: true, count: 9, shape: 'cards' }],
    outages: Array.from({ length: 9 }, (_, i) => ({ network: 'Endeavour Energy',
      location: 'Suburb ' + i, customers: 10 })) } } };
  const b2 = await (await callEnv('/api/outages/nsw', withSnapshot(fuller))).json();
  const e2 = b2.networks.find(n => n.name === 'Endeavour Energy');
  check('a fuller capture does replace it', e2.source === 'snapshot', e2);
}


console.log('\n== one list published by two operators is counted once ==');
{
  reset();
  /* CitiPower and Powercor put the same combined list on both their sites.
     Read separately, that is 56 rows for 28 events with the customer totals
     doubled -- a plausible-looking number that is wrong by 100%. */
  const list = '<html><table><tr><th>Suburb</th><th>Customers affected</th><th>Est. restoration</th></tr>' +
    '<tr><td>South Melbourne</td><td>41</td><td>15:00</td></tr>' +
    '<tr><td>Heywood</td><td>6</td><td>13:00</td></tr></table></html>';
  const page = () => new Response(list, { status: 200, headers: { 'Content-Type': 'text/html' } });
  upstream['powercor.com.au'] = page;
  upstream['citipower.com.au'] = page;

  const b = await (await call('/api/outages/vic')).json();
  check('each event appears once', b.count === 2, b.outages.map(o => o.network + ':' + o.location));
  check('and the customer total is not doubled', b.customers === 47, b.customers);

  /* Whoever lost the tie must not read as "none listed" -- on a dashboard
     that means "inner Melbourne is fine", and it is not. */
  const merged = b.networks.find(n => n.count === 0 && n.mergedInto);
  check('the operator whose rows were absorbed says where they went',
    !!merged && /Powercor|CitiPower/.test(merged.mergedInto), b.networks.map(n => [n.name, n.count, n.mergedInto]));
}


console.log('\n== towns, because that is the question being asked ==');
{
  reset();
  /* The Victorian list carries a street and a town list in separate columns.
     Column order alone was handing "location" to the street, which is the
     one thing that cannot answer "is my town out". */
  upstream['powercor.com.au'] = () => new Response(
    '<html><table>' +
    '<tr><th>Cause</th><th>Fault location</th><th>Areas affected</th><th>Customers</th></tr>' +
    '<tr><td>Planned outage</td><td>Albert Road, South Melbourne</td>' +
    '<td>South Melbourne</td><td>41</td></tr>' +
    '</table></html>', { status: 200, headers: { 'Content-Type': 'text/html' } });

  const b = await (await call('/api/outages/vic')).json();
  const one = b.outages[0];
  check('the town wins over the street', one.location === 'South Melbourne', one);
  check('and is listed as a town', (one.towns || []).includes('South Melbourne'), one);
}

console.log('\n== an outage across four towns is findable by any of them ==');
{
  reset();
  upstream['ausgrid.com.au'] = () => new Response(
    '<html><table><tr><th>Suburb</th><th>Customers affected</th></tr>' +
    '<tr><td>Kulnura, Wyong, Wyong Creek, Yarramalong</td><td>286</td></tr>' +
    '<tr><td>Greystanes +4 more</td><td>120</td></tr>' +
    '<tr><td>Albert Road, Gosford 2250</td><td>9</td></tr></table></html>',
    { status: 200, headers: { 'Content-Type': 'text/html' } });

  const b = await (await call('/api/outages/nsw')).json();
  const multi = b.outages.find(o => /Kulnura/.test(o.location));
  check('every named town is listed', (multi.towns || []).length === 4, multi.towns);
  check('including one in the middle of the list', (multi.towns || []).includes('Wyong Creek'), multi.towns);
  /* One outage covering four towns is still one outage with 286 customers.
     Splitting the count across them would be inventing figures. */
  check('the customer count is not divided up', multi.customers === 286, multi.customers);

  const hidden = b.outages.find(o => /Greystanes/.test(o.location));
  check('a hidden remainder is counted, not invented',
    hidden.towns.length === 1 && hidden.moreTowns === 4, hidden);

  const street = b.outages.find(o => /Albert Road/.test(o.location));
  check('an address is not mistaken for a town list',
    !(street.towns || []).some(t => /Albert Road|2250/.test(t)), street.towns);
}


console.log('\n== Endeavour publishes premises, not outages ==');
{
  reset();
  /* Verbatim field names and shapes from their live feed. One record per
     affected premise: their own site reports nine outages against 1,267 of
     these. Read literally that is 1,267 outages -- wrong, and the kind of
     wrong that looks plausible on a dashboard. */
  /* Times are relative to now. They were fixed dates in September, which
     aged past the staleness filter and took four assertions down with them
     -- this fixture is about grouping premises into outages, and a dated
     fixture made it fail for an unrelated reason. */
  const stamp = (offsetMs) => new Date(Date.now() + offsetMs).toISOString().slice(0, 16).replace('T', ' ');
  const started = stamp(-2 * 3600000);
  const restoreAt = stamp(3 * 3600000);
  const premise = (incident, city, street, when) => ({ properties: {
    street_name: street, cityname: city, postcode: '2178',
    incident_id: incident, outage_type: 'UNPLANNED', incident_status: 'NEW',
    customers_affected: 1, start_date_time: when, est_restore_time: restoreAt } });

  upstream['outagecustomerlive/exports/geojson'] = json({ type: 'FeatureCollection', features: [
    premise('INC 1115105813', 'KEMPS CREEK', '230-234 CLIFTON AVE', started),
    premise('INC 1115105813', 'KEMPS CREEK', '12 BADGERYS RD', started),
    premise('INC 1115105813', 'MOUNT VERNON', '4 CAPITOL HILL DR', started),
    premise('INC 1115105999', 'GREYSTANES', '9 PROSPECT HWY', stamp(-1 * 3600000))
  ] });

  const b = await (await call('/api/outages/nsw')).json();
  const e = b.networks.find(n => n.name === 'Endeavour Energy');
  check('four premises are two outages', e.count === 2, e.count);

  const big = b.outages.find(o => o.id === 'INC 1115105813');
  check('the premises are counted as customers', big.customers === 3, big.customers);
  /* The town, not the street -- street_name sits earlier in the record and
     both contain "name". */
  check('the place is the town, not the street',
    !/CLIFTON AVE/.test(big.location), big.location);
  check('every town in the event is listed',
    (big.towns || []).includes('KEMPS CREEK') && (big.towns || []).includes('MOUNT VERNON'), big.towns);
  check('a town is not repeated', (big.towns || []).length === 2, big.towns);
  check('the premise count is kept', big.premises === 3, big.premises);
  check('and the type is read', big.kind === 'unplanned', big.kind);
}

console.log('\n== Western Power names its towns in one field ==');
{
  reset();
  /* Also verbatim: one record per incident, with the towns comma-joined and
     a matching list of per-town customer counts.

     This is, exactly, the record that prompted the staleness filter -- the
     NAIRIBIN outage Western Power was still publishing 137 days after its
     restoration time. Keeping its original dates here would mean this
     fixture is now correctly dropped as history, so the dates are current
     while the day-first format and the comma-joined towns, which are what
     this block tests, are unchanged. */
  upstream['WP_Outage_Prod'] = json({ type: 'FeatureCollection', features: [{ properties: {
    OBJECTID: 511287, INCIDENTREF: 'INCD-2037481-U', OUTAGETYPE: 'U',
    PLANNEDOUTAGE: 'Unplanned', NOCUSTOMERSIMPACTED: 134,
    OUTAGESTARTTIME: DAY_FIRST(-2), ESTIMATEDRESTORATIONTIME: DAY_FIRST(6),
    AFFECTED_AREA: 'KUKERIN,MOULYINNING,NAIRIBIN,DUMBLEYUNG',
    AFFECTED_AREA_NOCUSTOMERS: '70,25,13,10' } }] });

  const b = await (await call('/api/outages/wa')).json();
  const one = b.outages[0];
  check('one incident stays one outage', b.count === 1, b.count);
  check('the towns are split out', (one.towns || []).length === 4, one.towns);
  check('including the last one', (one.towns || []).includes('DUMBLEYUNG'), one.towns);
  /* The total, not the per-town breakdown that sits beside it. */
  check('the customer total is the incident total', one.customers === 134, one.customers);
  check('"Unplanned" as a word is still read as unplanned', one.kind === 'unplanned', one.kind);
  /* Day-first with a time; no ISO is invented from it. */
  check('a day-first timestamp is left as published',
    one.start === DAY_FIRST(-2) && one.startIso === undefined, [one.start, one.startIso]);
}

console.log('\n== a whole-network fallback under a combine network ==');
{
  reset();
  /* Energex publishes planned and unplanned separately and its ArcGIS layer
     carries both. If that layer were merged with the parts, or pinned to one
     of them, every Energex row would be counted twice on a day when the
     static files are up. It must be reached only when they are not. */
  const arcgis = () => new Response(JSON.stringify({ type: 'FeatureCollection', features: [
    { properties: { SUBURB: 'INALA', CUSTOMERS_AFFECTED: 12, EVENT_ID: 'X1' } }
  ] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const geo = (suburb) => () => new Response(JSON.stringify({ type: 'FeatureCollection', features: [
    { properties: { SUBURB: suburb, CUSTOMERS_AFFECTED: 5, EVENT_ID: suburb } }
  ] }), { status: 200, headers: { 'Content-Type': 'application/json' } });

  upstream['energex_po_current_unplanned'] = geo('DARRA');
  upstream['energex_po_current_planned'] = geo('OXLEY');
  upstream['VwEnergexOutages'] = arcgis;
  upstream['http'] = () => new Response('nope', { status: 503 });

  const b = await (await call('/api/outages/qld')).json();
  const energex = b.networks.find((n) => n.name === 'Energex');
  check('the two parts are read and the fallback is not', energex.count === 2,
    [energex.count, b.outages.map((o) => o.location)]);
  check('the ArcGIS layer was never fetched while the parts worked',
    !fetchLog.some((u) => u.includes('VwEnergexOutages')),
    fetchLog.filter((u) => u.includes('arcgis')));
  check('and nothing is tagged as second-hand', !energex.via, energex.via);
}

{
  reset();
  /* The other way round: the operator's own files are gone, so the layer is
     the only route left and must be taken -- and labelled, because it is a
     different publisher of the same facts. */
  upstream['VwEnergexOutages'] = () => new Response(JSON.stringify({ type: 'FeatureCollection', features: [
    { properties: { SUBURB: 'INALA', CUSTOMERS_AFFECTED: 12, EVENT_ID: 'X1' } },
    { properties: { SUBURB: 'RICHLANDS', CUSTOMERS_AFFECTED: 3, EVENT_ID: 'X2' } }
  ] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  upstream['http'] = () => new Response('gone', { status: 404 });

  const b = await (await call('/api/outages/qld')).json();
  const energex = b.networks.find((n) => n.name === 'Energex');
  check('the layer is read when both parts fail', energex.count === 2, energex.count);
  const inala = b.outages.find((o) => (o.towns || []).includes('INALA'));
  check('the towns come through', !!inala, b.outages);
  check('and the page is told whose copy this is', energex.via === 'ArcGIS Online', energex.via);
  check('a fallback that answers does not read as blocked', !energex.blocked, energex.blocked);
}

{
  reset();
  /* A bot challenge on the operator's own site is still a bot challenge even
     when the open layer saves the day -- but only the operator's own sources
     decide that, and here one of them answers, so nothing is blocked. */
  upstream['energex.com.au'] = () => new Response(
    '<html><title>Just a moment...</title><body>Checking your browser</body></html>',
    { status: 403, headers: { 'Content-Type': 'text/html' } });
  upstream['ergon.com.au'] = () => new Response(
    '<html><title>Just a moment...</title><body>Checking your browser</body></html>',
    { status: 403, headers: { 'Content-Type': 'text/html' } });
  upstream['VwErgonOutages'] = () => new Response(JSON.stringify({ type: 'FeatureCollection',
    features: [{ properties: { SUBURB: 'MOUNT ISA', CUSTOMERS_AFFECTED: 40, EVENT_ID: 'E9' } }] }),
    { status: 200, headers: { 'Content-Type': 'application/json' } });
  upstream['http'] = () => new Response('nope', { status: 503 });

  const b = await (await call('/api/outages/qld')).json();
  const ergon = b.networks.find((n) => n.name === 'Ergon Energy');
  const energex = b.networks.find((n) => n.name === 'Energex');
  check('Ergon is recovered through its layer', ergon.count === 1 && ergon.via === 'ArcGIS Online',
    [ergon.count, ergon.via, ergon.error]);
  check('Energex, with no route at all, still reports the challenge',
    energex.blocked === true, [energex.blocked, energex.error]);
}

console.log('\n== the Queensland layers, read with their own field names ==');
{
  reset();
  /* Verbatim from the services' own schema and two live records, so this
     fails if either publisher renames a column. With f=geojson the Esri
     date fields come back as ISO strings. */
  const feature = (props) => ({ type: 'Feature', geometry: null, properties: props });
  upstream['VwEnergexOutages'] = () => new Response(JSON.stringify({
    type: 'FeatureCollection',
    features: [feature({
      OBJECTID: 412874, EVENT_ID: 'INCD-974591-g', TYPE: 'PLANNED', STATUS: 'In Progress',
      CUSTOMERS_AFFECTED: 2, SUBURBS: 'YARRABILBA', STREETS: 'WOODWARD AVE',
      START: STARTED, FINISH: null, EST_FIX_TIME: RESTORE_AT,
      REASON: 'Planned Maintenance', CRC: 'D86F31ED'
    })]
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  upstream['VwErgonOutages'] = () => new Response(JSON.stringify({
    type: 'FeatureCollection',
    features: [feature({
      OBJECTID: 910002, EVENT_ID: '26SW8151', TYPE: 'PLANNED', STATUS: 'Crews working on-site',
      CUSTOMERS_AFFECTED: 32, SUBURBS: 'BOWENVILLE, BRYMAROO, IRVINGDALE, QUINALOW',
      STREETS: 'BRYMAROO-WOODLEIGH RD, DALBY NUNGIL RD, MIRTSCHINS RD',
      START: STARTED, FINISH: null, EST_FIX_TIME: RESTORE_AT,
      REASON: 'The loss of supply is to connect new customers to the electricity network',
      CRC: 'F3984D3A'
    })]
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  /* Both operators' own files stay unreachable, which is the situation these
     layers exist for. */
  upstream['http'] = () => new Response(
    '<html><title>Just a moment...</title><body>Checking your browser</body></html>',
    { status: 403, headers: { 'Content-Type': 'text/html' } });

  const b = await (await call('/api/outages/qld')).json();
  check('both Queensland networks come back', b.count === 2,
    [b.count, b.networks.map((n) => [n.name, n.count, n.error])]);

  const ergon = b.outages.find((o) => o.id === '26SW8151');
  /* The question this list exists to answer is which towns are out. SUBURBS
     is where these two put them; STREETS is the road, and a dashboard that
     says "BRYMAROO-WOODLEIGH RD" has not answered it. */
  check('all four towns are read from SUBURBS',
    (ergon.towns || []).length === 4 && ergon.towns.includes('QUINALOW'), ergon.towns);
  check('and not the street', !/RD\b/.test((ergon.towns || []).join(' ')), ergon.towns);
  check('the customer count is the incident total', ergon.customers === 32, ergon.customers);
  check('TYPE is read as the kind', ergon.kind === 'planned', ergon.kind);
  check('REASON is the cause', /connect new customers/.test(ergon.cause || ''), ergon.cause);
  check('STATUS survives', ergon.status === 'Crews working on-site', ergon.status);
  /* EST_FIX_TIME matched nothing in either pass before this, so the estimate
     was silently dropped rather than reported wrong. */
  check('EST_FIX_TIME is the restoration estimate', !!ergon.restore, ergon);

  const energex = b.outages.find((o) => o.id === 'INCD-974591-g');
  check('a single-town row still yields that town',
    (energex.towns || []).join() === 'YARRABILBA', energex.towns);
  check('both are tagged as the ArcGIS copy',
    b.networks.every((n) => n.via === 'ArcGIS Online'), b.networks.map((n) => n.via));
}

console.log('\n== one figure read twice is not two figures ==');
{
  reset();
  /* The aggregator's per-distributor page is the only thing left for the
     operators that block us, and the capture reads a single number into both
     of its slots. TasNetworks is the control that proves it: its own list is
     6 outages and 366 customers, and the aggregator page for it says
     "366 and 366". */
  const snapshot = {
    capturedAt: Date.now(),
    states: {
      nsw: {
        networks: [
          { name: 'Essential Energy', ok: false,
            reported: { outages: 2760, customers: 2760 }, reportedVia: 'Power Outages Australia' },
          { name: 'Endeavour Energy', ok: false,
            reported: { outages: 12, customers: 1227 }, reportedVia: 'Power Outages Australia' }
        ],
        outages: []
      }
    }
  };
  const snapEnv = { OUTAGE_LIVE_FETCH: '1', ASSETS: { fetch: async (req) => (String(req.url || req).includes('outages.json')
    ? new Response(JSON.stringify(snapshot), { status: 200, headers: { 'Content-Type': 'application/json' } })
    : new Response('asset', { status: 200 })) } };
  upstream.http = () => new Response('down', { status: 503 });

  const b = await (await worker.fetch(new Request('https://example.test/api/outages/nsw'),
    snapEnv, { waitUntil: () => {} })).json();
  const essential = b.networks.find((n) => n.name === 'Essential Energy');
  const endeavour = b.networks.find((n) => n.name === 'Endeavour Energy');

  /* 2,760 customers off is a bad day. "2,760 outages" is a different claim
     by two orders of magnitude, and it is the one that isn't true. */
  check('the duplicated outage count is dropped',
    essential.reported && essential.reported.outages === null, essential.reported);
  check('the customer figure it was copied from is kept',
    essential.reported.customers === 2760, essential.reported);
  check('and it still says whose figure it is',
    essential.reportedVia === 'Power Outages Australia', essential.reportedVia);
  /* A pair that differs was read properly and must survive untouched. */
  check('a genuine pair is left alone',
    endeavour.reported.outages === 12 && endeavour.reported.customers === 1227,
    endeavour.reported);
}

console.log('\n== an endpoint the operator\'s own page calls ==');
{
  reset();
  /* TasNetworks' page fetches this OData endpoint on load. It is listed
     ahead of the rendered table because a JSON list is steadier than
     markup, so the ordering is worth pinning: the table must not be read
     when the API answers. */
  /* A bare array, which is what the endpoint actually returns -- the capture
     read it as one. OData usually wraps rows in {"value": [...]}, and
     assuming that would have been a guess dressed as a fact. */
  upstream['api/odata/GetPowerOutages'] = () => new Response(JSON.stringify([
    { OutageId: 'TN-1', Suburb: 'Sorell', CustomersAffected: 112,
      Cause: 'Equipment fault', Status: 'Crew on site', OutageType: 'Unplanned' }
  ]), { status: 200, headers: { 'Content-Type': 'application/json' } });
  upstream['http'] = () => new Response(
    '<html><table><tr><th>Suburb</th><th>Customers affected</th></tr>' +
    '<tr><td>Should Not Be Read</td><td>9</td></tr></table></html>',
    { status: 200, headers: { 'Content-Type': 'text/html' } });

  const b = await (await call('/api/outages/tas')).json();
  check('the API answers and the page is not scraped', b.count === 1, b.outages);
  check('and it is the API row, not the table row',
    b.outages[0] && /Sorell/.test(b.outages[0].location || ''), b.outages[0]);
  check('the customer count comes through', b.customers === 112, b.customers);

  /* The table is still the fallback, so an API that goes away is not an
     outage in the dashboard. */
  reset();
  upstream['api/odata/GetPowerOutages'] = () => new Response('gone', { status: 404 });
  upstream['http'] = () => new Response(
    '<html><table><tr><th>Suburb</th><th>Customers affected</th></tr>' +
    '<tr><td>Sorell</td><td>112</td></tr></table></html>',
    { status: 200, headers: { 'Content-Type': 'text/html' } });
  const c = await (await call('/api/outages/tas')).json();
  check('the rendered table still catches it', c.count === 1, c.outages);
}

console.log('\n== CSV quoting, on the real columns ==');
{
  reset();
  /* Quoting is the part of a CSV that fails silently, so it gets its own
     case -- but on Evoenergy's actual column names. An earlier version of
     this test invented a header, which is the same mistake that had the
     town list being read as a street: a test built on made-up columns
     passes while the live file does not. */
  const csv = [
    'Outage Id,Type,Status Description,Planned Start,Planned Restoration,Actual Start,Expected Restoration,Actual End,Affected Customer Count,Affected Suburbs,Reason',
    /* Both the town list and the cause carry commas inside quotes. Split
       naively, every later column shifts by one and the customer count
       becomes a word -- wrong data rather than an error. */
    'UP 1,unplanned,Our crews are on their way,,,' + US_FIRST(-2) + ',' + US_FIRST(3) + ',,87,"TURNER, O\'CONNOR, LYNEHAM","Fault, under investigation"',
    /* A doubled quote is a literal quote, not the end of the field. */
    'UP 2,unplanned,Our crews are on their way,,,' + US_FIRST(-1) + ',,,13,"O""CONNOR",Equipment fault'
  ].join('\n');
  upstream['ExportOutages'] = () => new Response(csv, { status: 200, headers: { 'Content-Type': 'text/csv' } });
  upstream['http'] = () => new Response('down', { status: 503 });

  const b = await (await call('/api/outages/act')).json();
  check('both rows are read', b.count === 2, [b.count, b.outages]);

  const one = b.outages.find((o) => o.id === 'UP 1');
  check('a quoted town list is split, not mangled',
    (one.towns || []).length === 3 && one.towns.includes("O'CONNOR"), one.towns);
  check('the column after it is still the customer count', one.customers === 87, one.customers);
  check('a comma inside the cause survives',
    /Fault, under investigation/.test(one.cause || ''), one.cause);

  const two = b.outages.find((o) => o.id === 'UP 2');
  check('a doubled quote is a literal quote',
    (two.towns || []).join() === 'O"CONNOR', two.towns);
  check('the customer total adds up', b.customers === 100, b.customers);
  check('these are the operator\'s own figures, not an aggregator\'s',
    !b.networks.find((n) => n.name === 'Evoenergy').via,
    b.networks.find((n) => n.name === 'Evoenergy').via);
}

{
  reset();
  /* The two ways a CSV URL disappoints. Neither may read as "no outages". */
  upstream['ExportOutages'] = () => new Response(
    '<!doctype html><html><body>Sorry, something went wrong</body></html>',
    { status: 200, headers: { 'Content-Type': 'text/html' } });
  upstream['http'] = () => new Response('down', { status: 503 });
  const b = await (await call('/api/outages/act')).json();
  const evo = b.networks.find((n) => n.name === 'Evoenergy');
  /* The Worker's rule for "answered, but we could not read it" is to say so
     rather than report the operator as down -- the page renders that as
     "data not readable", which is true and is what gets the parser fixed.
     What must not happen is a silent zero. */
  check('an HTML error page is reported as unreadable, not as no outages',
    evo.count === 0 && !!evo.diagnostics, [evo.count, evo.ok, evo.diagnostics]);
  check('and the reason names what came back instead',
    /HTML/i.test((evo.diagnostics || {}).note || ''), evo.diagnostics);

  reset();
  /* Headings understood, no rows: nothing is out. That is a result. */
  upstream['ExportOutages'] = () => new Response(
    'Outage Id,Affected Suburbs,Affected Customer Count\n',
    { status: 200, headers: { 'Content-Type': 'text/csv' } });
  const c = await (await call('/api/outages/act')).json();
  const quiet = c.networks.find((n) => n.name === 'Evoenergy');
  check('an empty export is a quiet network, not a broken one',
    quiet.ok === true && quiet.count === 0, [quiet.ok, quiet.count, quiet.error]);
}

console.log('\n== the real Evoenergy export ==');
{
  reset();
  /* Header and rows taken verbatim from the live file, so this breaks if
     Evoenergy renames a column. The two Cancelled rows are real ones. */
  const csv = [
    'Outage Id,Type,Status Description,Planned Start,Planned Restoration,Actual Start,Expected Restoration,Actual End,Affected Customer Count,Affected Suburbs,Reason',
    /* All five statuses the live file actually carries. */
    'SP 151024379,planned,Cancelled,' + US_FIRST(-4) + ',' + US_FIRST(-1) + ',,,,34,GIRALANG,',
    'UP 151030011,unplanned,Our crews are on their way to investigate,,,' + US_FIRST(-2) + ',' + US_FIRST(3) + ',,9,"BRADDON, TURNER",Equipment fault',
    'UP 151030044,unplanned,Restored,,,' + US_FIRST(-6) + ',,' + US_FIRST(-4) + ',120,DICKSON,Storm damage',
    'UP 151030077,unplanned,Completed,,,' + US_FIRST(-8) + ',,' + US_FIRST(-5) + ',55,LYNEHAM,Equipment fault',
    /* Scheduled: a planned job that has not started. Matched none of the
       status words the first filter used, so it would have been counted as
       a current outage -- and there are dozens of them in the file. */
    'SP 151024999,planned,Scheduled,' + US_FIRST(24) + ',' + US_FIRST(30) + ',,,,4,KALEEN,Planned maintenance',
    /* A planned outage actually under way. Excluding what has not begun
       must not mean excluding planned work as a category. */
    'SP 151025100,planned,Scheduled,' + US_FIRST(-3) + ',' + US_FIRST(5) + ',' + US_FIRST(-3) + ',,,4,HOLT,Essential maintenance'
  ].join('\n');
  upstream['ExportOutages'] = () => new Response(csv, { status: 200, headers: { 'Content-Type': 'text/csv' } });
  upstream['http'] = () => new Response('down', { status: 503 });

  const b = await (await call('/api/outages/act')).json();
  /* Six rows in, two out right now: the unplanned one crews are attending
     and the planned one under way. Publishing the file's length would have
     said six outages on a day with two, and 226 customers instead of 13 --
     which is the shape of every wrong number this dashboard has had. */
  check('only what has started and not ended is current', b.count === 2,
    [b.count, b.outages.map((o) => o.id + ':' + o.status)]);
  check('and the customer total is of what is actually out', b.customers === 13, b.customers);
  check('a job that has not started is not an outage',
    !b.outages.some((o) => (o.towns || []).includes('KALEEN')), b.outages.map((o) => o.towns));
  check('but a planned job under way is',
    b.outages.some((o) => (o.towns || []).includes('HOLT')), b.outages.map((o) => o.towns));
  check('a restored job is gone even though it ran today',
    !b.outages.some((o) => (o.towns || []).includes('DICKSON')), b.outages.map((o) => o.towns));

  const braddon = b.outages.find((o) => /BRADDON/.test((o.towns || []).join(',')));
  /* "Affected Suburbs" matched none of the towns vocabulary and fell through
     to location on the word "suburb", so the town list stopped being one. */
  check('Affected Suburbs is read as the towns', !!braddon && braddon.towns.length === 2,
    braddon && braddon.towns);
  check('a quoted two-town cell is split, not mangled',
    braddon && braddon.towns.includes('TURNER'), braddon && braddon.towns);
  check('the customer count is the column after it', braddon && braddon.customers === 9,
    braddon && braddon.customers);
  check('Reason is the cause', /Equipment fault/.test((braddon || {}).cause || ''),
    braddon && braddon.cause);
  check('Type gives planned vs unplanned',
    braddon && braddon.kind === 'unplanned', braddon && braddon.kind);

  const holt = b.outages.find((o) => (o.towns || []).includes('HOLT'));
  check('the planned job under way is still marked planned',
    !!holt && holt.kind === 'planned', holt);
  /* Planned Start and Actual Start are both filled on that row; empty cells
     are skipped, so the first non-empty column of a pair is what is kept. */
  /* Shown day-first, like every other feed: Evoenergy's "12/2/2026" is 2
     December and must not reach the page reading as 12 February. */
  const dayFirst = (s) => s.replace(/^(\d{1,2})\/(\d{1,2})\//, '$2/$1/');
  check('an unplanned row takes its actual start, shown day-first',
    braddon && braddon.start === dayFirst(US_FIRST(-2)), braddon && braddon.start);
}

console.log('\n== Evoenergy\'s month-first dates on the 1st to the 12th ==');
{
  /* Reported by the suite itself on 2 December: on any day of 12 or less a
     month-first date is also a valid day-first one, so 2 December read as
     12 February, months past its restoration -- and every current ACT
     outage was dropped as stale. Pinned to such a day, whatever today is. */
  reset();
  const at = (ms) => { const d = new Date(ms); let h = d.getUTCHours(); const ap = h >= 12 ? 'PM' : 'AM'; h = h % 12 || 12;
    return (d.getUTCMonth() + 1) + '/' + d.getUTCDate() + '/' + d.getUTCFullYear() + ' ' + h + ':' + String(d.getUTCMinutes()).padStart(2, '0') + ':00 ' + ap; };
  const realNow = Date.now;
  const fixed = Date.UTC(2026, 11, 2, 5, 0);   // 2 December 2026
  Date.now = () => fixed;
  try {
    upstream['ExportOutages'] = () => new Response(
      'Outage Id,Type,Status Description,Planned Start,Planned Restoration,Actual Start,Expected Restoration,Actual End,Affected Customer Count,Affected Suburbs,Reason\n' +
      'UP 9,unplanned,Our crews are on their way,,,' + at(fixed - 2 * 3600e3) + ',' + at(fixed + 3 * 3600e3) + ',,40,"BRADDON",Fault',
      { status: 200, headers: { 'Content-Type': 'text/csv' } });
    upstream['http'] = () => new Response('down', { status: 503 });
    const b = await (await call('/api/outages/act')).json();
    check('a current outage on 2 December is kept, not dropped as February', b.count === 1, [b.count, b.networks && b.networks[0] && b.networks[0].error]);
    check('and its start reads 2 December', b.outages[0] && /^2\/12\/2026/.test(b.outages[0].start), b.outages[0] && b.outages[0].start);
  } finally { Date.now = realNow; }
}

console.log('\n== an array of towns is a town list ==');
{
  reset();
  /* Western Power's own API sends areas: ["EMBLETON","BAYSWATER"]. The name
     matches the towns vocabulary, so before this the field was found and
     then dropped for not being a string -- correctly mapped, yielding
     nothing, which is the worst of both. */
  upstream['api/corp/outage/all-outages'] = () => new Response(JSON.stringify([
    { outageId: 'INCD-202534-X', outageType: 'F', affectedCustomers: 177,
      /* Relative to now. The real capture's "20260925T073000+08:00" was
         harmless while nothing could parse this form; once it could, the
         row was correctly three weeks stale and this block failed for a
         reason unrelated to arrays of towns. */
      areas: ['EMBLETON', 'BAYSWATER'], startTime: COMPACT_AWST(-2),
      restorationTime: COMPACT_AWST(3) }
  ]), { status: 200, headers: { 'Content-Type': 'application/json' } });
  /* The feature service is gone so the fallback is reached. */
  upstream['http'] = () => new Response('gone', { status: 404 });

  const b = await (await call('/api/outages/wa')).json();
  const wp = b.networks.find((n) => n.name === 'Western Power');
  check('the operator\'s own API is read when the layer is gone', wp.count === 1,
    [wp.count, wp.error]);
  const row = b.outages[0];
  check('both towns come out of the array', (row.towns || []).length === 2, row.towns);
  check('naming them, not stringifying the array',
    (row.towns || []).includes('BAYSWATER') && !/[\[\]"]/.test((row.towns || []).join('')),
    row.towns);
  check('the customer count survives', row.customers === 177, row.customers);
}

{
  reset();
  /* An array of objects is a shape this cannot read. Picking a property to
     use as the name would be inventing data, so it must refuse rather than
     guess. */
  upstream['api/corp/outage/all-outages'] = () => new Response(JSON.stringify([
    { outageId: 'X', affectedCustomers: 5, areas: [{ name: 'EMBLETON', id: 3 }] }
  ]), { status: 200, headers: { 'Content-Type': 'application/json' } });
  upstream['http'] = () => new Response('gone', { status: 404 });
  const b = await (await call('/api/outages/wa')).json();
  const row = (b.outages || [])[0];
  check('an array of objects yields no town rather than a fake one',
    !row || !(row.towns || []).some((t) => /\{|object/i.test(t)),
    row && row.towns);
}

console.log('\n== a job the operator says is over is not a current outage ==');
{
  /* Reported 17 December: Energex's public ArcGIS layer (the QRA's
     VwEnergexOutages, which the dashboard reads because Energex's own site
     challenges automated requests) carried 9 "Completed" and 13 "Cancelled"
     jobs among 126 rows, and every one was counted as live. Rows below are
     that layer's real shape. */
  reset();
  const now = Date.now();
  const row = (id, status, type, cust, suburb) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [153.0, -27.5] },
    properties: { EVENT_ID: id, TYPE: type, STATUS: status, CUSTOMERS_AFFECTED: cust, SUBURBS: suburb, STREETS: 'X ST',
      START: now - 3600e3, FINISH: null, EST_FIX_TIME: now + 3600e3, REASON: 'Under Investigation' } });
  upstream['energex_po_current_unplanned'] = () => new Response('<html><title>Just a moment...</title></html>', { status: 403 });
  upstream['energex_po_current_planned'] = () => new Response('<html><title>Just a moment...</title></html>', { status: 403 });
  upstream['VwEnergexOutages/FeatureServer/0'] = json({ type: 'FeatureCollection', features: [
    row('INCD-1009217-g', 'In Progress', 'UNPLANNED', 704, 'CAROLE PARK, ELLEN GROVE, WACOL'),
    row('INCD-1009187-g', 'Awaiting', 'UNPLANNED', 7, 'PALMWOODS, WOOMBYE'),
    row('INCD-2', 'Completed', 'PLANNED', 30, 'SOUTHPORT'),
    row('INCD-3', 'Cancelled', 'PLANNED', 302, 'SOUTHPORT'),
    row('INCD-4', 'Partially Restored', 'UNPLANNED', 40, 'JINDALEE')
  ] });
  upstream['ergon_po_current_unplanned'] = json({ type: 'FeatureCollection', features: [] });
  upstream['ergon_po_current_planned'] = json({ type: 'FeatureCollection', features: [] });
  const b = await (await call('/api/outages/qld')).json();
  const ex = b.networks.find((n) => n.name === 'Energex');
  const ids = b.outages.filter((o) => o.network === 'Energex').map((o) => o.id).sort();
  check('Energex is read from the public layer when its own files are challenged', ex && ex.ok && ex.via === 'ArcGIS Online', ex && [ex.ok, ex.via, ex.error]);
  check('completed and cancelled jobs are not outages', ids.join() === 'INCD-1009187-g,INCD-1009217-g,INCD-4', ids);
  check('"Partially Restored" is still an outage', ids.includes('INCD-4'));
  check('the unplanned ones are counted as unplanned', b.unplannedCount === 3 && b.unplannedCustomers === 751, [b.unplannedCount, b.unplannedCustomers]);

  /* Every row finished: a quiet network, not a feed that could not be read. */
  reset();
  upstream['energex_po_current_unplanned'] = () => new Response('<html><title>Just a moment...</title></html>', { status: 403 });
  upstream['energex_po_current_planned'] = () => new Response('<html><title>Just a moment...</title></html>', { status: 403 });
  upstream['VwEnergexOutages/FeatureServer/0'] = json({ type: 'FeatureCollection', features: [
    row('INCD-2', 'Completed', 'PLANNED', 30, 'SOUTHPORT'), row('INCD-3', 'Cancelled', 'PLANNED', 302, 'SOUTHPORT')] });
  upstream['ergon_po_current_unplanned'] = json({ type: 'FeatureCollection', features: [] });
  upstream['ergon_po_current_planned'] = json({ type: 'FeatureCollection', features: [] });
  const q = await (await call('/api/outages/qld')).json();
  const qx = q.networks.find((n) => n.name === 'Energex');
  check('a network whose rows were all finished is quiet, not unreadable', qx && qx.ok && qx.count === 0, qx && [qx.ok, qx.count, qx.error]);
}

console.log('\n----------------------------------------');
console.log('passed: ' + pass + '   failed: ' + fail);
process.exit(fail ? 1 : 0);
