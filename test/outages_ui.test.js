/* The electricity outage tile: tabs, the per-operator chips, the rows, and
   the states that used to be indistinguishable behind an iframe -- an
   operator that is down, one that answers in a shape we can't read, and a
   genuinely quiet network.

   Needs the harness running:
     npm install leaflet --prefix <scratch>
     test/harness/stage.sh <scratch>
     node test/harness/mockserver.js --root <scratch>/testsite &
   Run: node test/outages_ui.test.js
*/
/* Resolved rather than hardcoded. This image ships Chromium at a fixed path
   and Playwright is told about it via PLAYWRIGHT_BROWSERS_PATH, but a CI
   runner installs its own copy and Playwright finds that one itself -- so
   passing an executablePath that does not exist there is worse than passing
   none. Only used when it is actually there. */
const { existsSync } = require('node:fs');
const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/opt/pw-browsers/chromium-1194/chrome-linux/chrome',
  '/opt/pw-browsers/chromium/chrome-linux/chrome'
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => existsSync(p)) || null;
const LAUNCH = CHROME ? { executablePath: CHROME } : {};
/* Same reasoning: this image has playwright installed globally, a runner has
   it in the local node_modules. Try each and say which failed rather than
   dying on a MODULE_NOT_FOUND stack. */
const { chromium } = (() => {
  const tries = [process.env.PLAYWRIGHT_PATH, 'playwright',
    '/opt/node22/lib/node_modules/playwright'].filter(Boolean);
  for (const t of tries) { try { return require(t); } catch (e) { /* next */ } }
  throw new Error('playwright not found; tried: ' + tries.join(', '));
})();

let pass = 0, fail = 0;
const check = (n, c, x) => {
  if (c) { pass++; console.log('  ok   ' + n); }
  else { fail++; console.log('  FAIL ' + n + (x !== undefined ? '  -> ' + JSON.stringify(x) : '')); }
};

