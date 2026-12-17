/* What fills Telstra's outage register, seen through a real browser.

   probe-telstra.mjs found telstra.com.au/outages open to plain requests and
   allowed by robots.txt, with "a register of current outages and restored
   outages" loaded by script after the page opens. This loads the page in
   headless Chromium as any visitor's browser would, and records:

     - every data request the page makes (URL, method, status, type) and
       the shape of each JSON answer;
     - the register as the page shows it once loaded;
     - the same for /outages/outage-register (restored outages).

   It only loads the public pages. It sends no requests of its own to the
   endpoints it sees -- that is a question for after this is read.

   Run: node scripts/probe-telstra-register.mjs   (needs playwright; writes data/telstra-register-probe.json) */
import { writeFileSync, mkdirSync } from 'node:fs';
import { chromium } from 'playwright';

const out = { at: new Date().toISOString(), pages: [] };
const shape = (v, d = 0) => {
  if (d > 3) return typeof v;
  if (Array.isArray(v)) return v.length ? [shape(v[0], d + 1), '…x' + v.length] : [];
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).slice(0, 30).map((k) => [k, shape(v[k], d + 1)]));
  return typeof v === 'string' ? (v.length > 60 ? 'string' : v) : v;
};

const browser = await chromium.launch();
for (const [label, url] of [['outages', 'https://www.telstra.com.au/outages'], ['outage register', 'https://www.telstra.com.au/outages/outage-register']]) {
  const ctx = await browser.newContext({ viewport: { width: 1300, height: 1000 } });
  const page = await ctx.newPage();
  const requests = [];
  page.on('response', async (res) => {
    const req = res.request();
    if (!['xhr', 'fetch'].includes(req.resourceType())) return;
    const row = { url: res.url().slice(0, 300), method: req.method(), status: res.status(), type: (res.headers()['content-type'] || '').split(';')[0],
      reqHeaders: Object.keys(req.headers()).filter((h) => !/^(accept|user-agent|referer|sec-|accept-)/i.test(h)) };
    try { if (/json/.test(row.type)) { const j = await res.json(); row.shape = shape(j); row.sample = JSON.stringify(j).slice(0, 1500); } } catch (e) {}
    requests.push(row);
  });
  const row = { label, url };
  try {
    const res = await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 });
    row.status = res && res.status();
    await page.waitForTimeout(4000);
    row.title = await page.title();
    row.challenged = /just a moment|access denied|captcha/i.test(await page.content()) || undefined;
    row.text = (await page.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ').slice(0, 6000);
    row.tables = await page.$$eval('table', (ts) => ts.map((t) => [...t.querySelectorAll('tr')].slice(0, 12).map((r) => [...r.cells].map((c) => c.innerText.trim().slice(0, 80)))));
  } catch (e) { row.error = String(e.message).slice(0, 200); }
  row.requests = requests;
  out.pages.push(row);
  console.log('\n' + label + ': ' + (row.status || row.error) + '  ' + (row.title || '') + (row.challenged ? '  [challenge]' : ''));
  requests.forEach((r) => console.log('  ' + r.method + ' ' + r.status + ' ' + r.type + '  ' + r.url.slice(0, 160) + (r.reqHeaders.length ? '  hdrs:' + r.reqHeaders.join(',') : '')));
  console.log('  text: ' + (row.text || '').slice(0, 1200));
  await ctx.close();
}
await browser.close();
mkdirSync('data', { recursive: true });
writeFileSync('data/telstra-register-probe.json', JSON.stringify(out, null, 1) + '\n');
console.log('\nwrote data/telstra-register-probe.json');
