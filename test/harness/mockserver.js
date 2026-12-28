/* Serves a local copy of the dashboard with every /api route stubbed, so the
   browser tests can drive real UI states (a working operator, a failing one,
   an unreadable one) without touching a live endpoint -- which this build
   environment could not reach anyway.

   The page is staged into <scratch>/testsite/index.html with three rewrites
   (see stage.sh): Leaflet is pointed at a local copy, and the two API routes
   gain location.search so a test can select a scenario per page load.

   Usage: node test/harness/mockserver.js [--root <dir>] [--port 8845]
   Scenarios, chosen with ?outages=<name>:
     live       all operators reporting
     partial    one operator down
     drift      an operator answers in an unrecognised shape
     quiet      everyone reporting, nothing out
     snapshot   one operator read from a saved browser capture
     via        one operator read through a third-party aggregator
     unconnected  operators whose feed has not been found yet
     down       the outage service itself is unreachable
*/
const http = require('http');
const fs = require('fs');
const path = require('path');

const argv = process.argv.slice(2);
const arg = (name, dflt) => { const i = argv.indexOf('--' + name); return i >= 0 ? argv[i + 1] : dflt; };
const ROOT = path.resolve(arg('root', path.join(__dirname, '..', '..', '.testsite')));
const PORT = Number(arg('port', 8845));

const NSW_NETWORKS = [
  { name: 'Ausgrid', area: 'Sydney, Central Coast and the Hunter', site: 'https://www.ausgrid.com.au/Outages' },
  { name: 'Endeavour Energy', area: "Sydney's greater west", site: 'https://www.endeavourenergy.com.au/outages' },
  { name: 'Essential Energy', area: 'Regional and rural NSW', site: 'https://www.essentialenergy.com.au/outages' }
];

function rows(now) {
  return [
    { network: 'Ausgrid', id: 'A1', location: 'Newtown', cause: 'Equipment fault', status: 'Crew on site',
      kind: 'unplanned', customers: 412, startIso: new Date(now - 90 * 60000).toISOString(),
      restoreIso: new Date(now + 120 * 60000).toISOString() },
    { network: 'Endeavour Energy', id: 'E1', location: 'Penrith', cause: 'Planned maintenance', status: 'In progress',
      kind: 'planned', customers: 1205, startIso: new Date(now - 30 * 60000).toISOString() },
    { network: 'Essential Energy', id: 'S1', location: 'Dubbo', cause: 'Vegetation', status: 'Crew assigned',
      kind: 'unplanned', customers: 88, startIso: new Date(now - 45 * 60000).toISOString() },
    /* One outage across four towns, which is how the operators publish them
       and the case a town search has to handle. */
    { network: 'Ausgrid', id: 'A3', location: 'Kulnura, Wyong, Wyong Creek, Yarramalong',
      towns: ['Kulnura', 'Wyong', 'Wyong Creek', 'Yarramalong'], cause: 'Storm damage',
      kind: 'unplanned', customers: 286, startIso: new Date(now - 120 * 60000).toISOString() },
    { network: 'Endeavour Energy', id: 'E9', location: 'Greystanes +4 more',
      towns: ['Greystanes'], moreTowns: 4, kind: 'unplanned', customers: 120,
      startIso: new Date(now - 20 * 60000).toISOString() },
    { network: 'Ausgrid', id: 'A2', location: 'Gosford', cause: 'Storm damage', status: 'Assessing',
      kind: 'unplanned', customers: null, start: 'Early this morning' }
  /* Returned in the order the Worker would return them -- biggest first, an
     unreported count last -- because ordering is the Worker's job and the
     page is supposed to render what it is given. */
  ].sort((a, b) => (b.customers === null ? -1 : b.customers) - (a.customers === null ? -1 : a.customers));
}