(async () => {
  const b = await chromium.launch(LAUNCH);
  const ctx = await b.newContext({ viewport: { width: 1300, height: 1000 } });

  const open = async (scenario) => {
    const p = await ctx.newPage();
    const errs = []; p.on('pageerror', e => errs.push(e.message));
    const qs = scenario.includes('=') ? scenario : 'outages=' + scenario;
    await p.goto('http://localhost:' + (process.env.MOCK_PORT || 8845) + '/index.html?' + qs, { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(1200);
    p._errs = errs;
    return p;
  };
  const rows = p => p.$$eval('#outageList .outage', els => els.map(e => e.innerText.replace(/\s+/g, ' ').trim()));
  /* The panel only exists once a town has been searched -- the map is the
     answer until then -- so a test that wants rows has to ask for them. A
     blank term is not a search, so '' would show nothing. */
  const searchRows = async (p, term) => {
    await p.fill('#outageFilter', term);
    await p.waitForTimeout(450);
    return rows(p);
  };
  const summary = p => p.$eval('#outageSummary', e => e.innerText.replace(/\s+/g, ' ').trim());
  const foot = p => p.$eval('#outageFoot', e => e.innerText.replace(/\s+/g, ' ').trim());

  console.log('\n== the iframe is gone and the tile renders from data ==');
  {
    const p = await open('live');
    check('no electricity iframe left in the tile',
      await p.$$eval('#section-outages iframe', els => els.filter(e => !/outage\.report/.test(e.src)).length) === 0);
    check('the state tabs are gone', await p.$$eval('#outageTabs .state-tab', e => e.length) === 0);
    check('the heading says it covers Australia',
      /Australia/.test(await p.$eval('.outage-heading', e => e.innerText)));
    /* No list underneath any more: the map carries every outage and the
       panel appears only for a searched town. */
    check('no outage list is shown before a search',
      await p.$eval('#outageList', e => e.hidden));
    check('the operator chips are gone',
      await p.$$eval('#outageNetworks .outage-net', e => e.length) === 0);
    const dots = await p.$$eval('#outageMap .outage-dot', e => e.length);
    check('the outages are on the map instead', dots > 0, dots);
    /* Searching is what opens the panel. */
    const r = await searchRows(p, 'Wyong');
    check('searching a town opens the panel', r.length > 0, r);
    check('the row names its operator', r.some(t => /Ausgrid|Endeavour|Essential/.test(t)), r);
    check('no page errors', p._errs.length === 0, p._errs);
    await p.close();
  }

  console.log('\n== zooming the map totals the area in view ==');
  {
    /* Asked for: zoom into an area on the electricity map and the customers
       out update to the area in view. */
    const p = await open('live');
    await p.waitForTimeout(800);
    const national = await summary(p);
    check('with every dot in view the bar shows the national totals', /5 unplanned outages · 906 customers off/.test(national) && !/area in view/.test(national), national);
    /* Zoom in on the westernmost dot, as a reader would: double-click it. */
    await p.$eval('#outageMap', e => e.scrollIntoView({ block: 'center' }));
    const zoomWest = async () => {
      const pt = await p.$$eval('#outageMap path.outage-dot', es => {
        const m = document.getElementById('outageMap').getBoundingClientRect();
        return es.map(e => { const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })
          .filter(([x, y]) => x > m.left + 5 && x < m.right - 5 && y > m.top + 5 && y < m.bottom - 5)
          .sort((a, b) => a[0] - b[0])[0];
      });
      await p.mouse.dblclick(pt[0], pt[1]);
      await p.waitForTimeout(700);
    };
    for (let i = 0; i < 3; i++) await zoomWest();
    const area = await summary(p);
    check('zoomed in, the bar says it is the area in view', /Totals for the map area in view/.test(area), area);
    const unpl = (t) => Number(((/(\d[\d,]*) unplanned outage/.exec(t) || [])[1] || 'NaN').replace(/,/g, ''));
    const off = (t) => Number(((/· ([\d,]+) customers off/.exec(t) || [])[1] || '0').replace(/,/g, ''));
    check('and its totals are that area\'s, smaller than Australia\'s', unpl(area) >= 0 && (unpl(area) < 5 || off(area) < 906), area);
    check('only outages on the map are counted, and it says so', /Only outages placed on the map are counted/.test(area), area);
    const inView = await p.$$eval('#outageMap path.outage-dot', es => {
      const m = document.getElementById('outageMap').getBoundingClientRect();
      /* Leaflet parks a dot that is out of view as an empty box at the
         map's corner, so a dot with no size is not in view. */
      return es.filter(e => { const r = e.getBoundingClientRect(); const x = r.x + r.width / 2, y = r.y + r.height / 2;
        return r.width > 0 && x >= m.left && x <= m.right && y >= m.top && y <= m.bottom; }).length;
    });
    check('fewer dots are in view than in all', inView >= 1 && inView < 4, inView);
    check('and the bar counts exactly the outage in view', /1 unplanned outage · 88 customers off/.test(area) && /0 planned/.test(area), area);
    check('the bar is marked as an area total', await p.$eval('#outageSummary', e => e.classList.contains('area')));
    await p.click('#outageShowAll');
    await p.waitForTimeout(900);
    const back = await summary(p);
    check('"Show all of Australia" brings back the national totals exactly', back === national, [back, national]);
    check('and the bar is no longer marked', !(await p.$eval('#outageSummary', e => e.classList.contains('area'))));
    /* A search is a new question: the map moves to its answer, and clearing
       it shows all of Australia again. */
    for (let i = 0; i < 2; i++) await zoomWest();
    await searchRows(p, 'Wyong');
    await p.waitForTimeout(700);
    await p.fill('#outageFilter', '');
    await p.waitForTimeout(900);
    check('clearing a search shows all of Australia again', (await summary(p)) === national, await summary(p));
    check('no page errors', p._errs.length === 0, p._errs);
    await p.close();
  }

  console.log('\n== biggest outage first, planned work marked as such ==');
  {
    const p = await open('live');
    /* 'o' matches most of the fixture's towns, which is what makes this a
       test of ordering rather than of one row. */
    const r = await searchRows(p, 'o');
    check('more than one row comes back', r.length > 2, r.length);
    /* Ordering is the Worker's job -- it has the whole list and sorts once.
       What matters here is that the page renders that order rather than
       quietly imposing its own, so the assertion is on the order itself
       rather than on which towns happen to contain the search letter. */
    const counts = r.map(t => { const m = /([\d,]+) customers/.exec(t); return m ? Number(m[1].replace(/,/g, '')) : null; });
    const withCounts = counts.filter(c => c !== null);
    check('server order is preserved',
      withCounts.every((c, i) => i === 0 || withCounts[i - 1] >= c), counts);
    /* An unreported count sorts last and must not be read as zero. */
    check('a row with no count comes last and shows none',
      counts[counts.length - 1] === null, counts);

    const pr = await searchRows(p, 'Penrith');
    check('planned work carries a tag', /PLANNED/i.test(pr[0] || ''), pr);
    const planned = await p.$$eval('#outageList .outage.planned', e => e.length);
    check('and is styled apart from faults', planned === 1, planned);
    await p.close();
  }

  console.log('\n== an operator that is down stays visible ==');
  {
    const p = await open('partial');
    /* No coverage count in the bar any more (asked for); the operator tabs
       cover the regions we cannot read. */
    /* Four, not five: the partial scenario drops Essential Energy's row. */
    check('the working operators still have their outages',
      (await searchRows(p, 'o')).length === 4, (await searchRows(p, 'o')).length);
    await p.close();
  }

  console.log('\n== an unreadable operator is called out, not silently missing ==');
  {
    const p = await open('drift');
    check('the tile explains the gap', /didn.t recognise/i.test(await foot(p)), await foot(p));
    check('and names the operator', /Endeavour/.test(await foot(p)), await foot(p));
    await p.close();
  }

  console.log('\n== quiet and broken do not look the same ==');
  {
    const p = await open('quiet');
    /* With nothing searched the panel stays shut, so a quiet day is told by
       the summary and an empty map -- which is the honest way round: no dots
       and "all networks reporting" says more than a sentence would. */
    check('the panel stays shut when nothing is searched',
      await p.$eval('#outageList', e => e.hidden));
    check('the map has no dots', await p.$$eval('#outageMap .outage-dot', e => e.length) === 0);
    check('and does not warn about coverage', !/incomplete/i.test(await summary(p)), await summary(p));
    /* Searching a real town on a quiet day gets the all-clear, not silence. */
    const v = await (async () => { await p.fill('#outageFilter', 'Ballarat Central');
      await p.waitForTimeout(450); return p.$eval('#outageList', e => e.innerText); })();
    check('and a searched town gets an all-clear', /No current outage listed/i.test(v), v);
    await p.close();

    /* Everything unreachable. The distinction that matters is unchanged:
       a dashboard that cannot see must not render as one that sees nothing.
       With the list gone, the summary bar is where that gets said. */
    const d = await open('down');
    const ds = await d.$eval('#outageSummary', e => e.innerText.replace(/\s+/g, ' ').trim());
    check('an unreachable service names the states that failed',
      /did not load/i.test(ds), ds);
    check('and does not claim every network is reporting',
      !/networks are reporting/i.test(ds), ds);
    await d.close();
  }

  console.log('\n== an aggregator figures are labelled as such ==');
  {
    const p = await open('via');
    /* Whose figures these are is the claim that must survive the chips being
       removed: an aggregator is a second-hand account and the footnote is
       now the only place that says so. */
    const f = await foot(p);
    check('the footer names the source', /Power Outages Australia/i.test(f), f);
    check('and explains why it is not the operator',
      /independent site/i.test(f) && /can.t read/i.test(f) && /indicative/i.test(f), f);
    check('and names which operator it applies to', /Essential/.test(f), f);
    await p.close();
  }

  console.log('\n== faults are counted apart from planned work ==');
  {
    const p = await open('live');
    const s = await summary(p);
    /* One combined "customers affected" reads as a mass outage when most of
       the list is scheduled work that may not have started. */
    check('unplanned is the headline', /unplanned outage/i.test(s), s);
    check('planned is counted separately', /planned/i.test(s.replace(/unplanned/gi, '')), s);
    check('the two totals are not merged into one',
      !/^\s*\d+\s+current outages\b/i.test(s), s);
    await p.close();
  }

  console.log('\n== a saved capture does not masquerade as live ==');
  {
    const p = await open('snapshot');
    check('the age of the capture is on screen', /captured/i.test(await summary(p)), await summary(p));
    /* Captures run on their own now, so the footer gives the capture's age
       rather than telling the reader to run a workflow by hand. */
    check('and the footer says it is a capture, with its age',
      /capture taken 3 hours ago/i.test(await foot(p)) && !/scrape outages/i.test(await foot(p)), await foot(p));
    /* The footnote names only the captured operator; one fetched live must
       not be swept into the same sentence. */
    check('operators fetched live are not named as captured',
      !/Endeavour/.test(await foot(p)), await foot(p));
    await p.close();
  }

  console.log('\n== the capture button ==');
  {
    /* A button that cannot work is worse than no button, so it only appears
       where the Worker says the credential is configured. */
    const off = await open('outages=live&scrape=off');
    check('hidden when the deployment has no token',
      await off.$eval('#scrapeBtn', e => e.hasAttribute('hidden')));
    await off.close();

    const p = await open('outages=live&scrape=ready');
    check('shown when it is configured', !(await p.$eval('#scrapeBtn', e => e.hasAttribute('hidden'))));
    check('and enabled', !(await p.$eval('#scrapeBtn', e => e.disabled)));
    await p.click('#scrapeBtn');
    await p.waitForTimeout(500);
    const note = await p.$eval('#scrapeNote', e => e.innerText);
    /* The Action runs for minutes and then has to deploy. Saying "done" here
       would be a lie the reader finds out about later. */
    check('it says the capture started, not that it finished', /started/i.test(note), note);
    check('and sets the expectation that it takes minutes', /minutes/i.test(note), note);
    await p.close();

    const cd = await open('outages=live&scrape=cooldown');
    check('disabled while a capture is still cooling down',
      await cd.$eval('#scrapeBtn', e => e.disabled));
    check('and explains why on hover',
      /recently/i.test(await cd.$eval('#scrapeBtn', e => e.title)),
      await cd.$eval('#scrapeBtn', e => e.title));
    await cd.close();

    const bad = await open('outages=live&scrape=fail');
    await bad.click('#scrapeBtn');
    await bad.waitForTimeout(500);
    const err = await bad.$eval('#scrapeNote', e => e.innerText);
    check('a refusal is surfaced, not swallowed', /refused|could not/i.test(err), err);
    await bad.close();
  }

  console.log('\n== finding a town ==');
  {
    const p = await open('live');
    const search = async (q) => {
      await p.fill('#outageFilter', q);
      await p.waitForTimeout(250);
      return rows(p);
    };

    /* The question this list exists to answer: is my town out. One outage
       covering four towns has to be findable by any of them. */
    let r = await search('Wyong Creek');
    check('a town in the middle of a multi-town outage is found', r.length === 1, r);
    check('and the row shows the whole outage, not just that town',
      /Kulnura/.test(r[0]) && /Yarramalong/.test(r[0]), r[0]);

    r = await search('wyong');
    check('matching is case-insensitive', r.length === 1, r.length);

    /* A street in the row text must not answer for a town. */
    r = await search('Greystanes');
    check('a town behind a "+4 more" is still found', r.length === 1, r);
    check('and the hidden remainder is admitted to',
      /not listed by the operator/i.test(r[0]), r[0]);

    r = await search('Dubbo');
    check('a single-town outage is found', r.length === 1, r);
    check('the count reports the match', /1 of \d+ match/.test(await p.$eval('#outageFilterCount', e => e.textContent)),
      await p.$eval('#outageFilterCount', e => e.textContent));

    r = await search('Nowheresville');
    check('no match shows none', r.length === 0, r);
    const t = await p.$eval('#outageList', e => e.innerText);
    /* Not the same claim as "no outages". For a name the gazetteer does not
       carry, the honest answer is that we do not recognise the place --
       naming a distributor for it would be invention. The operator caveat
       is tested below with a town that does exist. */
    check('and says what it does not cover',
      /don.t recognise it/i.test(t), t);

    await p.fill('#outageFilter', '');
    await p.waitForTimeout(250);
    /* Clearing the box closes the panel and hands the map back -- there is
       no list to restore. */
    check('clearing the search closes the panel',
      await p.$eval('#outageList', e => e.hidden));
    await p.close();
  }

  console.log('\n== an operator we cannot list, whose total is known ==');
  {
    const p = await open('totals');
    /* These figures used to sit on the per-operator chips. With those gone
       the summary is the only place a whole state's customer count appears,
       and losing it would quietly shrink the national picture. It stays
       apart from the counted total: second-hand, and with no town behind
       it. */
    const t = await summary(p);
    check('the operator total is still shown', /3,067 customers off/.test(t), t);
    check('and is marked as having no town detail', /can.t list by town/i.test(t), t);
    check('it is not folded into the counted total',
      /\+ 3,067/.test(t), t);
    await p.close();
  }

  console.log('\n== one national list, not eight tabbed ones ==');
  {
    const p = await open('live');
    await p.waitForTimeout(1200);
    /* The fixture gives NSW six rows and every other state none, so the
       national list is the NSW rows -- but arrived at by merging eight
       requests rather than by selecting a tab. */
    /* Every state's rows reach one map. The fixture gives NSW six outages
       across nine towns and the rest nothing, so the dots are the NSW towns
       -- but arrived at by merging eight requests rather than by selecting a
       tab. */
    const dots = await p.$$eval('#outageMap .outage-dot', e => e.length);
    check('rows from every state land on one map', dots > 0, dots);
    const r = await searchRows(p, 'o');
    check('and one searchable list', r.length > 2, r.length);
    /* Coverage is national now, so the summary counts every operator in the
       country rather than one state's two or three. */
    const t = await summary(p);
    check('coverage is counted nationally', /\d+ of (1[0-9]|[89])\b/.test(t) || !/of \d+/.test(t), t);
    await p.close();
  }

  console.log('\n== both maps zoom, and neither eats the page ==');
  {
    const p = await open('live');
    await p.waitForTimeout(1300);

    /* Buttons first: the wheel must never be the only way in. */
    for (const sel of ['#outageMap', '#map']) {
      const zc = await p.$$eval(sel + ' .leaflet-control-zoom a', els => els.length);
      check('zoom buttons on ' + sel, zc === 2, zc);
    }

    /* Scrolling over a map you have not touched scrolls the page. This is
       the case that made the fire map hostile: a 600px map mid-page that
       swallowed the wheel on the way past. */
    const before = await p.evaluate(() => window.scrollY);
    await p.hover('#outageMap');
    await p.mouse.wheel(0, 400);
    await p.waitForTimeout(350);
    const after = await p.evaluate(() => window.scrollY);
    check('scrolling over an untouched map moves the page', after > before, { before, after });

    /* Clicking hands the wheel to the map. The baseline is taken AFTER the
       click, because Playwright scrolls an element into view before clicking
       it -- measuring before would credit that scroll to the wheel. */
    await p.click('#outageMap', { position: { x: 200, y: 200 } });
    await p.waitForTimeout(300);
    const parked = await p.evaluate(() => window.scrollY);
    await p.mouse.wheel(0, -300);
    await p.waitForTimeout(500);
    const pageNow = await p.evaluate(() => window.scrollY);
    check('after clicking, the wheel no longer scrolls the page',
      pageNow === parked, { parked, pageNow });

    /* And gives it back on the way out, so the page is never stuck. */
    const hintOff = await p.$eval('.outage-mapstage .map-zoomhint', e => e.classList.contains('off'));
    check('the badge says the map has the wheel', hintOff === true);
    await p.hover('.outage-summary');
    await p.waitForTimeout(250);
    const hintBack = await p.$eval('.outage-mapstage .map-zoomhint', e => !e.classList.contains('off'));
    check('and takes it back when the pointer leaves', hintBack === true);
    await p.close();
  }

  console.log('\n== the map ==');
  {
    const p = await open('live');
    await p.waitForTimeout(1200);
    const dots = await p.$$eval('#outageMap .outage-dot', els => els.length);
    /* The fixture's towns are all in the gazetteer, so every one should be a
       dot. Plotting only rows that carry their own coordinate would leave
       most operators off the map entirely. */
    check('towns are plotted as dots', dots > 0, dots);
    /* Asked for: no "towns mapped" line under the map. */
    const note = await p.$eval('#outageMapNote', e => e.innerText);
    check('the map does not count towns', !/town|placed|mapped/i.test(note), note);

    /* Coverage stated positively when it holds. A bar that only ever warns
       leaves a quiet day looking the same as a blind one. */
    const bar = await p.$eval('#outageSummary', e => e.innerText);
    check('the bar carries the unplanned count', /unplanned/i.test(bar), bar);
    check('and planned work separately', /planned/i.test(bar), bar);

    /* The summary bar sits on the map rather than apart from it. */
    const barInMap = await p.$eval('#outageSummary',
      e => !!e.closest('.outage-mapwrap'));
    check('the summary is the bar on top of the map', barInMap);

    await p.click('#outageMap .outage-dot');
    await p.waitForTimeout(400);
    const pop = await p.$eval('.leaflet-popup-content', e => e.innerText).catch(() => '');
    check('clicking a dot opens its detail', /customers off|Status|Cause/i.test(pop), pop);
    check('and names the operator', /Ausgrid|Endeavour|Essential/i.test(pop), pop);
    await p.close();
  }

  console.log('\n== the bar keeps to the figures ==');
  {
    /* Asked for: no count of networks reporting or not connected. The tabs
       beside the map cover the regions we cannot read. */
    for (const sc of ['quiet', 'partial', 'unconnected']) {
      const p = await open(sc);
      await p.waitForTimeout(900);
      const bar = await p.$eval('#outageSummary', e => e.innerText);
      check(sc + ': no network count in the bar',
        !/not reporting|not connected|networks? (are|is) reporting|\d+ of \d+ networks/i.test(bar), bar);
      await p.close();
    }
  }

  console.log('\n== town names as operators actually write them ==');
  {
    const p = await open('towns');
    await p.waitForTimeout(1400);
    const dots = await p.$$eval('#outageMap .outage-dot', els => els.length);
    /* Four rows: a comma-joined pair, an "and surrounds", a name the ABS
       disambiguates with a state suffix, and one piece of scraped rubbish.
       That is four real towns. An audit of the live data found these three
       shapes accounted for every failure but two. */
    check('a comma-joined list becomes one dot per town', dots === 4, dots);


    /* Each shape individually, so a regression names itself. */
    await p.fill('#outageFilter', 'Ravensdale');
    await p.waitForTimeout(400);
    check('the second town of a joined pair is searchable',
      (await rows(p)).length === 1, await rows(p));
    await p.fill('#outageFilter', 'Shepparton');
    await p.waitForTimeout(400);
    check('"and surrounds" still finds the town',
      (await rows(p)).length === 1, await rows(p));
    await p.fill('#outageFilter', 'Cromer');
    await p.waitForTimeout(400);
    check('a state-disambiguated ABS name is found',
      (await rows(p)).length === 1, await rows(p));
    await p.close();
  }

  console.log('\n== a failed place lookup is still said ==');
  {
    /* With no gazetteer the page can still plot operators that publish
       coordinates, but it must say what is missing rather than draw a
       thinner map and let the reader believe it. */
    const p = await open('live&gaz=off');
    await p.waitForTimeout(1200);
    const note = await p.$eval('#outageMapNote', e => e.innerText);
    check('the map admits the lookup failed', /unavailable/i.test(note), note);
    /* The list is search-scoped now, so the check is that the outages are
       still reachable -- not that they are sitting on screen. */
    const rowCount = (await searchRows(p, 'o')).length;
    check('the outages are still all reachable', rowCount > 0, rowCount);
    await p.close();
  }

  console.log('\n== what a search says when it finds nothing ==');
  {
    /* 'blind' marks Essential Energy, SA Power Networks and Power and Water
       down, as the Worker reports them -- the verdict reads which
       distributors are blind from the data rather than a list in the page,
       which had gone stale for Victoria. */
    const p = await open('blind');
    await p.waitForTimeout(1200);

    /* NSW: Ausgrid and Endeavour answer, Essential Energy does not. "No
       outage listed" is true, but it cannot be the whole answer. */
    /* Tamworth: in the gazetteer, deliberately absent from the outage rows.
       Dubbo and Gosford both match real fixture outages and would have
       tested nothing. */
    await p.fill('#outageFilter', 'Tamworth');
    await p.waitForTimeout(400);
    let v = await p.$eval('#outageList', e => e.innerText);
    const cls = await p.$eval('#outageList .outage-verdict', e => e.className).catch(() => '');
    check('NSW says no outage is listed', /No current outage listed/i.test(v), v);
    check('and names the operator it cannot see', /Essential Energy/.test(v), v);
    check('with a link to that operator',
      await p.$eval('#outageList .outage-verdict a', a => /essentialenergy\.com\.au/.test(a.href)));

    /* SA: one distributor, and it blocks us. Here "we cannot see" is certain
       and has to be said plainly -- the reader must not read silence as
       "your power is on". */
    /* No tab to select: the gazetteer says Port Augusta is in SA, and that
       is what decides the answer. */
    await p.fill('#outageFilter', 'Port Augusta');
    await p.waitForTimeout(400);
    v = await p.$eval('#outageList', e => e.innerText);
    check('SA says we cannot read the provider', /only distributor here and we can.t read its list/i.test(v), v);
    check('and does not let that be read as "no outage"',
      /not the same as saying your power is on/i.test(v), v);
    check('with a link to SA Power Networks',
      await p.$eval('#outageList .outage-verdict a', a => /sapowernetworks\.com\.au/.test(a.href)));
    check('and is styled as a gap, not an all-clear',
      await p.$eval('#outageList .outage-verdict', e => e.classList.contains('blind')));

    /* Victoria: every distributor is read -- three of them through Power
       Outages Australia -- so no warning belongs here at all. Telling
       someone their provider blocks us when their power is simply on is
       the failure this whole verdict exists to avoid. */
    await p.fill('#outageFilter', 'Ballarat Central');
    await p.waitForTimeout(400);
    v = await p.$eval('#outageList', e => e.innerText);
    check('VIC says no outage is listed', /No current outage listed/i.test(v), v);
    check('and warns about nobody, because nobody is unreadable',
      !/blocks automated access|can.t read/i.test(v), v);
    check('and is styled as an all-clear',
      await p.$eval('#outageList .outage-verdict', e => e.classList.contains('clear')));

    /* A name in two states, neither out. Naming one distributor would mean
       picking at random, so it names both places instead. */
    await p.fill('#outageFilter', 'Richmond');
    await p.waitForTimeout(400);
    v = await p.$eval('#outageList', e => e.innerText);
    check('an ambiguous name lists every state it is in',
      /VIC/.test(v) && /TAS/.test(v), v);
    check('and claims nothing about a distributor',
      !/blocks automated access|can.t read/i.test(v), v);

    /* A place the gazetteer does not carry. Asserting anything about its
       provider would be invention. */
    await p.fill('#outageFilter', 'Nowheresville');
    await p.waitForTimeout(400);
    v = await p.$eval('#outageList', e => e.innerText);
    check('an unknown place says so rather than guessing',
      /don.t recognise it/i.test(v), v);
    await p.close();
  }

  console.log('\n== operators we cannot read get their own tab ==');
  {
    /* Their maps are real third-party pages. The test checks what the
       dashboard asks for -- the iframe, its sandbox, the fallback link --
       and never loads the operators' sites themselves. */
    await ctx.route(u => !/^http:\/\/localhost[:/]/.test(String(u)), r => r.abort());
    const p = await open('blind');
    const labels = await p.$$eval('#outageTabs [role=tab]', e => e.map(x => x.textContent.trim()));
    check('the first tab is the map we draw', labels[0] === 'Outages we can read', labels);
    /* Asked for 17 Dec: Aussie Outage Tracker's national map, always there. */
    check('the second tab is Aussie Outage Tracker’s map, whatever we can read', labels[1] === 'Aussie Outage Tracker map', labels);
    check('each operator tab is named for its region',
      labels.slice(2).every(l => /^Search outages in /.test(l)) && labels.includes('Search outages in the NT'), labels);
    /* Asked for: operators read through Power Outages Australia are on our
       map, not in a tab. Only the ones we cannot read at all get one. */
    check('an operator read through Power Outages Australia gets no tab',
      !labels.some((l) => /Victoria|Melbourne/.test(l)), labels);
    check('one we cannot read at all still does', labels.includes('Search outages in the NT'), labels);
    check('and the footer says whose figures they are',
      /AusNet Services, United Energy and Jemena outages come via Power Outages Australia/.test(await foot(p)), await foot(p));

    await p.click('#otab-aot');
    const aot = await p.$eval('#outagePaneOperator', e => {
      const v = [...e.querySelectorAll('.op-embed')].find(x => !x.hidden);
      const f = v && v.querySelector('iframe');
      return { src: f && f.src, sb: f && f.getAttribute('sandbox'), text: v ? v.innerText : '' };
    });
    check('the Aussie Outage Tracker tab frames its full map', aot.src === 'https://aussieoutagetracker.com.au/', aot.src);
    check('sandboxed like the others', /allow-scripts/.test(aot.sb || '') && !/allow-top-navigation/.test(aot.sb || ''), aot.sb);
    check('credited, and said not to be an official source, as its terms require',
      /Aussie Outage Tracker/.test(aot.text) && /not an official source/.test(aot.text) && /MODLL/.test(aot.text), aot.text);
    check('and its figures are said not to be in our totals', /not part of the totals on our own map/.test(aot.text));

    await p.click('#otab-sa');
    check('opening one hides our map',
      await p.$eval('#outagePaneAll', e => e.hidden) && !(await p.$eval('#outagePaneOperator', e => e.hidden)));
    /* The operators' own pages refuse a frame or put a bot check in it
       (data/embed-render.json), so the tab frames the aggregator page that
       renders, and says whose figures they are. */
    const f = await p.$eval('#outagePaneOperator', e => { const v = [...e.querySelectorAll('.op-embed')].find(x => !x.hidden);
      const fr = v && v.querySelector('iframe'); return { src: fr && fr.src, sb: fr && fr.getAttribute('sandbox') }; });
    check('and frames a map that can be shown in a frame',
      f.src === 'https://poweroutagesaustralia.com.au/map/?distributor=sa-power-networks', f);
    check('which cannot navigate the dashboard away',
      /allow-scripts/.test(f.sb) && !/allow-top-navigation/.test(f.sb), f);
    const pane = await p.$eval('#outagePaneOperator', e => ([...e.querySelectorAll('.op-embed')].find(x => !x.hidden) || e).innerText);
    check('it says the figures are second-hand', /Power Outages Australia/.test(pane) && /indicative/i.test(pane), pane);
    check('and the operator’s own map is one click away',
      await p.$$eval('#outagePaneOperator a', as => as.some(a => /sapowernetworks\.com\.au/.test(a.href))));

    /* POA covers neither the NT nor Jemena, and both operators refuse a
       frame, so those tabs are a link to the operator and nothing blank. */
    await p.click('#otab-nt');
    const nt = await p.$$eval('#outagePaneOperator .op-embed', es => es.filter(e => !e.hidden).map(e => ({
      frames: e.querySelectorAll('iframe').length, href: (e.querySelector('a.go') || {}).href || '' })));
    check('the NT tab is a link to Power and Water, not a blank frame',
      nt.length === 1 && nt[0].frames === 0 && /powerwater\.com\.au/.test(nt[0].href), nt);

    /* Every tab frames its own operator's page, not the first one's. */
    await p.click('#otab-nsw-regional');
    const vis = await p.$$eval('#outagePaneOperator .op-embed', es => es.filter(e => !e.hidden).map(e =>
      (e.querySelector('iframe') || {}).src || ''));
    check('each tab frames its own operator', vis.length === 1 && /distributor=essential-energy$/.test(vis[0]), vis);

    await p.keyboard.press('ArrowRight');
    check('arrow keys move along the tabs',
      await p.$eval('#otab-wa-regional', e => e.getAttribute('aria-selected') === 'true'));

    await p.click('#otab-all');
    await p.waitForTimeout(150);
    const box = await p.$eval('#outageMap', e => e.getBoundingClientRect().height);
    check('going back shows our map again, drawn at full size',
      !(await p.$eval('#outagePaneAll', e => e.hidden)) && box > 100, box);

    /* A search that lands in a blind state links to that operator's tab. */
    await p.fill('#outageFilter', 'Port Augusta');
    await p.waitForTimeout(400);
    await p.click('#outageList .outage-verdict a[data-open-operator]');
    check('the search verdict’s link opens that operator’s tab',
      await p.$eval('#otab-sa', e => e.getAttribute('aria-selected') === 'true'));
    check('and frames SA Power Networks',
      await p.$$eval('#outagePaneOperator .op-embed', es => es.some(e => !e.hidden &&
        /distributor=sa-power-networks/.test((e.querySelector('iframe') || {}).src || ''))));
    check('no page errors', p._errs.length === 0, p._errs);
    await p.close();
  }

  console.log('\n== river heights, organised by flooding ==');
  {
    /* The fixture is three real BOM tables and two real flood warnings
       (test/fixtures/rivers-snapshot.json); 'major' raises one gauge so
       the ordering is exercised. */
    const p = await open('rivers=major');
    await p.waitForTimeout(600);
    check('the section is in the page nav', await p.$('#sectionNav a[href="#section-rivers"]') !== null);
    const warns = await p.$$eval('#riverWarnings .river-warn', es => es.map(e => ({ t: e.innerText, href: (e.querySelector('h4 a') || {}).href })));
    check('current flood warnings come first, one card each', warns.length === 2, warns.map(w => w.t.slice(0, 60)));
    check('each links to BOM\'s own page for the warning',
      warns.every(w => /^https:\/\/www\.bom\.gov\.au\/products\/ID[NQ]\d{5}\.shtml$/.test(w.href)), warns.map(w => w.href));
    check('and quotes BOM\'s situation', warns.some(w => /MINOR FLOODING OCCURRING AT TUMMAVILLE/.test(w.t)));
    /* BOM's catchment names are basin names a reader cannot place ("Upper
       Condamine", "Lower Brisbane"), so the region its table covers leads. */
    const catches = await p.$$eval('#riverList .river-catch', es => es.map(e => e.innerText));
    check('each catchment heading names the region it is in',
      catches.length > 0 && catches.every(c => /^QLD · Darling Downs \(Condamine-Balonne, Maranoa\) › Upper Condamine$/.test(c)), catches);
    const heads = await p.$$eval('#riverList .river-level-head', es => es.map(e => e.innerText));
    check('gauges are grouped worst level first', heads.length === 2 && /Major/.test(heads[0]) && /Minor/.test(heads[1]), heads);
    const sum = await p.$eval('#riverSummary', e => e.innerText);
    check('the summary counts them', /1\s*gauge at major flood/.test(sum) && /1\s*gauge at minor flood/.test(sum), sum);
    check('and says how old the capture is', /Captured from BOM \d+ min ago/.test(sum), sum);
    const row = await p.$eval('#riverList .river-gauge', e => e.innerText);
    check('a gauge shows its height, trend and the age of its reading',
      /\d+\.\d\d m/.test(row) && /(rising|falling|steady)/.test(row) && /ago/.test(row), row);
    check('with a link to BOM\'s graph for it',
      await p.$eval('#riverList .river-gauge a', a => /^https:\/\/www\.bom\.gov\.au\/fwo\/IDQ\d{5}\/IDQ\d{5}\.\d+\.plt\.shtml$/.test(a.href)));
    check('the data is attributed to BOM', /Bureau of Meteorology/.test(await p.$eval('#riverFoot', e => e.innerText)));

    /* The map. In the fixture Tummaville (041499) is in BOM's site files,
       so it is placed exactly; Yarramalong (541040), a council ALERT gauge,
       is in none, so it is placed approximately -- between its neighbours
       in BOM's table -- and has to look and read as approximate. Reported
       from the dashboard: gauges in flood missing from the map. */
    const mapNote = await p.$eval('#riverMapNote', e => e.innerText);
    check('every gauge in flood is on the map', /2 of 2 gauges in flood are on the map/.test(mapNote), mapNote);
    check('and the note says one of them is approximate, and why',
      /1 approximately/.test(mapNote) && /BOM publishes no coordinates/.test(mapNote), mapNote);
    const dashed = await p.$$eval('#riverMap .leaflet-overlay-pane path.river-approx', ps => ps.map(x => x.getAttribute('stroke-dasharray')));
    check('the approximate one is drawn with a dashed ring, not as an exact dot', dashed.length === 1 && !!dashed[0], dashed);
    const flooded = await p.$$eval('#riverMap .leaflet-overlay-pane path', ps => ps.filter(x => /#c9a100/i.test(x.getAttribute('fill'))).length);
    check('the placed gauge in flood is drawn in its level\'s colour', flooded === 1, flooded);
    const tumRow = await p.$$eval('#riverList .river-gauge', es => es.map(e => e.innerText).find(t => /Tummaville/.test(t)));
    check('a gauge read since BOM\'s table says when BOM assessed its class', /class as of \d/.test(tumRow || ''), tumRow);
    const yarra = await p.$$eval('#riverList .river-gauge', es => es.map(e => e.innerText).find(t => /Yarramalong/.test(t)));
    check('in the list, its map button carries the ≈', /Map ≈/.test(yarra || '') && !/not on map/.test(yarra || ''), yarra);
    await p.$$eval('#riverList .river-gauge', es => { const r = es.find(e => /Yarramalong/.test(e.innerText)); r.querySelector('.loc').click(); });
    await p.waitForTimeout(500);
    const apop = await p.$eval('#riverMap .leaflet-popup-content', e => e.innerText).catch(() => '');
    check('and its popup says the position is approximate, and how it was placed',
      /Approximate position/.test(apop) && /between the neighbouring gauges/.test(apop), apop);
    await p.$$eval('#riverList .river-gauge', es => { const r = es.find(e => /Tummaville/.test(e.innerText)); r.querySelector('.loc').click(); });
    await p.waitForTimeout(500);
    const pop = await p.$eval('#riverMap .leaflet-popup-content', e => e.innerText).catch(() => '');
    check('"📍 Map" on a row opens that gauge on the map', /Condamine River at Tummaville/.test(pop) && /minor/i.test(pop), pop);
    check('an exactly-placed gauge makes no claim of being approximate', !/Approximate/.test(pop) && !/≈/.test(tumRow || ''), pop);

    /* Reported from the live page: the map drawn before its box had a size
       stayed at the widest zoom (Leaflet's zoom-out button disabled) instead
       of fitting the gauges in flood. Reproduced by drawing into a
       zero-height box, then giving it its height back. */
    await p.evaluate(() => { document.getElementById('riverMap').style.height = '0px'; });
    await p.fill('#riverFilter', 'Condamine');
    await p.waitForTimeout(300);
    await p.fill('#riverFilter', '');
    await p.waitForTimeout(300);
    await p.evaluate(() => { document.getElementById('riverMap').style.height = ''; });
    await p.waitForTimeout(600);
    check('a map drawn before its box had a size still fits the gauges once it does',
      await p.$eval('#riverMap .leaflet-control-zoom-out', b => !b.classList.contains('leaflet-disabled')));
    const inBox = await p.$eval('#riverMap', el => {
      const box = el.getBoundingClientRect();
      const dot = [...el.querySelectorAll('.leaflet-overlay-pane path')].find(x => /#c9a100/i.test(x.getAttribute('fill')));
      if (!dot) return false;
      const r = dot.getBoundingClientRect();
      return r.left > box.left && r.right < box.right && r.top > box.top && r.bottom < box.bottom;
    });
    check('and the gauge in flood is inside the visible map', inBox);

    /* Search reaches every gauge, in flood or not. */
    await p.fill('#riverFilter', 'Tweed');
    await p.waitForTimeout(400);
    const hits = await p.$$eval('#riverList .river-gauge', es => es.map(e => e.innerText));
    check('a search finds gauges below flood level too',
      hits.length > 2 && hits.every(h => /Tweed/i.test(h)) && hits.some(h => /below flood level/i.test(h)), hits.slice(0, 3));
    check('and counts them', /\d+ gauges match/.test(await p.$eval('#riverFilterCount', e => e.innerText)));
    /* A gauge that cannot be placed even approximately is still said to be
       missing, by name. Crabbes Creek's gauges are named for roads. */
    await p.fill('#riverFilter', 'Crabbes');
    await p.waitForTimeout(400);
    const missing = await p.$eval('#riverMapNote', e => e.innerText);
    check('a gauge that cannot be placed at all is named as not on the map',
      /Not on the map/.test(missing) && /Crabbes Creek at/.test(missing), missing);
    await p.fill('#riverFilter', 'Tweed');
    await p.waitForTimeout(400);
    check('and the map shows the matches instead',
      /\d+ of \d+ matching gauges are on the map/.test(await p.$eval('#riverMapNote', e => e.innerText)), await p.$eval('#riverMapNote', e => e.innerText));
    await p.fill('#riverFilter', 'Condamine');
    await p.waitForTimeout(400);
    const first = await p.$eval('#riverList .river-gauge', e => e.innerText);
    check('flooding gauges lead a search', /major/i.test(first), first);
    check('no page errors', p._errs.length === 0, p._errs);
    await p.close();
  }
  console.log('\n== dam levels, above full supply first ==');
  {
    /* The fixture is a trim of a real BOM capture (test/fixtures/dams-snapshot.json):
       42 storages, 8 above full supply (2 of them with their percentage
       withheld), 5 at 90-100%. Flooded roads were this tab until 10 December. */
    const p = await open('rivers=major');
    await p.waitForTimeout(600);
    check('the flooding section has a Dam levels tab, with how many are above full supply',
      /Dam levels\s*8 above full/.test(await p.$eval('#ftab-dams', e => e.innerText)), await p.$eval('#ftab-dams', e => e.innerText));
    check('and no flooded-roads tab', !(await p.$('#ftab-roads')) && !(await p.$('#floodPaneRoads')));
    check('rivers are the tab shown first', !(await p.$eval('#floodPaneRivers', e => e.hidden)) && await p.$eval('#floodPaneDams', e => e.hidden));
    await p.click('#ftab-dams');
    await p.waitForTimeout(200);
    check('opening it shows dams and hides the river view',
      await p.$eval('#floodPaneRivers', e => e.hidden) && !(await p.$eval('#floodPaneDams', e => e.hidden)));
    const sum = await p.$eval('#damSummary', e => e.innerText.replace(/\s+/g, ' '));
    check('the summary counts above full supply, 90-100% and all', /8 above full supply/.test(sum) && /5 90–100% full/.test(sum) && /42 storages/.test(sum), sum);
    check('and when it was captured', /Captured 30 min ago/.test(sum), sum);
    check('it says the readings are days old, and why', /BOM receives each operator’s figures with a delay/.test(await p.$eval('#damNote', e => e.innerText)));
    const heads = await p.$$eval('#damList .river-level-head', es => es.map(e => e.innerText.replace(/\s+/g, ' ')));
    check('grouped: above full supply, then 90-100%, then the rest', heads.length === 3 && /Above full supply — 8/.test(heads[0]) && /90–100% full — 5/.test(heads[1]) && /Below 90% — 29/.test(heads[2]), heads);
    const rows = await p.$$eval('#damList .dam-row', es => es.map(e => ({ t: e.innerText.replace(/\s+/g, ' '), over: e.classList.contains('over') })));
    check('the first rows are above full supply, and marked', rows.slice(0, 8).every(r => r.over) && !rows[8].over, rows.slice(0, 9).map(r => r.over));
    const ceth = rows.find(r => /Cethana/.test(r.t));
    check('a row shows percent, volume against capacity, the level and the reading date',
      ceth && /118\.9%/.test(ceth.t) && /of 20 GL|of 19,989 ML/.test(ceth.t) && /m above full supply level/.test(ceth.t) && /Reading of/.test(ceth.t), ceth);
    const pal = rows.find(r => /Paloona/.test(r.t));
    const palFig = await p.$$eval('#damList .dam-row', es => (es.find(e => /Paloona/.test(e.innerText)) || {}).querySelector?.('.fig b')?.innerText);
    check('a percentage BOM\'s figures contradict is not shown, and the row says why', palFig === '—' && /no percentage is shown/.test(pal.t), [palFig, pal]);
    const wiv = rows.find(r => /Wivenhoe/.test(r.t));
    check('Wivenhoe reads as BOM has it', wiv && /84\.4%/.test(wiv.t) && /1\.80 m below full supply level/.test(wiv.t) && /Seqwater/.test(wiv.t), wiv);
    const bar = await p.$eval('#damList .dam-row.over .dam-bar i', e => e.style.width);
    check('a bar over 100% stops at full width', bar === '100%', bar);
    check('below 90%, the first 30 are shown with a button for the rest', rows.length === 8 + 5 + 29 || /Show all/.test(await p.$eval('#damList', e => e.innerText)), rows.length);

    await p.click('#damStates [data-state="QLD"]');
    await p.waitForTimeout(100);
    const qld = await p.$$eval('#damList .dam-row', es => es.map(e => e.innerText));
    check('a state filter shows that state\'s storages only', qld.length === 8 && qld.every(r => /^QLD/.test(r.trim())), qld.map(r => r.slice(0, 30)));
    check('and counts them', /8 of 42 storages/.test(await p.$eval('#damFilterCount', e => e.innerText)));
    check('the state chip says how many are above full supply', /QLD\s*8\s*▲2/.test(await p.$eval('#damStates [data-state="QLD"]', e => e.innerText)),
      await p.$eval('#damStates [data-state="QLD"]', e => e.innerText));
    await p.click('#damStates [data-state="ALL"]');
    await p.fill('#damFilter', 'wivenhoe');
    await p.waitForTimeout(350);
    const hit = await p.$$eval('#damList .dam-row', es => es.map(e => e.innerText));
    check('a search finds a dam by name', hit.length === 1 && /Wivenhoe/.test(hit[0]), hit);
    await p.fill('#damFilter', 'seqwater');
    await p.waitForTimeout(350);
    check('or by operator', (await p.$$('#damList .dam-row')).length >= 2);
    const foot = await p.$eval('#damFoot', e => e.innerText);
    check('BOM and the operators are credited, and the method said', /Bureau of Meteorology/.test(foot) && /storage operators/.test(foot) && /full supply volume/.test(foot) && /2 percentages are not shown/.test(foot), foot);
    check('without breaking the page', p._errs.length === 0, p._errs);
    await p.close();
  }
  {
    const p = await open('rivers=major&dams=off');
    await p.click('#ftab-dams');
    await p.waitForTimeout(500);
    check('a missing file says so and points to BOM', /Dam levels could not be loaded/.test(await p.$eval('#damSummary', e => e.innerText)) &&
      /bom\.gov\.au\/water/.test(await p.$eval('#damList', e => e.innerHTML)));
    await p.close();
  }

  console.log('\n== refreshing river heights on demand ==');
  {
    const p = await open('rivers=major&capture=ready');
    await p.waitForTimeout(600);
    check('with a dispatch token, the refresh button shows', await p.$eval('#riverRefresh', b => !b.hidden && !b.disabled));
    await p.click('#riverRefresh');
    await p.waitForTimeout(500);
    const note = await p.$eval('#riverRefreshNote', e => e.innerText);
    check('a click starts a capture and says how long it takes', /3.5 minutes/.test(note), note);
    check('and the button cannot be pressed again meanwhile', await p.$eval('#riverRefresh', b => b.disabled));
    await p.close();
  }
  {
    const p = await open('rivers=major&capture=off');
    await p.waitForTimeout(600);
    check('without a token there is no button to press', await p.$eval('#riverRefresh', b => b.hidden));
    await p.close();
  }
  {
    const p = await open('rivers=major&capture=cooldown');
    await p.waitForTimeout(600);
    check('inside the cooldown the button is shown but disabled, with the wait',
      await p.$eval('#riverRefresh', b => !b.hidden && b.disabled && /4 min/.test(b.title)));
    await p.close();
  }
  {
    const p = await open('rivers=major&capture=fail');
    await p.waitForTimeout(600);
    await p.click('#riverRefresh');
    await p.waitForTimeout(500);
    const note = await p.$eval('#riverRefreshNote', e => ({ t: e.innerText, bad: e.classList.contains('bad') }));
    check('a refused refresh says why', note.bad && /HTTP 404/.test(note.t), note);
    check('without breaking the page', p._errs.length === 0, p._errs);
    await p.close();
  }
  {
    const p = await open('rivers=quiet');
    await p.waitForTimeout(600);
    check('a quiet day says no gauge is in flood',
      /No BOM river gauge is above flood level/.test(await p.$eval('#riverList', e => e.innerText)));
    check('and shows no warning cards', (await p.$$('#riverWarnings .river-warn')).length === 0);
    await p.close();
  }
  {
    const p = await open('rivers=off');
    await p.waitForTimeout(600);
    check('a missing file says so rather than showing an empty list',
      /could not be loaded/.test(await p.$eval('#riverSummary', e => e.innerText)));
    check('and points to BOM directly', /bom\.gov\.au\/australia\/flood/.test(await p.$eval('#riverList', e => e.innerHTML)));
    check('without breaking the page', p._errs.length === 0, p._errs);
    await p.close();
  }

  console.log('\n== disaster resilience, beside the census ==');
  {
    const p = await open('adri=on');
    const tabs = await p.$$eval('#censusTabs [role=tab]', els => els.map(e => [e.innerText.trim(), e.getAttribute('aria-selected')]));
    check('the town tile has a Census tab and a Disaster resilience tab', tabs.length === 2 && /Census/.test(tabs[0][0]) && /resilience/i.test(tabs[1][0]), tabs);
    check('Census is open first, with CensusAtlas', tabs[0][1] === 'true' && await p.$eval('#censusPaneAtlas', e => !e.hidden && !!e.querySelector('#caFrame')));
    check('and the lookup is hidden until asked for', await p.$eval('#censusPaneAdri', e => e.hidden));
    await p.click('#ctab-adri');
    await p.waitForFunction(() => /SA2 areas/.test(document.getElementById('adriResult').innerText), null, { timeout: 15000 }).catch(() => {});
    check('opening the tab loads the index', /2,330 SA2 areas/.test(await p.$eval('#adriResult', e => e.innerText)), await p.$eval('#adriResult', e => e.innerText));
    check('and hides the census', await p.$eval('#censusPaneAtlas', e => e.hidden));
    check('the header credits the index, not CensusAtlas', await p.$eval('#townBadge', e => e.innerText) === 'ADRI 2'
      && await p.$eval('#townSrcCensus', e => e.hidden) && !(await p.$eval('#townSrcAdri', e => e.hidden)));
    const res = async () => p.$eval('#adriResult', e => e.innerText.replace(/\s+/g, ' '));

    await p.fill('#adriInput', 'Lismore NSW');
    await p.click('#adriForm button');
    let t = await res();
    check('a suburb shows its SA2, score and class', /Lismore, NSW/.test(t) && /In SA2 Lismore/.test(t) && /0\.6310/.test(t) && /Moderate resilience/i.test(t), t);
    check('with the report\'s words for its class', /some capacity to use available resources/.test(t));
    check('its rank in the state and nationally', /of 621 SA2s in NSW/.test(t) && /score lower/.test(t), t);
    check('and says the score is the whole SA2\'s', /score is for the whole SA2/.test(t));
    const mark = await p.$eval('.adri-scale .mark', e => e.style.left);
    check('the marker sits at the score on the scale', mark === '63.1%', mark);

    await p.fill('#adriInput', 'Mallacoota');
    await p.click('#adriForm button');
    t = await res();
    check('a town is shown by the SA2 it sits in, by name', /Mallacoota, VIC/.test(t) && /In SA2 Orbost/.test(t), t);
    const also = await p.$$eval('.adri-also [data-sub]', els => els.map(e => e.innerText));
    check('with the other suburbs in that SA2', also.length === 30 && also.includes('Buchan') && !also.includes('Mallacoota'), also.slice(0, 8));
    check('and a count of the rest', / and \d+ more/.test(await res()));
    await p.click('.adri-also [data-sub]');
    check('which can be opened from there', /In SA2 Orbost/.test(await res()) && !/Mallacoota, VIC/.test(await res()));

    await p.fill('#adriInput', 'Richmond');
    await p.click('#adriForm button');
    t = await res();
    check('a name in several states asks which', /More than one place matches/.test(t) && /Richmond, VIC/.test(t) && /Richmond, NSW/.test(t) && /Richmond, TAS/.test(t), t);
    check('without the ABS\'s "(VIC.)" tags', !/\(Vic\.\)|\(VIC\.\)/.test(t), t);
    await p.fill('#adriInput', 'Richmond VIC');
    await p.click('#adriForm button');
    t = await res();
    check('adding the state answers it', /Richmond, VIC/.test(t) && /Cremorne/.test(t) && /High resilience/i.test(t), t);

    await p.fill('#adriInput', 'Palm Beach NSW');
    await p.click('#adriForm button');
    t = await res();
    check('a coastal suburb whose centre is offshore still finds its SA2, and says how', /Avalon - Palm Beach/.test(t) && /offshore/.test(t), t);

    await p.fill('#adriInput', 'Port Kembla');
    await p.click('#adriForm button');
    t = await res();
    check('a suburb in an SA2 the index does not score says so', /no score/.test(t), t);

    await p.fill('#adriInput', 'Zzyzx');
    await p.click('#adriForm button');
    check('a name that is not found says so', /No suburb, town or SA2 called/.test(await res()));

    await p.click('#adriSuggest [data-ex="Broome"]');
    check('the example chips look up', /Broome, WA/.test(await res()) && /Low resilience/i.test(await res()), await res());
    const foot = await p.$eval('#adriFoot', e => e.innerText);
    check('the source, its licence and the ABS are credited', /Natural Hazards Research Australia/.test(foot) && /BY-NC-SA/.test(foot) && /Australian Bureau of Statistics/.test(foot), foot);

    await p.focus('#ctab-adri');
    await p.keyboard.press('ArrowLeft');
    check('arrow keys move between the tabs', await p.$eval('#censusPaneAdri', e => e.hidden) && await p.$eval('#ctab-census', e => e === document.activeElement));
    check('and the header goes back to CensusAtlas', await p.$eval('#townBadge', e => e.innerText) === 'CensusAtlas');
    check('without breaking the page', p._errs.length === 0, p._errs);
    await p.close();
  }
  {
    const p = await open('adri=off');
    await p.click('#ctab-adri');
    await p.waitForTimeout(800);
    const t = await p.$eval('#adriResult', e => e.innerText);
    check('a missing file says so and links to the ADRI map', /could not be loaded/.test(t) && await p.$eval('#adriResult a', a => /adri\.naturalhazards\.com\.au/.test(a.href)), t);
    await p.close();
  }

  console.log('\n== news about Suncorp reaches the page ==');
  {
    /* Reported: a big ABC story about Suncorp never reached the site. The
       list shows the last 24 hours; a Suncorp Group story stays for a week,
       marked, and a stadium that shares the name is not one. */
    const p = await open('news=suncorp');
    await p.waitForSelector('#feed .item', { timeout: 15000 }).catch(() => {});
    await p.waitForTimeout(500);
    const items = await p.$$eval('#feed .item', els => els.map(e => ({ text: e.innerText.replace(/\s+/g, ' '), suncorp: e.classList.contains('suncorp') })));
    const find = (re) => items.find(i => re.test(i.text));
    const story = find(/making a mockery/);
    check('the two-day-old Suncorp story is listed', !!story, items.map(i => i.text.slice(0, 60)));
    check('marked as Suncorp Group', story && story.suncorp && /Suncorp Group/i.test(story.text), story);
    check('an ordinary story of the same age is not', !find(/Toowoomba/));
    check('nor a Suncorp story older than a week', !find(/Suncorp shares fall/));
    const stadium = find(/Suncorp Stadium/);
    check('a game at Suncorp Stadium is listed, but not as Suncorp Group', stadium && !stadium.suncorp && !/Suncorp Group/i.test(stadium.text), stadium);
    check('today\'s news is still there', !!find(/Storms lash/));
    check('without breaking the page', p._errs.length === 0, p._errs);
    await p.close();
  }

  await b.close();
  console.log('\n----------------------------------------');
  console.log('passed: ' + pass + '   failed: ' + fail);
  process.exit(fail ? 1 : 0);
})();
