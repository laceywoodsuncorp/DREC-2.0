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

  console.log('\n== electricity is Aussie Outage Tracker\'s map, and only that ==');
  {
    /* Asked for 17 Dec: "Only keep the Aussie tracker map, it has all data
       we need in one place" -- and "make the window a little larger". The
       test checks what the page asks for and never loads the site itself. */
    await ctx.route(u => !/^http:\/\/localhost[:/]/.test(String(u)), r => r.abort());
    const p = await open('live');
    const frames = await p.$$eval('#section-outages iframe', es => es.map(e => ({ src: e.src, sb: e.getAttribute('sandbox'), h: e.getBoundingClientRect().height })));
    const aot = frames.filter(f => /aussieoutagetracker\.com\.au/.test(f.src));
    check('the electricity tile frames Aussie Outage Tracker\'s map', aot.length === 1 && aot[0].src === 'https://aussieoutagetracker.com.au/', frames);
    check('sandboxed, so it cannot navigate the dashboard away', /allow-scripts/.test(aot[0].sb) && !/allow-top-navigation/.test(aot[0].sb), aot[0].sb);
    check('in a larger window than the old embeds (640px): 88% of the screen, 720-960px', aot[0].h >= 720 && aot[0].h <= 960, aot[0].h);
    check('our own map, search and operator tabs are gone',
      !(await p.$('#outageMap')) && !(await p.$('#outageFilter')) && !(await p.$('#outageTabs')) && !(await p.$('#scrapeBtn')));
    const text = await p.$eval('#aotEmbed', e => e.innerText);
    check('credited, and said not to be an official source', /Aussie Outage Tracker/.test(text) && /not an official source/.test(text) && /MODLL/.test(text), text);
    check('with a way to open it if the frame does not load', await p.$eval('#aotEmbed .op-embed-link a', a => a.href === 'https://aussieoutagetracker.com.au/' && a.target === '_blank'));
    check('the mobile network maps are still there', frames.filter(f => /outage\.report\/au\/(telstra|optus)/.test(f.src)).length === 2, frames.map(f => f.src));
    check('no page errors', p._errs.length === 0, p._errs);
    await p.close();
  }
  {
    /* Nothing on the page asks the Worker for outages now. */
    const p = await ctx.newPage();
    const asked = [];
    p.on('request', r => { if (/\/api\/outages/.test(r.url())) asked.push(r.url()); });
    await p.goto('http://localhost:' + (process.env.MOCK_PORT || 8845) + '/index.html?outages=live', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(1500);
    check('no request for /api/outages', asked.length === 0, asked);
    await p.close();
  }

  console.log('\n== the fire map zooms, and does not eat the page ==');
  {
    const p = await open('live');
    await p.waitForTimeout(1300);
    /* Buttons first: the wheel must never be the only way in. */
    const zc = await p.$$eval('#map .leaflet-control-zoom a', els => els.length);
    check('zoom buttons on the fire map', zc === 2, zc);
    /* Scrolling over a map you have not touched scrolls the page. */
    await p.$eval('#map', e => e.scrollIntoView({ block: 'center' }));
    await p.waitForTimeout(200);
    const before = await p.evaluate(() => window.scrollY);
    await p.hover('#map');
    await p.mouse.wheel(0, 400);
    await p.waitForTimeout(350);
    const after = await p.evaluate(() => window.scrollY);
    check('scrolling over an untouched map moves the page', after > before, { before, after });
    /* Clicking hands the wheel to the map; the baseline is taken after the
       click, which scrolls the element into view first. */
    await p.click('#map', { position: { x: 200, y: 200 } });
    await p.waitForTimeout(300);
    const parked = await p.evaluate(() => window.scrollY);
    await p.mouse.wheel(0, -300);
    await p.waitForTimeout(500);
    const pageNow = await p.evaluate(() => window.scrollY);
    check('after clicking, the wheel no longer scrolls the page', pageNow === parked, { parked, pageNow });
    const hint = (off) => p.$eval('#map', (e, off) => { const h = e.parentElement.querySelector('.map-zoomhint'); return !!h && h.classList.contains('off') === off; }, off);
    check('the badge says the map has the wheel', await hint(true));
    await p.mouse.move(5, 5);
    await p.waitForTimeout(250);
    check('and takes it back when the pointer leaves', await hint(false));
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

  console.log('\n== the Suncorp news page ==');
  {
    /* Asked for 18 Dec: a second page of Suncorp news, same feed format, the
       last 48 hours, with a second category for general insurance (not
       health). Served at /suncorp; the harness opens it as ?view=suncorp. */
    const p = await open('view=suncorp&news=insurance');
    await p.waitForSelector('#feed .item', { timeout: 15000 }).catch(() => {});
    await p.waitForTimeout(500);
    const visible = async (sel) => p.$eval(sel, e => getComputedStyle(e).display !== 'none' && e.offsetParent !== null).catch(() => false);
    check('only the news feed is shown', await visible('#section-news') && !(await visible('#section-outages')) && !(await visible('#section-rivers')) &&
      !(await visible('#section-census')) && !(await visible('#section-firemap')) && !(await visible('#section-incidents')));
    check('headed as Suncorp news', /Suncorp News/.test(await p.$eval('#section-news h2', e => e.innerText)));
    check('with a way back to the full dashboard', await visible('.section-nav a.view-back') && !(await visible('.section-nav a.view-sun')));
    const chips = await p.$$eval('#filters .chip', es => es.map(e => [e.dataset.cat, e.innerText.replace(/\s+/g, ' '), e.classList.contains('active')]));
    check('two news categories: Suncorp Group (first, selected) and general insurance, then ICA', chips.length === 3 && chips[2][0] === 'ica' && chips[0][0] === 'suncorp' && chips[0][2] && chips[1][0] === 'geninsurance', chips);
    const titles = async () => p.$$eval('#feed .item h4', es => es.map(e => e.innerText));
    let t = await titles();
    check('Suncorp Group shows Suncorp and its brands', t.some(x => /AAMI lifts/.test(x)) && t.some(x => /making a mockery/.test(x)), t);
    check('from the last 48 hours: a 30-hour-old story is in', t.some(x => /making a mockery/.test(x)));
    check('a 60-hour-old one is not', !t.some(x => /shares fall/.test(x)), t);
    check('a stadium named Suncorp is not Suncorp news', !t.some(x => /Suncorp Stadium/.test(x)));
    check('nor are other insurers', !t.some(x => /QBE/.test(x)));
    check('the chip counts what it shows', /Suncorp Group\s*\(2\)/.test(chips[0][1]) || /\(2\)/.test(await p.$eval('#filters .chip', e => e.innerText)), chips);
    await p.click('#filters .chip[data-cat="geninsurance"]');
    await p.waitForTimeout(300);
    t = await titles();
    check('general insurance shows insurers and claims news', t.some(x => /QBE profit/.test(x)) && t.some(x => /hail storm/.test(x)), t);
    check('Suncorp\'s own insurance stories count as general insurance too', t.some(x => /AAMI lifts/.test(x)));
    check('health insurance is left out', !t.some(x => /Medibank/.test(x)), t);
    check('and news that is not about insurance never appears', !t.some(x => /library|Stadium/.test(x)), t);
    check('the cards are the home page\'s cards', (await p.$$('#feed .item .tags')).length === t.length && (await p.$$('#feed .item .src-pill')).length === t.length);
    check('without breaking the page', p._errs.length === 0, p._errs);
    /* The feed caches what it fetched for ten minutes, per site; left in
       place it would stand in for the next test's scenario. */
    await p.evaluate(() => localStorage.clear());
    await p.close();
  }
  {
    /* With the scheduled web search's finds (docs/news-search-job.md). */
    const p = await open('view=suncorp&news=insurance&search=found');
    await p.waitForSelector('#feed .item', { timeout: 15000 }).catch(() => {});
    await p.waitForTimeout(500);
    const items = async () => p.$$eval('#feed .item', es => es.map(e => ({ t: e.querySelector('h4').innerText, web: !!e.querySelector('.via-search') })));
    let it = await items();
    const ceo = it.find(x => /new chief executive/.test(x.t));
    check('a Suncorp story the outlets\' feeds missed comes in from the web search', !!ceo, it.map(x => x.t));
    check('marked as found by web search', ceo && ceo.web);
    const gio = await p.$$eval('#feed .item', es => { const e = es.find(x => /GIO customers wait/.test(x.innerText)); return e && e.querySelector('.foot span:last-child') && e.querySelector('.foot span:last-child').innerText; });
    check('one dated only by its address shows its date, not an hour', /^\d{1,2} [A-Z][a-z]{2}$/.test(gio || ''), gio);
    check('a story both found is shown once, as the outlet\'s', it.filter(x => /AAMI lifts/.test(x.t)).length === 1 && !it.find(x => /AAMI lifts/.test(x.t)).web, it);
    check('the note says how many came from the search, and when it ran', /3 found by web search, last searched 20m ago/.test(await p.$eval('#cacheNote', e => e.innerText)),
      await p.$eval('#cacheNote', e => e.innerText));
    await p.click('#filters .chip[data-cat="geninsurance"]');
    await p.waitForTimeout(300);
    it = await items();
    check('search finds go through the same categories: Youi is general insurance', it.some(x => /Youi expands/.test(x.t) && x.web), it.map(x => x.t));
    await p.evaluate(() => localStorage.clear());
    await p.close();
  }
  {
    const p = await open('view=suncorp&news=insurance');
    await p.waitForSelector('#feed .item', { timeout: 15000 }).catch(() => {});
    check('before the search has ever run, the page says so and still works', /web search not run yet/.test(await p.$eval('#cacheNote', e => e.innerText)) &&
      (await p.$$('#feed .item')).length === 2);
    await p.evaluate(() => localStorage.clear());
    await p.close();
  }
  {
    /* The home page is unchanged by it. */
    const p = await open('news=insurance');
    await p.waitForSelector('#feed .item', { timeout: 15000 }).catch(() => {});
    check('the home page keeps every section and its 16 chips', (await p.$$('#filters .chip')).length === 16 &&
      await p.$eval('#section-outages', e => e.offsetParent !== null));
    check('and links to the Suncorp page', await p.$eval('.section-nav a.view-sun', a => /\/suncorp$/.test(a.href)));
    await p.evaluate(() => localStorage.clear());
    await p.close();
  }

  console.log('\n== the tab counts new stories ==');
  {
    /* Asked for 18 Dec: the browser tab shows a number for new articles.
       Stories that arrive while the tab is not being looked at are counted
       in its title; coming back clears it; new ones are marked NEW. The feed
       is served by a route here so its contents can change between loads. */
    const H = 3600e3;
    const story = (id, h, title) => ({ title, url: 'https://example.test/tab-' + id, domain: 'abc.net.au', source: 'ABC News', group: 'national',
      summary: 'Suncorp Group said so on Thursday.', pubMs: Date.now() - h * H });
    let articles = [story('a', 2, 'Suncorp names new claims chief'), story('b', 3, 'AAMI changes car insurance excess')];
    const p = await ctx.newPage();
    const errs = []; p.on('pageerror', e => errs.push(e.message));
    await p.route('**/api/news*', r => r.fulfill({ contentType: 'application/json',
      body: JSON.stringify({ build: 'test', feeds: [{ name: 'ABC News', ok: true }], articles }) }));
    await p.goto('http://localhost:' + (process.env.MOCK_PORT || 8845) + '/index.html?view=suncorp', { waitUntil: 'domcontentloaded' });
    await p.waitForSelector('#feed .item', { timeout: 15000 }).catch(() => {});
    await p.waitForTimeout(400);
    const title = () => p.title();
    check('first visit: no number, and nothing marked new', /^Suncorp News/.test(await title()) && (await p.$$('#feed .new-pill')).length === 0, await title());

    /* Away from the tab: two stories come in. */
    await p.evaluate(() => { document.hasFocus = () => false; });
    articles = articles.concat([story('c', 0.2, 'Suncorp lifts home insurance premiums'), story('d', 0.1, 'GIO opens storm claims hub')]);
    await p.evaluate(() => document.getElementById('newsRefresh').click());
    await p.waitForTimeout(1200);
    check('two stories arriving while away: the tab says (2)', /^\(2\) Suncorp News/.test(await title()), await title());
    const marked = await p.$$eval('#feed .item.is-new h4', es => es.map(e => e.innerText));
    check('and they are marked NEW on their cards', marked.length === 2 && marked.every(t => /premiums|storm claims/.test(t)), marked);

    /* Back on the tab. */
    await p.evaluate(() => { document.hasFocus = () => true; window.dispatchEvent(new Event('focus')); });
    await p.waitForTimeout(200);
    check('coming back clears the number', /^Suncorp News/.test(await title()), await title());
    check('the NEW marks stay for this visit', (await p.$$('#feed .new-pill')).length === 2);
    check('without breaking the page', errs.length === 0, errs);
    /* The feed's own ten-minute cache would stand in for the next visit's
       fetch; the list of stories seen is what is being tested, so it stays. */
    await p.evaluate(() => localStorage.removeItem('newsradar_news_cache_v6'));
    await p.close();

    /* Next visit, one more story since: marked NEW on arrival; the tab only
       counts what comes in while away, and you are looking. */
    articles = articles.concat([story('e', 0.05, 'Vero launches cyber cover for small business')]);
    const q = await ctx.newPage();
    await q.route('**/api/news*', r => r.fulfill({ contentType: 'application/json',
      body: JSON.stringify({ build: 'test', feeds: [{ name: 'ABC News', ok: true }], articles }) }));
    await q.goto('http://localhost:' + (process.env.MOCK_PORT || 8845) + '/index.html?view=suncorp&fresh=1', { waitUntil: 'domcontentloaded' });
    await q.waitForSelector('#feed .item', { timeout: 15000 }).catch(() => {});
    await q.waitForTimeout(400);
    const nm = await q.$$eval('#feed .item.is-new h4', es => es.map(e => e.innerText));
    check('next visit: only the story since the last visit is marked NEW', nm.length === 1 && /Vero/.test(nm[0]), nm);
    await q.evaluate(() => localStorage.clear());
    await q.close();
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
