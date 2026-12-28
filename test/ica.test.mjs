/* The ICA declarations tab: the two pages are read correctly, and half a list
   is never cached as the whole one.

   Run: node test/ica.test.mjs */
let pass = 0, fail = 0;
const ck = (n, c, x) => {
  if (c) { pass++; console.log('  ok   ' + n); }
  else { fail++; console.log('  FAIL ' + n + (x !== undefined ? '  -> ' + JSON.stringify(x).slice(0, 400) : '')); }
};

/* Cut down from the live pages, 28 December. */
const CATS = `<div class="card-lrg-content"><div class="meta-card-lrg">
  <p class="sub-heading"> CATASTROPHE 261 </p> <h2 class="heading"> Victoria Bushfire </h2>
  <p class="description">  Impacting Victoria in January 2026. </p>
  <a href="https://insurancecouncil.com.au/news-hub/current-catastrophes/catastrophe-261-victoria-bushfires/"> Read more </a></div></div>
  <div class="card-lrg-content"><p class="sub-heading"> SE DECLARATIONS </p><h2 class="heading"> Significant Events </h2></div>`;
const EVENTS = `<h4>Current Significant Events</h4><div><ul>
  <li><a href="https://insurancecouncil.com.au/resource/a/">SE265 - QLD and NSW Storms November 2026</a></li>
  <li><a href="https://evil.example/x">SE 254: Severe Spring Storms</a></li></ul></div>
  <h2><strong>SE265 &#8211; QLD and NSW Storms November 2026</strong></h2><p>Declared a <a href="#">Significant Event</a> from 11 November 2026.</p>`;

let pages = { cats: CATS, events: EVENTS };
globalThis.fetch = async (url) => {
  if (String(url).includes('/resource/a/')) {
    return new Response('{"datePublished":"2026-11-17T22:44:21+00:00"}', { status: 200 });
  }
  const body = String(url).endsWith('significant-events/') ? pages.events : pages.cats;
  return body ? new Response(body, { status: 200 }) : new Response('no', { status: 503 });
};
const store = new Map();
globalThis.caches = { default: {
  match: async (k) => { const v = store.get(String(k.url || k)); return v ? v.clone() : undefined; },
  put: async (k, v) => { store.set(String(k.url || k), v.clone()); }
} };
const mod = await import('../src/worker.js');

const cats = mod.parseIcaCatastrophes(CATS);
ck('one catastrophe, the events card is not one', cats.length === 1 && cats[0].code === 'CAT 261', cats);
const events = mod.parseIcaEvents(EVENTS);
ck('both significant events', events.map(e => e.code).join() === 'SE 265,SE 254', events);
ck('the page\'s paragraph is kept', events[0].about === 'Declared a Significant Event from 11 November 2026.', events[0]);
ck('a link off the ICA site is replaced', events[1].url.startsWith('https://insurancecouncil.com.au/'), events[1]);

const get = async () => (await mod.default.fetch(new Request('https://x.example/api/ica'), {}, {})).json();
pages = { cats: CATS, events: null };
let body = await get();
ck('a half-read answer says so and is not cached', body.complete === false && store.size === 0, body);
pages = { cats: CATS, events: EVENTS };
body = await get();
ck('a full answer is cached', body.complete === true && body.declarations.length === 3 && store.size === 1, body);

ck('an event is dated by the page it links to', body.declarations[1].pubMs === Date.parse('2026-11-17T22:44:21+00:00'), body.declarations[1]);
ck('one with no readable date carries none', !body.declarations[2].pubMs, body.declarations[2]);
ck('the announcement for an escalated catastrophe is found',
  mod.parseIcaEscalations('<a href="https://insurancecouncil.com.au/resource/b/">Cat. 261,</a>')['CAT 261'] === 'https://insurancecouncil.com.au/resource/b/');
console.log('passed: ' + pass + '   failed: ' + fail);
process.exit(fail ? 1 : 0);