function statePayload(scenario) {
  const now = Date.now();
  const nets = NSW_NETWORKS.map(n => Object.assign({ ok: true, count: 0, customers: 0 }, n));
  let outages = rows(now);

  if (scenario === 'quiet') { outages = []; }
  if (scenario === 'partial') {
    nets[2].ok = false;
    nets[2].error = 'HTTP 403 — <html>Access denied</html>';
    outages = outages.filter(o => o.network !== 'Essential Energy');
  }
  /* An operator read through a third-party aggregator rather than its own
     site, which the page has to say out loud. */
  /* Figures read from a saved browser capture rather than fetched live. */
  if (scenario === 'snapshot') {
    nets[0].source = 'snapshot';
    nets[0].shape = 'cards';
  }
  /* An operator whose rows were all published by another. */
  if (scenario === 'merged') {
    nets[1].count = 0; nets[1].customers = 0; nets[1].mergedInto = 'Ausgrid';
    outages = outages.filter(o => o.network !== 'Endeavour Energy');
  }
  /* An operator that blocks us but whose totals are known from elsewhere. */
  if (scenario === 'totals') {
    nets[2].ok = false; nets[2].blocked = true; nets[2].count = 0;
    nets[2].reported = { outages: 47, customers: 3067 };
    nets[2].reportedVia = 'Power Outages Australia';
    outages = outages.filter(o => o.network !== 'Essential Energy');
  }
  /* The distributors that block us in reality, marked down the way the
     Worker marks them, so the page's search verdict has something true to
     say. SA and NT are set the same way in the per-state handler below. */
  if (scenario === 'blind') {
    nets[2].ok = false; nets[2].blocked = true; nets[2].error = 'HTTP 403';
    outages = outages.filter(o => o.network !== 'Essential Energy');
  }
  if (scenario === 'via') {
    nets[2].via = 'Power Outages Australia';
    nets[2].viaUrl = 'https://poweroutagesaustralia.com.au/distributors/essential-energy/';
  }
  if (scenario === 'unconnected') {
    nets[1].ok = false; nets[1].unconfirmed = true; nets[1].error = 'HTTP 404';
    nets[2].ok = false; nets[2].unconfirmed = true; nets[2].error = 'HTTP 404';
    outages = outages.filter(o => o.network === 'Ausgrid');
  }
  if (scenario === 'drift') {
    nets[1].diagnostics = { envelope: 'array', recordsSeen: 12, sampleKeys: ['zzz', 'qqq'],
      note: 'Found 1 table(s) but no column could be matched to a location' };
    outages = outages.filter(o => o.network !== 'Endeavour Energy');
  }
  nets.forEach(n => {
    const mine = outages.filter(o => o.network === n.name);
    n.count = mine.length;
    n.customers = mine.reduce((s, o) => s + (o.customers || 0), 0);
  });
  const unplanned = outages.filter(o => o.kind !== 'planned');
  const planned = outages.filter(o => o.kind === 'planned');
  const sum = (rows) => rows.reduce((s, o) => s + (o.customers || 0), 0);
  return {
    state: 'NSW', name: 'New South Wales',
    ok: nets.some(n => n.ok), complete: nets.every(n => n.ok),
    count: outages.length,
    customers: sum(outages),
    unplannedCount: unplanned.length, unplannedCustomers: sum(unplanned),
    plannedCount: planned.length, plannedCustomers: sum(planned),
    networks: nets, outages, fetchedAt: now, cacheAgeSeconds: 40,
    snapshotAgeSeconds: scenario === 'snapshot' ? 3 * 3600 : undefined
  };
}

const STATES = ['NSW', 'QLD', 'VIC', 'SA', 'WA', 'TAS', 'NT', 'ACT'];

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const sc = u.searchParams.get('outages') || 'live';
  const send = (code, body, type) => {
    res.writeHead(code, { 'Content-Type': type || 'application/json' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };

  /* The capture button's endpoint. `scrape` picks the state it reports:
     off (not configured), ready, cooldown, or fail (GitHub refuses). */
  if (u.pathname === '/api/scrape') {
    const mode = u.searchParams.get('scrape') || 'ready';
    if (mode === 'off') return send(200, { configured: false, cooldownSeconds: 0 });
    if (req.method !== 'POST') {
      return send(200, { configured: true, cooldownSeconds: mode === 'cooldown' ? 420 : 0,
        cooldownTotalSeconds: 600 });
    }
    if (mode === 'fail') return send(502, { ok: false, error: 'GitHub refused the request (HTTP 404).' });
    return send(202, { ok: true, started: true });
  }
  /* The capture refresh button: capture=off (no token), cooldown, fail. */
  if (u.pathname === '/api/capture') {
    const mode = u.searchParams.get('capture') || 'ready';
    if (mode === 'off') return send(200, { configured: false, cooldownSeconds: 0 });
    if (req.method !== 'POST') {
      return send(200, { configured: true, cooldownSeconds: mode === 'cooldown' ? 240 : 0, cooldownTotalSeconds: 300 });
    }
    if (mode === 'fail') return send(502, { ok: false, error: 'GitHub refused the request (HTTP 404).' });
    return send(202, { ok: true, started: true });
  }
  if (u.pathname === '/api/outages') {
    if (sc === 'down') return send(502, 'gateway', 'text/plain');
    const nsw = statePayload(sc);
    const { outages, ...head } = nsw;
    return send(200, {
      states: STATES.map(s => s === 'NSW' ? head
        : { state: s, name: s, ok: s !== 'WA', count: s === 'WA' ? 0 : 2, customers: 10, complete: true, networks: [] }),
      builtAt: Date.now()
    });
  }
  if (u.pathname.startsWith('/api/outages/')) {
    /* Town names as operators really write them, including a row whose
       location is scraped rubbish from a 404 page. */
    if (sc === 'towns') {
      const st = u.pathname.split('/')[3].toUpperCase();
      if (st !== 'NSW') return send(200, { state: st, name: st, ok: true, complete: true,
        count: 0, customers: 0, networks: [], outages: [] });
      return send(200, { state: 'NSW', name: 'New South Wales', ok: true, complete: true,
        count: 4, customers: 40, unplannedCount: 4, unplannedCustomers: 40,
        plannedCount: 0, plannedCustomers: 0,
        networks: [{ name: 'Ausgrid', area: 'Sydney', site: 'https://www.ausgrid.com.au/', ok: true, count: 4, customers: 40 }],
        outages: [
          { network: 'Ausgrid', id: 'T1', location: 'Cedar Brush Creek, Ravensdale', customers: 10, kind: 'unplanned' },
          { network: 'Ausgrid', id: 'T2', location: 'Shepparton and surrounds', customers: 10, kind: 'unplanned' },
          { network: 'Ausgrid', id: 'T3', location: 'Cromer', customers: 10, kind: 'unplanned' },
          { network: 'Ausgrid', id: 'T4', location: 'Oops, page not found!', customers: 10, kind: 'unplanned' }
        ] });
    }
    if (sc === 'down') return send(502, 'gateway', 'text/plain');
    const st = u.pathname.split('/')[3].toUpperCase();
    if (st !== 'NSW') {
      /* Every state carries its operators even with nothing out, so the
         national merge is actually exercised -- with empty networks here the
         page would show three chips and the merge would look like a
         pass-through of NSW. */
      const others = {
        VIC: [{ name: 'Powercor', area: 'Western Victoria', site: 'https://www.powercor.com.au/', ok: true, count: 0, customers: 0 },
              { name: 'Jemena', area: 'North-western Melbourne', site: 'https://www.jemena.com.au/', ok: true, count: 0, customers: 0 }],
        /* Reporting, not blocked, except in the 'blind' scenario. Which
           distributors are blind comes from these payloads now, so baking a
           block in here for every scenario would make every one of them,
           including the quiet one, carry a warning. */
        SA:  [{ name: 'SA Power Networks', area: 'All of South Australia', site: 'https://www.sapowernetworks.com.au/outages/', ok: true, count: 0, customers: 0 }],
        NT:  [{ name: 'Power and Water Corporation', area: 'All of the Northern Territory', site: 'https://www.powerwater.com.au/outages', ok: true, count: 0, customers: 0 }],
        QLD: [{ name: 'Energex', area: 'South East Queensland', site: 'https://www.energex.com.au/', ok: true, count: 0, customers: 0 }],
        WA:  [{ name: 'Western Power', area: 'Perth and the south-west', site: 'https://www.westernpower.com.au/', ok: true, count: 0, customers: 0 }],
        TAS: [{ name: 'TasNetworks', area: 'All of Tasmania', site: 'https://www.tasnetworks.com.au/outages', ok: true, count: 0, customers: 0 }],
        ACT: [{ name: 'Evoenergy', area: 'All of the ACT', site: 'https://www.evoenergy.com.au/Outages', ok: true, count: 0, customers: 0 }]
      };
      if (sc === 'blind' && (st === 'SA' || st === 'NT')) {
        others[st] = others[st].map(n => Object.assign({}, n, { ok: false, blocked: true, error: 'HTTP 403' }));
      }
      /* As it stands now: AusNet, United Energy and Jemena read through
         Power Outages Australia. */
      if (sc === 'blind' && st === 'VIC') {
        others.VIC = [others.VIC[0],
          { name: 'AusNet Services', area: 'Eastern Victoria', site: 'https://www.ausnetservices.com.au/outages', ok: true,
            count: 0, customers: 0, via: 'Power Outages Australia', viaUrl: 'https://poweroutagesaustralia.com.au/map/?distributor=ausnet-services' },
          { name: 'United Energy', area: 'South-east Melbourne', site: 'https://www.unitedenergy.com.au/outage-map', ok: true,
            count: 0, customers: 0, via: 'Power Outages Australia', viaUrl: 'https://poweroutagesaustralia.com.au/map/?distributor=united-energy' },
          Object.assign({}, others.VIC[1], { via: 'Power Outages Australia',
            viaUrl: 'https://poweroutagesaustralia.com.au/map/?distributor=jemena' })];
      }
      return send(200, { state: st, name: st, ok: true, complete: true, count: 0, customers: 0,
        unplannedCount: 0, unplannedCustomers: 0, plannedCount: 0, plannedCustomers: 0,
        networks: others[st] || [], outages: [] });
    }
    return send(200, statePayload(sc));
  }
  /* Everything else the page asks for, answered blandly so one unrelated
     route can't be what makes an outage test fail. */
  /* The gazetteer the map plots town names with. A fixture rather than the
     real 15,000-entry file: the tests need particular towns in particular
     states, and the cases that matter are a town in the state you are on, a
     town in another state, and one in a state whose only distributor blocks
     us. */
  if (u.pathname === '/data/gazetteer.json') {
    if (u.searchParams.get('gaz') === 'off') return send(404, 'no gazetteer', 'text/plain');
    return send(200, {
      attribution: 'Test fixture',
      fields: ['name', 'state', 'lat', 'lon'],
      items: [
        ['WYONG', 'NSW', -33.283, 151.425],
        ['GOSFORD', 'NSW', -33.427, 151.342],
        ['PENRITH', 'NSW', -33.751, 150.694],
        ['DUBBO', 'NSW', -32.243, 148.601],
        /* A NSW town deliberately absent from the outage rows, so a search
           for it exercises the "nothing listed" path rather than matching. */
        ['TAMWORTH', 'NSW', -31.092, 150.929],
        /* SA and NT: the only distributor in each blocks us. */
        ['PORT AUGUSTA', 'SA', -32.492, 137.766],
        ['KATHERINE', 'NT', -14.465, 132.263],
        /* Victoria: every distributor answers, so a miss here is a real "no". */
        ['BALLARAT CENTRAL', 'VIC', -37.562, 143.855],
        /* The same name in two states, which must not be resolved silently. */
        ['RICHMOND', 'VIC', -37.819, 145.000],
        ['RICHMOND', 'TAS', -42.736, 147.437],
        /* The three shapes an operator actually writes a town in: a
           comma-joined list, a "and surrounds" suffix, and a name the ABS
           disambiguates with a state the gazetteer already carries. */
        ['CEDAR BRUSH CREEK', 'NSW', -33.133, 151.183],
        ['RAVENSDALE', 'NSW', -33.183, 151.200],
        ['SHEPPARTON', 'VIC', -36.383, 145.400],
        ['CROMER', 'NSW', -33.733, 151.267]
      ]
    });
  }
  /* Flooded roads: the snapshot capture-roads.mjs writes, built from real
     road-authority records (test/fixtures/road-snapshot.json).
       roads=none    every source answered, nothing flooded
       roads=failed  Live Traffic NSW could not be read
       roads=off     the file is missing
     The WA report is re-dated to three hours ago, updated twenty minutes
     ago, so the "time since report" on screen can be checked. */
  /* The resilience lookup reads the real committed file: it is built
     once, from a fixed report, so it does not drift under the test. */
  if (u.pathname === '/data/adri.json') {
    if (u.searchParams.get('adri') === 'off') return send(404, 'not found', 'text/plain');
    return send(200, JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'data', 'adri.json'), 'utf8')));
  }
  /* Dam levels: a trim of a real capture, times moved to now (the capture
     half an hour ago, each reading as many days old as it was). */
  /* The scheduled web search's file for /suncorp: ?search=found serves two
     finds (one a duplicate of a feed item), anything else a 404 -- the
     state before the search has ever run. */
  if (u.pathname === '/api/data/news-search.json') {
    if (u.searchParams.get('search') !== 'found') return send(404, 'not found', 'text/plain');
    const now = Date.now(), H = 3600e3;
    return send(200, { capturedAt: now - 20 * 60000, keepHours: 72, articles: [
      { title: 'Suncorp names new chief executive of its consumer insurance arm', url: 'https://www.theguardian.com/business/suncorp-ceo',
        domain: 'theguardian.com', source: 'Guardian Australia', summary: 'Suncorp Group announced the appointment on Thursday.', pubMs: now - 8 * H, topic: 'suncorp' },
      { title: 'AAMI lifts car insurance premiums for Queensland drivers', url: 'https://example.test/aami-again',
        domain: 'example.test', source: 'Somewhere', summary: 'Duplicate of a feed headline.', pubMs: now - 3 * H, topic: 'suncorp' },
      { title: 'GIO customers wait months for flood repairs, ombudsman says', url: 'https://www.abc.net.au/news/2026-12-17/gio-flood-repairs/105',
        domain: 'abc.net.au', source: 'ABC News', summary: 'GIO, a Suncorp brand, faces complaints over repair delays.', pubMs: now - 20 * H, dateOnly: true, topic: 'suncorp' },
      { title: 'Youi expands home insurance in regional NSW', url: 'https://www.insurancebusinessmag.com/au/youi',
        domain: 'insurancebusinessmag.com', source: 'Insurance Business', summary: 'The insurer is adding cover in flood-prone towns.', pubMs: now - 20 * H, topic: 'insurance' }
    ] });
  }
  if (u.pathname === '/api/data/dams.json') {
    const sc = u.searchParams.get('dams');
    if (sc === 'off') return send(404, 'not found', 'text/plain');
    const snap = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'dams-snapshot.json'), 'utf8'));
    const shift = Date.now() - snap.capturedAt - 30 * 60000;
    snap.capturedAt += shift; snap.newestReading += shift; snap.medianReading += shift;
    snap.storages.forEach((x) => { x.at += shift; if (x.levelAt) x.levelAt += shift; });
    return send(200, snap);
  }
  if (u.pathname === '/data/road-flooding.json' || u.pathname === '/api/data/road-flooding.json') {
    const sc = u.searchParams.get('roads');
    if (sc === 'off') return send(404, 'not found', 'text/plain');
    const snap = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'road-snapshot.json'), 'utf8'));
    snap.capturedAt = Date.now() - 10 * 60000;
    const wa = snap.reports.find((r) => r.state === 'WA');
    if (wa) { wa.reportedAt = Date.now() - 3 * 3600e3; wa.updatedAt = Date.now() - 20 * 60000; }
    if (sc === 'none') { snap.reports = []; snap.counts = { closed: 0, restricted: 0, caution: 0, total: 0 }; snap.sources.forEach((x) => { if (x.ok) x.count = 0; }); }
    if (sc === 'failed') {
      snap.reports = snap.reports.filter((r) => r.state !== 'NSW');
      const n = snap.sources.find((x) => x.state === 'NSW'); n.ok = false; n.error = 'HTTP 503'; delete n.count;
      snap.counts = { closed: 0, restricted: 0, caution: 0, total: snap.reports.length };
      snap.reports.forEach((r) => { snap.counts[r.severity]++; });
    }
    return send(200, snap);
  }
  /* BOM river heights: the snapshot capture-rivers.mjs writes, built from
     real BOM files (test/fixtures/rivers-snapshot.json) and shifted so its
     readings are as recent now as they were when captured.
       rivers=quiet  nothing in flood, no warnings
       rivers=major  one gauge raised to major, to check the ordering
       rivers=off    the file is missing */
  if (u.pathname === '/data/rivers.json' || u.pathname === '/api/data/rivers.json') {
    const sc = u.searchParams.get('rivers');
    if (sc === 'off') return send(404, 'not found', 'text/plain');
    const snap = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'rivers-snapshot.json'), 'utf8'));
    const shift = Date.now() - snap.capturedAt - 10 * 60000;
    const move = (t) => (typeof t === 'number' ? t + shift : t);
    snap.capturedAt += shift;
    snap.warnings.forEach((w) => { w.issued = move(w.issued); w.expires = move(w.expires); });
    snap.products.forEach((pr) => { pr.issued = move(pr.issued); });
    snap.groups.forEach((g) => g.stations.forEach((st) => { st.time = move(st.time); }));
    if (sc === 'quiet') {
      snap.warnings = [];
      snap.groups.forEach((g) => g.stations.forEach((st) => { delete st.level; }));
      snap.counts.minor = snap.counts.moderate = snap.counts.major = 0;
    }
    if (sc === 'major') {
      const st = snap.groups.flatMap((g) => g.stations).find((x) => /Yarramalong/.test(x.name));
      st.level = 'major'; snap.counts.minor--; snap.counts.major++;
      /* Tummaville reported since its table: newer height, BOM's class. */
      const tum = snap.groups.flatMap((g) => g.stations).find((x) => /Tummaville/.test(x.name));
      tum.classAt = tum.time - 20 * 60000;
    }
    return send(200, snap);
  }
  if (u.pathname === '/api/ica') {
    return send(200, { ok: true, complete: true, fetchedAt: Date.now(), declarations: [
      { kind: 'catastrophe', code: 'CAT 261', name: 'Victoria Bushfire', pubMs: Date.now() - 3 * 3600e3, about: 'Impacting Victoria in January 2026.',
        url: 'https://insurancecouncil.com.au/news-hub/current-catastrophes/catastrophe-261-victoria-bushfires/' },
      { kind: 'event', code: 'SE 264', name: 'Queensland flooding', about: '', pubMs: Date.now() - 36 * 3600e3,
        url: 'https://insurancecouncil.com.au/resource/significant-events-declared-for-nt-and-queensland-floods/' }
    ] });
  }
  if (u.pathname === '/api/news') {
    /* ?news=suncorp: the reported miss. ABC's Suncorp story two days old,
       beside an ordinary story of the same age and a stadium that only
       shares the name. */
    /* ?news=insurance: the /suncorp view's cases -- inside and outside its
       48 hours, a peer insurer, a health insurer, a stadium, and news
       that is not about insurance at all. */
    if (u.searchParams.get('news') === 'insurance') {
      const H = 3600e3, now = Date.now();
      const a = (id, h, title, summary, source, domain) => ({ title, url: 'https://example.test/' + id, domain: domain || 'abc.net.au',
        source: source || 'ABC News', group: 'national', summary: summary || '', pubMs: now - h * H });
      return send(200, { build: 'test', feeds: [{ name: 'ABC News', ok: true }, { name: 'AFR', ok: true }], articles: [
        a('aami', 3, 'AAMI lifts car insurance premiums for Queensland drivers', 'The Suncorp-owned brand says repair costs are up.'),
        a('qbe', 5, 'QBE profit beats forecasts as catastrophe claims ease', 'The insurer said its Australian arm performed strongly.', 'AFR', 'afr.com'),
        a('hail', 6, 'Insurance claims climb past 10,000 after Brisbane hail storm', 'Insurers expect more claims as residents assess damage.'),
        a('medibank', 4, 'Medibank lifts private health insurance premiums', 'The health insurer will raise premiums from April.'),
        a('stadium', 2, 'Broncos thrash Titans at Suncorp Stadium', 'A big crowd watched the derby.'),
        a('other', 1, 'Council approves new library for Toowoomba', 'The library opens next year.'),
        a('suncorp30', 30, "Suncorp accused of 'making a mockery' of people's pain as profit culture exposed", 'A whistleblower says staff were rewarded for denying claims.'),
        a('suncorp60', 60, 'Suncorp shares fall after profit warning', 'Older than the window.')
      ] });
    }
    if (u.searchParams.get('news') === 'suncorp') {
      const H = 3600e3, now = Date.now();
      const a = (id, h, title, summary) => ({ title, url: 'https://www.abc.net.au/news/' + id, domain: 'abc.net.au', source: 'ABC News',
        group: 'national', summary: summary || '', pubMs: now - h * H });
      return send(200, { build: 'test', feeds: [{ name: 'ABC News', ok: true }], articles: [
        a('fresh', 1, 'Storms lash south-east Queensland as warnings issued', 'Severe thunderstorms brought hail and damaging winds.'),
        a('stadium', 2, 'Broncos thrash Titans at Suncorp Stadium', 'A big crowd watched the derby.'),
        a('suncorp', 48, "Suncorp accused of 'making a mockery' of people's pain as profit culture exposed", 'A whistleblower says staff were rewarded for denying claims.'),
        a('old', 48, 'Council approves new library for Toowoomba', 'The library opens next year.'),
        a('older', 9 * 24, 'Suncorp shares fall', 'Out of the window.')
      ] });
    }
    return send(200, { build: 'test', articles: [], feeds: [], warming: true });
  }
  if (u.pathname.startsWith('/api/incidents')) return send(200, { states: [], builtAt: Date.now() });
  if (u.pathname === '/api/gdelt') return send(200, { articles: [] });

  let p = path.join(ROOT, u.pathname === '/' ? 'index.html' : u.pathname);
  if (!p.startsWith(ROOT)) return send(403, 'no', 'text/plain');
  fs.readFile(p, (err, data) => {
    if (err) return send(404, 'not found', 'text/plain');
    const ext = path.extname(p);
    const type = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
      '.png': 'image/png', '.svg': 'image/svg+xml' }[ext] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type });
    res.end(data);
  });
});
server.listen(PORT, () => console.log('mock server on http://localhost:' + PORT + ' serving ' + ROOT));
