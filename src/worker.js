/* Cloudflare Worker entry point.
   - "/" is rewritten to the actual site file (there's no index.html in this
     repo, and the ASSETS binding otherwise 404s at the root).
   - "/api/gdelt" proxies the GDELT news feed -- see handleGdelt() below.
   - "/api/incidents/<state>" proxies ONE state's official government
     incident feed, normalised to a common shape; "/api/incidents" returns
     all eight states in a single response built from the same caches.
     See the INCIDENT FEEDS section below.
   - A scheduled Cron Trigger (see wrangler.jsonc's "triggers.crons", and
     the scheduled() export at the bottom) independently refreshes every
     cache every 5 minutes. That's the actual fix for visitors hitting
     slow/rate-limited upstreams: a visitor's own page load NEVER
     triggers a live upstream fetch anymore (as long as a cache entry
     exists at all) -- it just reads whatever the last scheduled run
     found, so the request is instant regardless of how any upstream
     happens to be behaving at that moment. The only time a visitor's
     request still does a live fetch is a genuine cold start (fresh
     deploy, before the first cron tick has ever run).
   - Everything else falls through to the static assets binding. */
/* GDELT's DOC API rejects overly-long query strings ("Your query was too
   short or too long") -- the original 17-domain OR-clause plus a
   sourcecountry filter exceeded that limit. Trimmed to the highest-traffic
   AU outlets and dropped the (redundant, since domains already scope this
   to Australian sources) sourcecountry clause to stay well under it. */
/* The Guardian AU was dropped -- it pulls a disproportionate amount of
   international coverage even after the client's AU-relevance filtering. */
const AU_DOMAINS = ['abc.net.au', '9news.com.au', 'news.com.au', 'smh.com.au',
  'sbs.com.au', '7news.com.au', 'theaustralian.com.au', 'insurancenews.com.au'];
const WORLD_DOMAIN = 'aljazeera.com';

function buildGdeltUrl() {
  const domainClause = '(' + [...AU_DOMAINS, WORLD_DOMAIN].map((d) => 'domain:' + d).join(' OR ') + ')';
  const query = domainClause;
  return 'https://api.gdeltproject.org/api/v2/doc/doc?query=' + encodeURIComponent(query) +
    '&mode=artlist&maxrecords=250&timespan=24h&format=json&sort=datedesc';
}

/* Shared cache helpers, reused for GDELT and for every state incident feed --
   parameterised on cache URL rather than duplicated. CACHE_ENTRY_LIFETIME is
   just the outer bound Cloudflare uses to eventually evict an entry (via
   Cache-Control: max-age) if scheduled refreshes stop happening entirely
   (e.g. the cron gets disabled) -- it's not a "freshness" gate any more.
   Since the cron is what's responsible for keeping these current, an
   on-demand request just serves whatever's cached, however old, rather than
   comparing its age against a threshold. */
const CACHE_ENTRY_LIFETIME_SECONDS = 7200; // 2h -- generous outer bound, not a freshness check
/* How old an incident payload may be before a reader's request triggers a
   rebuild behind their response.

   This is needed because caches.default is PER DATACENTRE and the cron warms
   only the one it happens to run in. Every other Cloudflare location serves
   whatever it last cached, and the read path accepted anything inside the 2h
   outer bound -- so a reader could be shown a two-hour-old incident list with
   nothing but an X-Cache-Age header to say so. On a dashboard used during a
   fire that is the difference between a current warning and a stale one.

   Found while trying to verify four parser fixes: every state served an old
   body while the X-Worker-Build header correctly reported the new code, since
   that header is set when the response is written and not when the body was
   built. Only South Australia showed the new build, because SA fails and a
   failure is never cached. The verification problem and the freshness problem
   turned out to be the same problem. */
const INCIDENT_FRESH_SECONDS = 600; // 10 min

/* How often the cron fires, in milliseconds. MUST MATCH the "crons" entry in
   wrangler.jsonc.

   It is a constant because it was a magic number in the scheduled handler --
   `Math.floor(nowMs / 300000)` -- sitting five hundred lines from the cron
   that produced it. The tick counter is what rotates the news shards and
   alternates the incident and outage refreshes, so if the cron fires faster
   than this number says, two consecutive firings compute the SAME tick:
   the same shard runs twice, the rotation never advances, and feeds at the
   other positions are never fetched at all. Nothing would error. The feed
   would just quietly stop filling, which is the failure this file has met
   more than once.

   test/cron_period.test.mjs reads the cron out of wrangler.jsonc and fails
   if the two disagree, so they cannot drift apart again. */
const CRON_PERIOD_MS = 120000; // every 2 minutes

/* WITHDRAWN: outages briefly ran on a second cron trigger, firing every
   minute, which made every state refresh every 2 minutes instead of every
   8. Cloudflare then reported the account hitting the free plan's CPU time
   limit, so it is back to one trigger.

   The subrequest arithmetic was right -- a second trigger does come with
   its own 50-subrequest budget, measured at 19-22 against the main cron's
   35-37 -- but subrequests were not the only ceiling and CPU was never
   costed. Fetching is I/O and free; PARSING is CPU, and the change tripled
   the number of invocations doing it (720/day to 2,160) while also doubling
   the parsing inside the main one. Three multipliers in one session, none
   of them measured against the limit they actually spent.

   Kept here as a comment because the reasoning is sound and only the
   budget was wrong: on the Workers Paid plan the CPU ceiling per
   invocation goes from 10ms to 30s and this becomes available again. The
   schedule to restore is "* * * * *" alongside the main one, with
   OUTAGE_CRON_PERIOD_MS = 60000 and the branch in scheduled(). */
const MAIN_CRON = '*/2 * * * *';

/* How many main ticks make an hour. Derived, not written out: this was the
   literal 12 that meant "hourly" at a five-minute cron, and speeding the
   cron to two minutes turned it into every 24 minutes without anyone
   noticing. Anything tied to wall-clock time and expressed in ticks has to
   be computed from the period. */
const GDELT_EVERY_TICKS = Math.max(1, Math.round(3600000 / CRON_PERIOD_MS));

/* A log of what the cron actually fired, written by the scheduled handler
   and served at /api/crons.

   It exists because "are outages refreshing more often now" could not be
   answered. Every read path calls warmColdOutages() behind the response, so
   reading a state refreshes it -- which means the cacheAgeSeconds a
   diagnostic sees is a measurement of the diagnostic. Sweeping eight states
   produced ages of 1 to 15 seconds and looked like proof of a fast cron; it
   was proof of nothing except that the sweep had just warmed them.

   A cron trigger is also configured in wrangler.jsonc rather than in the
   code, so a deployed build stamp proves the code shipped and says nothing
   about whether the second schedule was registered. This says it.

   Cache, not KV: a cron firing must not spend one of the 1,000 daily KV
   writes, and Cache API calls do not count against the 50-subrequest
   ceiling either. Per-datacentre, like every other cache entry here, so it
   describes the location answering -- which is the right scope for the
   question "is the cron running where I am". */
const CRON_LOG_URL = 'https://drec-cache.internal/cron-log';
const CRON_LOG_KEEP = 12;

async function recordCronFiring(cron, atMs) {
  try {
    const cached = await readSharedCache(CRON_LOG_URL);
    let log = {};
    if (cached) { try { log = await cached.response.json(); } catch (e) { log = {}; } }
    const key = cron || '(no cron field)';
    const entry = log[key] || { firings: [], count: 0 };
    /* Newest first, and capped -- this is a sanity check, not a history. */
    entry.firings = [new Date(atMs).toISOString()].concat(entry.firings).slice(0, CRON_LOG_KEEP);
    entry.count = (entry.count || 0) + 1;
    log[key] = entry;
    /* Two args only -- the third is the content type, not a TTL. Entry
       lifetime is CACHE_ENTRY_LIFETIME_SECONDS, set by writeSharedCache
       for every entry here. */
    await writeSharedCache(CRON_LOG_URL, JSON.stringify(log));
  } catch (e) { /* never let bookkeeping break a refresh */ }
}

/* The Worker's own cron starts the outage capture.

   Outages are captured on a GitHub Actions runner (see outageLiveFetch), and
   GitHub's scheduler turned out not to be a clock. Measured on this
   repository's own scheduled runs, 16 October: a median of 199 minutes
   late, the worst 580, and about a third of the expected runs never
   started at all -- GitHub delays and drops scheduled runs under load. A
   capture "every half hour" on that scheduler is every few hours in
   practice, and since the Worker no longer fetches outages itself, the
   dashboard would quietly go hours stale.

   A workflow_dispatch -- the API equivalent of pressing "Run workflow" --
   starts promptly, and this cron fires every two minutes without fail. So
   the cron asks GitHub to run the capture: every half hour from 6am to 9pm
   AEST, every two hours overnight. One small request, no parsing.

   It needs GITHUB_DISPATCH_TOKEN, a Worker SECRET (never a var, never in
   the repo): a fine-grained GitHub token for this one repository with
   Actions read/write and nothing else. Without it this does nothing, and
   the workflow's own schedule remains the only trigger. The token is sent
   to api.github.com and nowhere else, and never written into any log or
   response -- the record kept is the time, the HTTP status, and GitHub's
   error text if there is one. */
const CAPTURE_DISPATCH = {
  repo: 'laceywoodsuncorp/DREC-2.0',
  workflow: 'capture-outages.yml',
  ref: 'claude/news-feed-loading-yx55qa'
};
/* In ticks, derived from the period -- the same rule as GDELT_EVERY_TICKS,
   because a tick count written out silently changes meaning when the cron
   does. */
const CAPTURE_DAY_EVERY_TICKS = Math.max(1, Math.round(30 * 60000 / CRON_PERIOD_MS));
const CAPTURE_NIGHT_EVERY_TICKS = Math.max(1, Math.round(120 * 60000 / CRON_PERIOD_MS));
const CAPTURE_DISPATCH_LOG_URL = 'https://drec-cache.internal/capture-dispatch-log';

/* 6:00am-8:59pm AEST is 20:00-10:59 UTC. AEST rather than local daylight
   time, matching the workflow's schedule; over summer Sydney and Melbourne
   read it an hour later. */
function captureDue(tick, nowMs) {
  const h = new Date(nowMs).getUTCHours();
  const daytime = h >= 20 || h <= 10;
  return tick % (daytime ? CAPTURE_DAY_EVERY_TICKS : CAPTURE_NIGHT_EVERY_TICKS) === 0;
}

async function dispatchCapture(env, nowMs) {
  const repo = (env && env.CAPTURE_REPO) || CAPTURE_DISPATCH.repo;
  const ref = (env && env.CAPTURE_REF) || CAPTURE_DISPATCH.ref;
  const url = 'https://api.github.com/repos/' + repo + '/actions/workflows/'
    + CAPTURE_DISPATCH.workflow + '/dispatches';
  let status = 0, error = '';
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + captureRefreshToken(env),
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        /* GitHub refuses API requests without a User-Agent. */
        'User-Agent': 'drec-oncall-updates-site',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ ref })
    });
    status = res.status;
    /* 204 is success. Anything else keeps GitHub's own words, which say
       whether the token expired, lacks the permission, or the workflow
       moved -- the three ways this is expected to break. */
    if (status !== 204) error = (await res.text()).slice(0, 200);
  } catch (e) { error = String(e && e.message || e).slice(0, 200); }
  try {
    const cached = await readSharedCache(CAPTURE_DISPATCH_LOG_URL);
    let log = [];
    if (cached) { try { log = await cached.response.json(); } catch (e) { log = []; } }
    if (!Array.isArray(log)) log = [];
    log = [{ at: new Date(nowMs).toISOString(), status, error: error || undefined }].concat(log).slice(0, 8);
    await writeSharedCache(CAPTURE_DISPATCH_LOG_URL, JSON.stringify(log));
  } catch (e) { /* bookkeeping must never break the cron */ }
  return { status, error };
}

/* The gaps between consecutive firings, in seconds, so the answer is a
   number rather than a list of timestamps to subtract by hand. */
function cronLogReport(log) {
  const out = {};
  for (const [cron, entry] of Object.entries(log || {})) {
    const times = (entry.firings || []).map((t) => Date.parse(t)).filter((n) => isFinite(n));
    const gaps = [];
    for (let i = 0; i + 1 < times.length; i++) gaps.push(Math.round((times[i] - times[i + 1]) / 1000));
    out[cron] = {
      firings: entry.firings || [],
      count: entry.count || 0,
      gapsSeconds: gaps,
      medianGapSeconds: gaps.length
        ? gaps.slice().sort((a, b) => a - b)[Math.floor(gaps.length / 2)] : null,
      lastFiredAt: (entry.firings || [])[0] || null
    };
  }
  return out;
}

async function readSharedCache(cacheUrl) {
  const cached = await caches.default.match(cacheUrl);
  if (!cached) return null;
  const fetchedAt = Number(cached.headers.get('X-Fetched-At') || 0);
  return { response: cached, ageSeconds: (Date.now() - fetchedAt) / 1000 };
}

async function writeSharedCache(cacheUrl, bodyText, contentType) {
  const stored = new Response(bodyText, {
    status: 200,
    headers: {
      'Content-Type': contentType || 'application/json',
      'Cache-Control': 'public, max-age=' + CACHE_ENTRY_LIFETIME_SECONDS,
      'X-Fetched-At': String(Date.now())
    }
  });
  await caches.default.put(cacheUrl, stored.clone());
  return stored;
}

function respondFromCache(cached) {
  return new Response(cached.response.body, {
    status: 200,
    headers: {
      'Content-Type': cached.response.headers.get('content-type') || 'application/json',
      'Cache-Control': 'no-store',
      'X-Cache-Age': String(Math.round(cached.ageSeconds)),
      /* Which code is answering, as opposed to how old the answer is.
         "Did my change deploy?" and "has the cron refreshed since it did?"
         are separate questions and they get separate headers: the build
         stamp is set when the response is written, so it reflects the
         running Worker even when the body it is serving predates it. */
      'X-Worker-Build': WORKER_BUILD
    }
  });
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

/* Does the actual GDELT fetch and, on success, writes the shared cache.
   Called from both the scheduled cron tick (the normal case) and
   handleGdelt()'s cold-start bootstrap fetch. On failure it just leaves
   whatever's already cached untouched -- a failed refresh means visitors
   keep seeing the last known-good result instead of an error.
   Retries up to 3 times, 5 seconds apart, specifically on a 429 -- GDELT's
   429 body literally says "limit requests to one every 5 seconds", and in
   practice it has been rejecting close to every single attempt from
   Cloudflare's shared outbound IP range regardless of how infrequently we
   ask, which meant the cache could go indefinitely without ever being
   written even with the 5-minute cron in place. A 429 comes back fast (not
   a timeout), so a few retries here only cost a few seconds -- and it's
   time spent in the background (a cron tick, or rarely a cold start),
   never on a warm visitor's request. */
async function refreshGdeltCache() {
  const target = buildGdeltUrl();
  let lastFailure = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const ctrl = new AbortController();
    /* 15s, not 8s: GDELT has been observed taking 10-16s just to return an
       error response during slow periods, so 8s was aborting before GDELT
       had any real chance to succeed. */
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const upstream = await fetch(target, { headers: { 'User-Agent': 'NewsRadar/1.0' }, signal: ctrl.signal });
      if (upstream.ok) {
        const body = await upstream.text();
        const stored = await writeSharedCache(GDELT_CACHE_URL, body, upstream.headers.get('content-type'));
        return { ok: true, stored };
      }
      lastFailure = { ok: false, status: upstream.status, body: await upstream.text() };
      if (upstream.status !== 429 || attempt === 3) return lastFailure;
    } catch (err) {
      return { ok: false, error: err.message }; // don't retry network/timeout errors, only explicit 429s
    } finally {
      clearTimeout(timer);
    }
    await sleep(5000);
  }
  return lastFailure;
}
const GDELT_CACHE_URL = 'https://newsradar-internal-cache.example/gdelt';

async function handleGdelt() {
  const cached = await readSharedCache(GDELT_CACHE_URL);
  if (cached) return respondFromCache(cached);

  /* No cache at all yet -- a fresh deploy before the first cron tick, or the
     cron has been disabled. Bootstrap with one live fetch so the site isn't
     broken while waiting; every subsequent request will hit the cache this
     writes. */
  const result = await refreshGdeltCache();
  if (result.ok) {
    return new Response(result.stored.body, {
      status: 200,
      headers: { 'Content-Type': result.stored.headers.get('content-type'), 'Cache-Control': 'no-store' }
    });
  }
  if (result.error) return new Response('Upstream fetch failed: ' + result.error, { status: 502 });
  return new Response(result.body, {
    status: result.status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}

/* ============================================================
   NEWS -- straight from the outlets' own RSS feeds
   ============================================================
   GDELT (above) is kept as a fallback, but it can no longer be the primary
   source. It rate-limits per client IP, and a Worker goes out through
   Cloudflare's shared egress range, so we are competing for that budget with
   every other Cloudflare customer calling GDELT. In practice it rejects
   almost every attempt with 429 regardless of how infrequently we ask --
   pre-warming on a cron and retrying on 429 both helped and neither fixed
   it, because the limit isn't ours to stay under. When the cache eventually
   expired with no successful refresh behind it, the page fell all the way
   back to the hard-coded sample headlines, which is how a visitor ended up
   reading month-old articles presented as today's news.

   Reading each outlet's own RSS feed removes the middleman: no key, no
   shared quota, no single point of failure. These are merged rather than
   tried in sequence -- one outlet being down costs its share of the
   coverage, not the whole feed -- and per-feed status travels with the
   payload so a silently-dead source is visible rather than just meaning
   fewer articles. */
/* Sources. Grouped by role rather than alphabetically, because the mix is
   the point: national wires for breaking coverage, the capital-city
   mastheads, and regional papers so incidents outside the capitals surface
   at all -- a house fire in Ballarat or a flood in Tamworth rarely reaches a
   national feed, and those are exactly the events this dashboard is for.

   `priority: true` marks the feeds used to bootstrap a cold start (see
   handleNews) so a fresh deploy has content immediately rather than waiting
   for the shard rotation to come round.

   Feeds marked UNVERIFIED could not be confirmed from this build environment
   (no outbound access to these hosts). They follow each publisher's usual
   pattern; any that are wrong show up as a failed feed in /api/news with the
   HTTP status, and cost nothing else. */
const NEWS_FEEDS = [
  /* --- national / wire --- */
  { name: 'ABC News', domain: 'abc.net.au', group: 'national', url: 'https://www.abc.net.au/news/feed/51120/rss.xml', priority: true },
  { name: 'ABC News', domain: 'abc.net.au', group: 'national', url: 'https://www.abc.net.au/news/feed/10719986/rss.xml', priority: true },
  { name: 'SBS News', domain: 'sbs.com.au', group: 'national', url: 'https://www.sbs.com.au/news/feed', priority: true },
  /* Not `priority` any more. This address answers 404 -- measured, not
     suspected -- and priority feeds are the four a cold start fetches, so
     this one was spending a quarter of that budget on nothing. The feed is
     kept because the outlet is worth having and the right address is being
     looked for by autodiscovery (see scripts/probe-feeds.mjs); it just no
     longer displaces a feed that works. */
  { name: '9News', domain: '9news.com.au', group: 'national', url: 'https://www.9news.com.au/rss' },
  { name: '7NEWS', domain: '7news.com.au', group: 'national', url: 'https://7news.com.au/feed', priority: true },
  /* Back in now that the feed can be filtered by source -- anyone who doesn't
     want it can simply deselect it rather than it having to be dropped
     wholesale. */
  { name: 'news.com.au', domain: 'news.com.au', group: 'national', url: 'https://www.news.com.au/content-feeds/latest-news-national/' },
  /* Guardian Australia's own AU edition feed. It was dropped back when the
     source was GDELT, because a domain-scoped search pulled in the whole
     international site; this feed is already AU-scoped, so that objection
     doesn't apply. */
  { name: 'Guardian Australia', domain: 'theguardian.com', group: 'national', url: 'https://www.theguardian.com/au/rss', priority: true },
  /* The Australian is paywalled -- headlines and standfirsts come through,
     but following a link will hit the paywall unless the reader subscribes.
     UNVERIFIED URL. */
  { name: 'The Australian', domain: 'theaustralian.com.au', group: 'national', url: 'https://www.theaustralian.com.au/feed/' },
  { name: 'AAP', domain: 'aap.com.au', group: 'national', url: 'https://www.aap.com.au/feed/' },                                  // UNVERIFIED
  { name: 'The New Daily', domain: 'thenewdaily.com.au', group: 'national', url: 'https://thenewdaily.com.au/feed/' },             // UNVERIFIED
  { name: 'The Conversation AU', domain: 'theconversation.com', group: 'national', url: 'https://theconversation.com/au/articles.atom' },

  /* --- capital-city mastheads (Nine + Seven West) --- */
  { name: 'Sydney Morning Herald', domain: 'smh.com.au', group: 'capital', url: 'https://www.smh.com.au/rss/feed.xml', priority: true },
  { name: 'The Age', domain: 'theage.com.au', group: 'capital', url: 'https://www.theage.com.au/rss/feed.xml' },
  { name: 'Brisbane Times', domain: 'brisbanetimes.com.au', group: 'capital', url: 'https://www.brisbanetimes.com.au/rss/feed.xml' },
  { name: 'WAtoday', domain: 'watoday.com.au', group: 'capital', url: 'https://www.watoday.com.au/rss/feed.xml' },
  { name: 'The West Australian', domain: 'thewest.com.au', group: 'capital', url: 'https://thewest.com.au/rss' },                 // UNVERIFIED

  /* --- regional / local (Australian Community Media, /rss.xml pattern) --- */
  { name: 'The Canberra Times', domain: 'canberratimes.com.au', group: 'regional', url: 'https://www.canberratimes.com.au/rss.xml' },
  { name: 'Newcastle Herald', domain: 'newcastleherald.com.au', group: 'regional', url: 'https://www.newcastleherald.com.au/rss.xml' },
  { name: 'Illawarra Mercury', domain: 'illawarramercury.com.au', group: 'regional', url: 'https://www.illawarramercury.com.au/rss.xml' },
  { name: 'The Examiner (Launceston)', domain: 'examiner.com.au', group: 'regional', url: 'https://www.examiner.com.au/rss.xml' },
  { name: 'The Advocate (Burnie)', domain: 'theadvocate.com.au', group: 'regional', url: 'https://www.theadvocate.com.au/rss.xml' },
  { name: 'The Border Mail', domain: 'bordermail.com.au', group: 'regional', url: 'https://www.bordermail.com.au/rss.xml' },
  { name: 'The Courier (Ballarat)', domain: 'thecourier.com.au', group: 'regional', url: 'https://www.thecourier.com.au/rss.xml' },
  { name: 'Bendigo Advertiser', domain: 'bendigoadvertiser.com.au', group: 'regional', url: 'https://www.bendigoadvertiser.com.au/rss.xml' },
  { name: 'Northern Daily Leader (Tamworth)', domain: 'northerndailyleader.com.au', group: 'regional', url: 'https://www.northerndailyleader.com.au/rss.xml' },
  { name: 'The Daily Advertiser (Wagga)', domain: 'dailyadvertiser.com.au', group: 'regional', url: 'https://www.dailyadvertiser.com.au/rss.xml' },
  { name: 'Central Western Daily (Orange)', domain: 'centralwesterndaily.com.au', group: 'regional', url: 'https://www.centralwesterndaily.com.au/rss.xml' },
  { name: 'The Land (rural NSW)', domain: 'theland.com.au', group: 'regional', url: 'https://www.theland.com.au/rss.xml' },

  /* --- trade press for the insurance category --- */
  /* VERIFIED by autodiscovery, not guessed. The site's homepage declares
       <link rel="alternate" type="application/rss+xml"
             title="Insurance News" href="/rss/all">
     and fetching it returns 200 with 20 items. The probe output is in
     data/feed-probe.json.

     It was '/rss/all-news' for a long time, which 404s. A feed that 404s
     does not announce itself -- the source simply contributes nothing and
     the list looks a little thin -- so this was invisible until someone
     noticed insurance stories had stopped appearing. Twice now. Hence
     test/feed_url.test.mjs, which fails if it ever goes back. */
  /* Fetched on a cold start, despite sitting near the end of this list.
     It is the ONLY source for the Insurance category, so without it that
     chip reads (0) in every location until the slow top-up eventually
     reaches position 29 of 30 -- and on a dashboard built for an insurer,
     Insurance is a primary category rather than a long-tail one. Observed
     live as "Insurance (3)" while 25 of 30 sources were returning articles. */
  { name: 'insuranceNEWS', domain: 'insurancenews.com.au', group: 'trade', url: 'https://www.insurancenews.com.au/rss/all', priority: true, bootstrapAlways: true },
  /* Insurance Business Australia. VERIFIED (scripts/probe-suncorp-news.mjs,
     2 Dec 2026): answers with 71 items, and carried "Whistleblower alleges
     Suncorp rewarded staff for cutting claims payouts" -- a story none of the
     general feeds had. Added because of that, as a second trade source. */
  { name: 'Insurance Business', domain: 'insurancebusinessmag.com', group: 'trade', url: 'https://www.insurancebusinessmag.com/au/rss/' },

  /* --- business sections ---
     Reported: a major Suncorp story -- ABC's "Suncorp accused of 'making a
     mockery' of people's pain as profit culture exposed" -- never reached
     the list. Company and insurer stories are business-section news and are
     often not in an outlet's general feed at all. All VERIFIED by the same
     probe: each answers 200 with 20-25 items. */
  { name: 'ABC Business', domain: 'abc.net.au', group: 'business', url: 'https://www.abc.net.au/news/feed/51892/rss.xml' },
  { name: 'AFR', domain: 'afr.com', group: 'business', url: 'https://www.afr.com/rss/feed.xml' },
  { name: 'SMH Business', domain: 'smh.com.au', group: 'business', url: 'https://www.smh.com.au/rss/business.xml' },
  /* Suncorp is headquartered in Brisbane; its local masthead's business
     section covers it most. */
  { name: 'Brisbane Times Business', domain: 'brisbanetimes.com.au', group: 'business', url: 'https://www.brisbanetimes.com.au/rss/business.xml' },

  /* --- world --- */
  /* Exempt from the client's AU-relevance filter, same as under GDELT. */
  { name: 'Al Jazeera', domain: 'aljazeera.com', group: 'world', url: 'https://www.aljazeera.com/xml/rss/all.xml', world: true, priority: true }
];

/* Stamped into /api/news so the page can tell whether the Worker serving it
   is the one that matches. Deploying the HTML without src/worker.js (or vice
   versa) has repeatedly looked like a code bug from the outside -- the page
   can now say which it is instead. Bump this whenever the news pipeline
   changes in a way the page depends on. */
const WORKER_BUILD = '2026-12-28-ica-24h';

/* Deliberately much wider than the 24h the page prefers to display. The page
   falls back to older headlines when nothing recent is available rather than
   showing an empty feed, so this is the pool it draws that fallback from --
   it needs enough depth to cover a quiet stretch or a spell where several
   outlets are unreachable. Age is shown per article either way, so older
   items are never mistaken for current ones. */
const NEWS_WINDOW_MS = 7 * 24 * 3600 * 1000;

function parseRssArticles(xml, feed) {
  const out = [];
  const all = xml.match(/<(?:item|entry)[\s>][\s\S]*?<\/(?:item|entry)>/gi) || [];
  /* Feeds are newest-first, and only the last day or so is ever displayed, so
     parsing the whole backlog is wasted CPU -- which matters here, see the
     sharding note on refreshNewsShard(). */
  const items = all.slice(0, MAX_ITEMS_PER_FEED);
  items.forEach((item) => {
    const tag = (name) => {
      const m = new RegExp('<' + name + '(?:\\s[^>]*)?>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?<\\/' + name + '>', 'i').exec(item);
      return m ? stripTags(m[1]) : '';
    };
    const title = tag('title');
    if (!title) return;
    /* RSS puts the URL in <link>text</link>; Atom uses <link href="..."/>
       with no closing tag, so the element parse returns nothing there. */
    let link = tag('link');
    if (!link) {
      const m = /<link[^>]*href="([^"]+)"/i.exec(item);
      link = m ? m[1].replace(/&amp;/g, '&') : '';
    }
    if (!link) return;

    const when = tag('pubDate') || tag('published') || tag('updated') || tag('dc:date');
    const pubMs = Date.parse(when);
    /* An undated item can't be aged or ordered, and dating it "now" would
       promote stale content to the top of the feed. Skipping it is visible
       in the per-feed count rather than silently wrong. */
    if (isNaN(pubMs)) return;

    const summary = tag('description') || tag('summary') || tag('content');
    out.push({
      title,
      url: link,
      domain: feed.domain,
      source: feed.name,
      group: feed.group,
      summary: summary && summary.length > 300 ? summary.slice(0, 300) + '…' : summary,
      pubMs,
      world: !!feed.world
    });
  });
  return out;
}

async function fetchFeedText(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const r = await fetch(url, { headers: FEED_REQUEST_HEADERS, signal: ctrl.signal, redirect: 'follow', cf: { cacheTtl: 0 } });
    if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
    return { ok: true, text: await r.text(), contentType: r.headers.get('content-type') || '' };
  } catch (err) {
    return { ok: false, error: err.name === 'AbortError' ? 'Timed out after 15s' : err.message };
  } finally {
    clearTimeout(timer);
  }
}

/* A cheap look at the first bytes before committing to a full regex parse.
   Probing candidate paths means most responses are ordinary HTML pages, and
   running the item regex over a whole news homepage is exactly the kind of
   CPU cost that has to stay off this Worker. */
function looksLikeFeed(text, contentType) {
  if (/(rss|atom|xml)/i.test(contentType || '')) return true;
  const head = String(text || '').slice(0, 1000);
  return /<\?xml|<rss[\s>]|<feed[\s>]|<channel[\s>]/i.test(head);
}

/* Publishers move their feeds and rarely redirect the old address. Rather
   than one configured guess per outlet, a failing feed is probed against the
   handful of paths publishers actually use. Ordered by how common they are,
   so the usual answer is found in the first couple of requests.
   This is what recovers, for example, a masthead whose sibling works on
   /rss/feed.xml while it serves /rss/feed -- a difference no amount of
   guessing from outside would reliably land on. */
const FEED_PATH_CANDIDATES = ['/rss', '/feed', '/rss.xml', '/rss/feed',
  '/feed.xml', '/rss/feed.xml', '/index.xml', '/atom.xml'];
/* Hard cap on probe requests per feed. The cron tick also refreshes the whole
   shard and all eight incident feeds, and a Worker invocation may make at most
   50 subrequests -- so this is a budget, not a preference. Two feeds probe per
   tick (MAX_DISCOVERIES_PER_TICK), giving ~12 probes plus ~8 shard fetches
   plus the incident feeds: comfortably inside the ceiling. */
const MAX_PATH_PROBES = 6;

function feedProbeUrls(feed) {
  /* Probe paths on the configured URL's own origin. That host is known to
     resolve -- the configured feed came back with an HTTP status, not a
     network error -- so spending half a small budget on www/non-www variants
     would just halve the number of paths actually tried. */
  let origin;
  try {
    origin = new URL(feed.url).origin;
  } catch (e) {
    origin = 'https://' + feed.domain;
  }
  return FEED_PATH_CANDIDATES.slice(0, MAX_PATH_PROBES).map((path) => origin + path);
}

/* Refreshing every feed in one go would parse ~28 XML documents in a single
   invocation, and the Workers free plan allows 10ms of CPU per invocation --
   fetch waiting time is free, but parsing is not. So the feeds are split into
   shards and each 5-minute cron tick refreshes one shard: roughly seven feeds
   per tick, every feed refreshed every 20 minutes. That is ample for a news
   feed, and keeps each tick well inside the budget.

   Each feed's parsed articles are cached individually, and the merged list is
   rebuilt from those caches -- so the merged view always reflects every feed,
   regardless of which shard last ran. */
const MAX_ITEMS_PER_FEED = 20;
/* How many of a feed's articles are kept between refreshes. Each refresh
   reads only the feed's current top 20, and used to REPLACE what was kept
   -- so a story that rolled out of a fast feed (ABC's moves within hours)
   vanished from the dashboard while still well inside the 7-day window.
   Reported: ABC's Suncorp story never reached the list. Now a refresh adds
   to what the feed had, newest first, inside the window, up to this many. */
export const FEED_HISTORY_MAX = 40;
export function withFeedHistory(fresh, previous, now) {
  const cutoff = (now || Date.now()) - NEWS_WINDOW_MS;
  const seen = new Set();
  const out = [];
  for (const a of fresh.concat(previous || [])) {
    if (!a || !a.url || seen.has(a.url) || !a.pubMs || a.pubMs < cutoff) continue;
    seen.add(a.url);
    out.push(a);
  }
  out.sort((x, y) => y.pubMs - x.pubMs);
  return out.slice(0, FEED_HISTORY_MAX);
}
const NEWS_SHARDS = 5;

/* Every feed's articles and the merged list live together in ONE record.

   Two reasons. First, correctness across locations: the Cloudflare Cache API
   is per-datacentre, so the colo the cron happens to run in gets a warm cache
   while every other colo serves visitors from an empty one -- which is how a
   reader can land on a thin feed even when the background refresh is working
   perfectly. Workers KV is globally replicated, so one background write is
   readable everywhere immediately.

   Second, cost: KV's free tier allows 1,000 writes a day. Writing 30 feeds
   separately on a 5-minute cron would be ~2,300 and blow through that,
   whereas one record per tick is 288. Reading it is one KV read per page load
   against a 100,000/day allowance. A single record also means a request does
   one JSON parse instead of thirty, which keeps it well inside the
   per-request CPU budget.

   KV is optional. Bind a namespace as NEWS_KV (see wrangler.jsonc) and it is
   used; without one this falls back to the Cache API and behaves as before,
   so nothing breaks while the binding is being set up. */
const NEWS_STATE_KEY = 'news-state-v1';
const NEWS_STATE_CACHE_URL = 'https://newsradar-internal-cache.example/news-state';

async function readNewsState(env) {
  if (env && env.NEWS_KV) {
    try {
      const v = await env.NEWS_KV.get(NEWS_STATE_KEY, 'json');
      if (v) return v;
    } catch (e) { /* fall through to the cache copy */ }
  }
  const cached = await readSharedCache(NEWS_STATE_CACHE_URL);
  if (cached) {
    try { return await cached.response.json(); } catch (e) { /* unreadable */ }
  }
  return null;
}

async function writeNewsState(env, state) {
  const body = JSON.stringify(state);
  if (env && env.NEWS_KV) {
    try { await env.NEWS_KV.put(NEWS_STATE_KEY, body); } catch (e) { /* cache copy still written */ }
  }
  /* Always keep the local cache copy too: it serves this colo without a KV
     round trip, and it is the whole mechanism when no namespace is bound. */
  await writeSharedCache(NEWS_STATE_CACHE_URL, body, 'application/json');
}

/* Finds an outlet's real feed URL by reading its homepage, the same way a
   feed reader does: publishers advertise their feeds with
   <link rel="alternate" type="application/rss+xml" href="...">.

   This exists because the configured URLs cannot be verified from the build
   environment -- outbound access to these hosts is blocked here -- so several
   were educated guesses at each publisher's usual pattern, and a guess that's
   wrong fails silently for that outlet forever. Discovery removes the
   guesswork: get it wrong and the site itself tells us the right answer.
   Only the document head is scanned, and only when the configured URL has
   already failed, so the cost is bounded. */
async function discoverFeedUrl(feed) {
  const home = 'https://' + feed.domain + '/';
  const res = await fetchFeedText(home);
  if (!res.ok) return null;

  /* Feed links live in <head>; scanning a whole news homepage would be a lot
     of regex work for nothing. */
  const headEnd = res.text.search(/<\/head>/i);
  const head = res.text.slice(0, headEnd > 0 ? headEnd : 60000);

  const candidates = [];
  (head.match(/<link[^>]*>/gi) || []).forEach((tag) => {
    if (!/type=["']?application\/(rss|atom)\+xml/i.test(tag)) return;
    const href = (/href=["']([^"']+)["']/i.exec(tag) || [])[1];
    if (!href) return;
    const title = (/title=["']([^"']*)["']/i.exec(tag) || [])[1] || '';
    try { candidates.push({ url: new URL(href, home).toString(), title }); } catch (e) { /* unusable href */ }
  });
  if (!candidates.length) return null;

  /* Prefer a general/latest feed over a section-specific one when the
     publisher advertises several. */
  const preferred = candidates.find((c) => /latest|top|all|news|home/i.test(c.title)) || candidates[0];
  return preferred.url;
}

/* Fetches and caches one feed. A failure deliberately keeps whatever articles
   were cached previously and just records the error alongside them, so a feed
   that blips doesn't vanish from the merged list.

   A configured URL that fails, or that responds but yields no articles at all
   (an HTML error page parses to zero items just as an empty feed does), falls
   through to discovery. Whatever discovery finds is remembered in this feed's
   own cache entry and tried first next time, so the homepage fetch happens
   once rather than every refresh. */
/* Refreshes one feed and returns its new state entry. Pure with respect to
   storage -- the caller collects the entries and writes the record once,
   rather than each feed writing separately. */
async function refreshOneFeed(feed, opts, previousEntry) {
  const allowDiscovery = !!(opts && opts.allowDiscovery);
  const previous = (previousEntry && previousEntry.articles) || [];
  const knownGood = (previousEntry && previousEntry.resolvedUrl) || null;

  const attempt = async (url) => {
    const res = await fetchFeedText(url);
    if (!res.ok) return { ok: false, error: res.error };
    if (!looksLikeFeed(res.text, res.contentType)) {
      return { ok: false, error: 'Not a feed — got ' + (/^\s*</.test(res.text) ? 'an HTML page' : 'unrecognised content') };
    }
    try {
      return { ok: true, articles: parseRssArticles(res.text, feed) };
    } catch (err) {
      return { ok: false, error: 'Parse failed: ' + err.message };
    }
  };

  const tried = [];
  let lastError = null, sawEmpty = false;

  /* A URL resolved on a previous run goes first -- it's the one known to work
     for this outlet. */
  const first = (knownGood && knownGood !== feed.url) ? [knownGood, feed.url] : [feed.url];
  for (const url of first) {
    tried.push(url);
    const r = await attempt(url);
    if (r.ok && r.articles.length) {
      /* `discovered` means "this is not the configured URL", not "found on
         this run" -- once a resolved URL is stored it gets tried first and
         would otherwise look like an ordinary success, losing the very fact
         that makes it worth folding back into NEWS_FEEDS. */
      return { articles: withFeedHistory(r.articles, previous), resolvedUrl: url,
        discovered: url !== feed.url || undefined, fetchedAt: Date.now() };
    }
    if (r.ok) sawEmpty = true; else lastError = r.error;
  }

  if (allowDiscovery) {
    const candidates = [];
    const advertised = await discoverFeedUrl(feed);
    if (advertised) candidates.push(advertised);
    feedProbeUrls(feed).forEach((u) => candidates.push(u));

    for (const url of candidates) {
      if (tried.indexOf(url) !== -1) continue;
      tried.push(url);
      const r = await attempt(url);
      if (r.ok && r.articles.length) {
        return { articles: withFeedHistory(r.articles, previous), resolvedUrl: url, discovered: true, fetchedAt: Date.now() };
      }
    }
  }

  /* Nothing worked. Keep whatever articles were already there and record why,
     distinguishing "the request failed" from "it answered but had nothing we
     could read" -- those need different fixes and shouldn't look the same. */
  return {
    articles: previous,
    resolvedUrl: knownGood || undefined,
    lastError: lastError || (sawEmpty ? 'Responded, but no articles could be read from it' : 'Unavailable'),
    triedUrls: tried,
    checkedAt: Date.now()
  };
}

/* The merged list is capped, newest first -- which, with a week of history
   per feed, is about the last day. Insurance stories are kept for the whole
   window regardless: on a dashboard built for an insurer, a two-day-old
   story about Suncorp or a peer is still the news, and the page shows it.
   The test is deliberately broad; the page's own classifier decides what
   each story is. */
const INSURANCE_NEWS_RE = /insur|suncorp|\baami\b|\bgio\b|\bapia\b|shannons|bingle|\bvero\b|\biag\b|\bqbe\b|allianz|\byoui\b|hollard|budget direct|\bcgu\b|afca|policyholder|underwrit/i;
export function capKeepingInsurance(articles, cap) {
  const head = articles.slice(0, cap);
  const extra = articles.slice(cap).filter((a) => INSURANCE_NEWS_RE.test(a.title + ' ' + (a.summary || '')));
  return head.concat(extra);
}

/* Builds the merged, de-duplicated article list from the per-feed entries. */
function buildMergedNews(feedState) {
  const entries = NEWS_FEEDS.map((feed) => {
    const e = (feedState && feedState[feed.url]) || null;
    const articles = (e && e.articles) || [];
    return {
      name: feed.name, url: feed.url, group: feed.group,
      ok: !!(e && !e.lastError),
      /* Never tried here yet is not the same as tried and failed: on the
         Cache API a fresh datacentre starts with every feed pending, and
         showing those as "unavailable" makes a warming location look like a
         broken one. */
      pending: e ? undefined : true,
      count: articles.length,
      error: e ? e.lastError : 'Not fetched in this location yet',
      resolvedUrl: e ? e.resolvedUrl : undefined,
      discovered: e ? e.discovered : undefined,
      triedUrls: e ? e.triedUrls : undefined,
      articles
    };
  });

  const cutoff = Date.now() - NEWS_WINDOW_MS;
  const seenUrl = new Set();
  const seenTitle = new Set();
  const articles = [];
  entries.forEach((entry) => {
    entry.articles.forEach((a) => {
      if (!a || !a.pubMs || a.pubMs < cutoff || a.pubMs > Date.now() + 3600000) return;
      if (seenUrl.has(a.url)) return;
      /* The same story syndicated across outlets, or an outlet's own duplicate
         or AMP entry, would otherwise appear several times -- common now that
         metro and regional papers are both in the mix. */
      const key = String(a.title).trim().toLowerCase().replace(/[^\w\s]/g, '').replace(/\s+/g, ' ');
      if (seenTitle.has(key)) return;
      seenUrl.add(a.url);
      seenTitle.add(key);
      articles.push(a);
    });
  });
  articles.sort((a, b) => b.pubMs - a.pubMs);

  return {
    build: WORKER_BUILD,
    feedCount: NEWS_FEEDS.length,
    articles: capKeepingInsurance(articles, 300),
    feeds: entries.map((e) => ({ name: e.name, url: e.url, group: e.group, ok: e.ok, count: e.count,
      pending: e.pending, error: e.error, resolvedUrl: e.resolvedUrl,
      discovered: e.discovered, triedUrls: e.triedUrls })),
    fetchedAt: Date.now(),
    newestPubMs: articles.length ? articles[0].pubMs : null
  };
}

/* Refreshes one shard's feeds, then rewrites the record. */
/* One per tick, not two. Each discovery costs a homepage fetch plus up to
   MAX_PATH_PROBES probes -- seven subrequests -- which made it the most
   expensive thing on a tick by some margin, and the invocation has a hard
   ceiling of 50 to share with the incident and outage refreshes. The
   rotation still walks the whole shard, just a step at a time. */
const MAX_DISCOVERIES_PER_TICK = 1;
async function refreshNewsShard(shard, tick, env) {
  const state = (await readNewsState(env)) || { feeds: {} };
  state.feeds = state.feeds || {};

  const due = NEWS_FEEDS.filter((_, i) => i % NEWS_SHARDS === shard);
  /* Offset by how many times THIS shard has run, not by the raw tick. A shard
     only runs every NEWS_SHARDS ticks, so a raw-tick offset advances by
     (NEWS_SHARDS * budget) each time -- which for a shard of 8 feeds and a
     budget of 2 is a step of 8, i.e. no movement at all. Counting the shard's
     own runs advances the window by exactly the budget, so it walks the whole
     list regardless of its length. */
  const runNo = Math.floor((tick || 0) / NEWS_SHARDS);
  const offset = (runNo * MAX_DISCOVERIES_PER_TICK) % (due.length || 1);
  const allowed = new Set();
  for (let k = 0; k < Math.min(MAX_DISCOVERIES_PER_TICK, due.length); k++) {
    allowed.add((offset + k) % due.length);
  }

  const results = await Promise.all(due.map((f, i) =>
    refreshOneFeed(f, { allowDiscovery: allowed.has(i) }, state.feeds[f.url])));
  due.forEach((f, i) => { state.feeds[f.url] = results[i]; });

  state.merged = buildMergedNews(state.feeds);
  state.updatedAt = Date.now();
  await writeNewsState(env, state);
  return state.merged;
}

/* Cold start only, on a visitor's request: fetch just enough to put something
   on the page, and nothing more. A handful of feeds with no discovery -- this
   runs inside a request's CPU budget, and the top-up below fills in the rest.

   One feed per outlet. Taking the first N priority feeds in list order spent
   two of three slots on ABC (it has two feeds), so a cold start that also lost
   SBS produced a page of nothing but ABC. */
const BOOTSTRAP_FEED_LIMIT = 4;
function bootstrapFeeds() {
  const seen = new Set();
  const picked = [];
  /* Taken first, regardless of position. Selecting purely by list order gave
     the whole cold start to the national outlets and left a category with a
     single source showing nothing at all -- which reads as "no insurance
     news today" rather than "not fetched yet". */
  for (const feed of NEWS_FEEDS) {
    if (!feed.bootstrapAlways || seen.has(feed.domain)) continue;
    seen.add(feed.domain);
    picked.push(feed);
  }
  for (const feed of NEWS_FEEDS) {
    if (!feed.priority || seen.has(feed.domain)) continue;
    seen.add(feed.domain);
    picked.push(feed);
    if (picked.length >= BOOTSTRAP_FEED_LIMIT) break;
  }
  return picked;
}

async function bootstrapNews(env) {
  const state = (await readNewsState(env)) || { feeds: {} };
  state.feeds = state.feeds || {};
  const primary = bootstrapFeeds();
  const results = await Promise.all(primary.map((f) =>
    refreshOneFeed(f, { allowDiscovery: false }, state.feeds[f.url])));
  primary.forEach((f, i) => { state.feeds[f.url] = results[i]; });
  state.merged = buildMergedNews(state.feeds);
  state.updatedAt = Date.now();
  await writeNewsState(env, state);
  return state.merged;
}

/* The record is only as complete as whatever filled it in. With NEWS_KV bound
   the cron fills it once for everywhere; on the Cache API it can only warm the
   datacentre it happened to run in, so a reader routed anywhere else sees what
   the cold-start bootstrap managed -- and sees only that, indefinitely, since
   handleNews serves any non-empty record without looking further. That is the
   difference between a feed of four outlets and a feed of thirty.

   So every request advances the record a little, after its response has gone
   out: feeds never fetched in this location first, then the stalest. Rate
   limited, so a busy location does this about once a minute rather than once
   per visitor -- which walks the whole list in roughly the ten minutes the
   cron rotation would take anyway. */
/* Two speeds, because filling a cold record and keeping a warm one fresh are
   different jobs. Filling is a race the visitor is watching -- they are
   looking at a spinner until it finishes -- so it runs in big steps with
   barely any gap. Refreshing is housekeeping nobody is waiting on, so it goes
   back to a slow trickle. At the cold rate a thirty-feed list is complete in
   about twenty seconds of polling; at the warm rate a feed is re-read every
   fifteen minutes or so. */
const TOPUP_FEEDS_COLD = 6;
const TOPUP_FEEDS_WARM = 3;
const TOPUP_INTERVAL_COLD_MS = 3 * 1000;
const TOPUP_INTERVAL_WARM_MS = 60 * 1000;
const TOPUP_STALE_MS = 15 * 60 * 1000;

/* Cold means at least one feed has never been fetched in this location -- not
   "the record is old". A record where everything has been tried once is warm
   even if all of it is now stale. */
function newsRecordIsCold(state) {
  const feeds = (state && state.feeds) || {};
  return NEWS_FEEDS.some((f) => !feeds[f.url]);
}

function feedsNeedingTopUp(state, limit) {
  const now = Date.now();
  const due = [];
  NEWS_FEEDS.forEach((feed) => {
    const entry = state.feeds[feed.url];
    if (!entry) { due.push({ feed, at: 0 }); return; }
    const at = entry.fetchedAt || entry.checkedAt || 0;
    if (now - at >= TOPUP_STALE_MS) due.push({ feed, at });
  });
  due.sort((a, b) => a.at - b.at);
  return due.slice(0, limit).map((d) => d.feed);
}

async function topUpNews(env) {
  const state = await readNewsState(env);
  if (!state) return;
  state.feeds = state.feeds || {};
  const cold = newsRecordIsCold(state);
  const now = Date.now();
  if (state.topUpAt && now - state.topUpAt < (cold ? TOPUP_INTERVAL_COLD_MS : TOPUP_INTERVAL_WARM_MS)) return;
  const due = feedsNeedingTopUp(state, cold ? TOPUP_FEEDS_COLD : TOPUP_FEEDS_WARM);
  if (!due.length) return;

  /* Two requests arriving together will both read, both refresh and the later
     write wins, losing the other's feeds until they come round again. Harmless
     at this cadence, and cheaper than coordinating. */
  state.topUpAt = now;
  const results = await Promise.all(due.map((f) =>
    refreshOneFeed(f, { allowDiscovery: false }, state.feeds[f.url])));
  due.forEach((f, i) => { state.feeds[f.url] = results[i]; });
  state.merged = buildMergedNews(state.feeds);
  state.updatedAt = Date.now();
  await writeNewsState(env, state);
}

/* Counts the feeds this location has actually tried, which is not the same as
   the number configured -- the gap is the whole cold-start story, so it goes
   in a header rather than staying invisible. */
function coveredFeedCount(state) {
  const feeds = (state && state.feeds) || {};
  return NEWS_FEEDS.filter((f) => feeds[f.url]).length;
}

async function handleNews(env, ctx) {
  const state = await readNewsState(env);
  if (state && state.merged && state.merged.articles && state.merged.articles.length) {
    /* Queued after the response, so the reader waits for none of it. */
    if (ctx && ctx.waitUntil) ctx.waitUntil(topUpNews(env).catch(() => {}));
    return new Response(JSON.stringify(state.merged), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'X-News-Age': String(Math.round((Date.now() - (state.updatedAt || 0)) / 1000)),
        'X-News-Store': (env && env.NEWS_KV) ? 'kv' : 'cache',
        'X-News-Feeds': coveredFeedCount(state) + '/' + NEWS_FEEDS.length
      }
    });
  }

  /* Nothing usable stored yet. Bootstrap a little, and never let a failure
     here take the route down -- the page handles an empty list gracefully and
     the cron will fill the record shortly. */
  let merged;
  try {
    merged = await bootstrapNews(env);
  } catch (err) {
    return new Response(JSON.stringify({
      build: WORKER_BUILD, articles: [], feeds: [],
      error: 'Cold-start bootstrap failed: ' + err.message
    }), { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  }
  if (!merged.articles.length) merged.warming = true; // cron hasn't populated the record yet
  return new Response(JSON.stringify(merged), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-News-Store': (env && env.NEWS_KV) ? 'kv' : 'cache',
      'X-News-Feeds': String(bootstrapFeeds().length) + '/' + NEWS_FEEDS.length
    }
  });
}

/* ============================================================
   INCIDENT FEEDS -- eight official government sources, no API key
   ============================================================
   This replaces the old emergencyapi.com dependency entirely. That service
   was a single point of failure behind an API key: when it stopped covering
   a state (or the key lapsed) that state's tab silently fell back to a
   stale hand-written snapshot, which is how "some states started failing"
   went unnoticed. Every source below is a keyless public government feed,
   fetched server-side so that:
     - there is no API key to expire, rotate or leak;
     - the browser never makes the cross-origin call itself, so neither CORS
       nor a corporate firewall's category blocking can break it (the old
       client-side fallbacks hit exactly that);
     - one state being down cannot affect the other seven.

   VIC, WA and NT are new here -- the old dashboard had no live source for
   them at all and only ever linked out to their official pages.

   IMPORTANT -- shape tolerance. NSW, QLD, SA and ACT were previously
   confirmed against real captured responses. VIC, WA, NT and TAS could not
   be verified from the build environment (outbound access to these hosts is
   blocked here), so rather than hard-coding a guessed field layout that
   would silently yield an empty list, those go through normaliseRecords()
   below, which probes a prioritised list of candidate field names against
   whatever shape actually comes back. When a feed parses to zero incidents
   the response carries a `diagnostics` block naming the keys that WERE
   present, so a schema drift shows up as a specific, fixable message rather
   than an empty tab. */

const INCIDENT_STATES = ['nsw', 'qld', 'vic', 'wa', 'sa', 'tas', 'nt', 'act'];

function incidentCacheUrl(state) {
  return 'https://newsradar-internal-cache.example/incidents/' + state;
}
const INCIDENTS_ALL_CACHE_URL = 'https://newsradar-internal-cache.example/incidents-all';

/* ---------- shared normalisation helpers ---------- */

/* Candidate field names per normalised field, in priority order, matched
   case-insensitively. Deliberately broad: these feeds are maintained by
   eight different agencies with no shared schema. */
const FIELD_CANDIDATES = {
  title: ['title', 'name', 'headline', 'webheadline', 'sourcetitle', 'incidentname',
    'location', 'location_name', 'locationname', 'locality', 'place', 'address', 'suburb'],
  /* Two different facts, and conflating them was making the dashboard invent
     warnings. An alert level is what an agency is telling the public to do --
     Advice, Watch and Act, Emergency Warning, and nothing else. A status is
     how the incident is behaving: GOING, CONTAINED, Under control, Patrol.
     Read as one field, SA's "GOING" came out as "Watch and Act", which is a
     formal instruction to prepare to leave that nobody issued, and every
     unrecognised status -- SAFE, Contained, All Clear, blank -- came out as
     "Advice", which is also a warning nobody issued. */
  alertLevel: ['alertlevel', 'warninglevel', 'alert', 'warning', 'category1'],
  status: ['status', 'currentstatus', 'incidentstatus', 'level', 'category'],
  type: ['type', 'incidenttype', 'eventtype', 'groupedtype', 'category2',
    'vehicletypedescription', 'subtype', 'class'],
  /* 'when' itself is here because the table reader keys its records by the
     normalised field name -- without it a scraped "Last updated" column would
     be found, mapped, and then dropped on the way out. */
  when: ['updated', 'lastupdate', 'lastupdated', 'last_update', 'pubdate', 'created',
    'datetime', 'reported', 'starttime', 'timestamp', 'date', 'time', 'when']
};

/* Lowercased-key view of an object so candidate lookups don't depend on each
   agency's capitalisation choices. */
function lowerKeyMap(obj) {
  const map = {};
  Object.keys(obj || {}).forEach((k) => {
    const lower = k.toLowerCase();
    map[lower] = obj[k];
    /* Also indexed with the separators removed, so one candidate name matches
       whichever convention a publisher chose: ESTIMATEDRESTORATIONTIME,
       estimated_restoration_time and estimatedRestorationTime are the same
       field, and open-data portals overwhelmingly use the snake_case form
       that a plain lowercase compare would miss. The exact key always wins,
       so nothing that already matched changes. */
    const squashed = lower.replace(/[^a-z0-9]/g, '');
    if (squashed && map[squashed] === undefined) map[squashed] = obj[k];
  });
  return map;
}

function pickField(lowered, kind) {
  const candidates = FIELD_CANDIDATES[kind] || [];
  for (const name of candidates) {
    const v = lowered[name];
    if (v === undefined || v === null) continue;
    if (typeof v === 'object') continue;
    const s = String(v).trim();
    if (s && s.toLowerCase() !== 'null') return s;
  }
  return '';
}

/* Pulls coordinates out of whichever of the several conventions a feed uses:
   a GeoJSON geometry, separate lat/lon fields, or SA's "lat,lon" string. */
/* Reduces any GeoJSON geometry to a single point: a Point as itself, a line
   or polygon to its first vertex, a GeometryCollection to the first of its
   members that yields one.

   Victoria needs the collection case and a nested-array case. Its features
   carry {type: 'GeometryCollection', geometries: [...]}, which has no
   `coordinates` of its own, so the old check failed and the fallbacks looked
   for lat/lon columns VicEmergency does not publish -- leaving every
   Victorian incident without a position. On a map that reads as Victoria
   having nothing happening, which is the failure mode this whole file keeps
   running into: absent data looking like calm. */
function geometryPoint(geometry, depth = 0) {
  if (!geometry || typeof geometry !== 'object' || depth > 4) return null;
  if (Array.isArray(geometry.geometries)) {
    for (const g of geometry.geometries) {
      const p = geometryPoint(g, depth + 1);
      if (p) return p;
    }
    return null;
  }
  /* A whole FeatureCollection, which is how WA nests its warning footprint
     under `geo-source`. Handled here so callers can pass the container and
     not have to know which GeoJSON wrapper an agency chose. */
  if (Array.isArray(geometry.features)) {
    for (const f of geometry.features) {
      const p = geometryPoint(f && f.geometry, depth + 1);
      if (p) return p;
    }
    return null;
  }
  let c = geometry.coordinates;
  /* Walk into nested rings until the first pair of numbers. A polygon is
     [[[lon,lat],...]], a line is [[lon,lat],...], a point is [lon,lat]. */
  let guard = 0;
  while (Array.isArray(c) && Array.isArray(c[0]) && guard++ < 4) c = c[0];
  if (Array.isArray(c) && isFinite(c[0]) && isFinite(c[1])) {
    return { lon: Number(c[0]), lat: Number(c[1]) }; // GeoJSON is [lon, lat]
  }
  return null;
}

function pickCoords(record, geometry) {
  const fromGeometry = geometryPoint(geometry);
  if (fromGeometry) return fromGeometry;
  const lowered = lowerKeyMap(record);
  /* Opendatasoft carries the point as a nested object (geo_point_2d), not as
     two columns -- so check that before falling back to flat lat/lon. */
  for (const key of ['geopoint2d', 'geopoint', 'point', 'coordinates', 'geometry']) {
    const nested = lowered[key];
    if (nested && typeof nested === 'object' && !Array.isArray(nested) &&
        isFinite(nested.lat) && isFinite(nested.lon)) {
      return { lat: Number(nested.lat), lon: Number(nested.lon) };
    }
  }
  const latRaw = lowered.lat !== undefined ? lowered.lat : lowered.latitude;
  const lonRaw = lowered.lon !== undefined ? lowered.lon
    : (lowered.lng !== undefined ? lowered.lng : lowered.longitude);
  if (isFinite(latRaw) && isFinite(lonRaw) && latRaw !== '' && lonRaw !== '') {
    return { lat: Number(latRaw), lon: Number(lonRaw) };
  }
  const combined = lowered.location;
  if (typeof combined === 'string' && combined.includes(',')) {
    const parts = combined.split(',');
    if (parts.length === 2 && isFinite(parts[0].trim()) && isFinite(parts[1].trim())) {
      return { lat: Number(parts[0].trim()), lon: Number(parts[1].trim()) };
    }
  }
  return {};
}

/* Feeds report time as ISO strings, epoch milliseconds, epoch seconds, or an
   already-formatted local string. Keep the raw value for display, and add an
   ISO form whenever one can actually be derived so the browser can render it
   in the visitor's own timezone. Never invents a timestamp it can't parse. */
/* The date part of an Australian operator's local timestamp, whichever of
   the shapes they publish:

     "31/05/2026 12:08 PM"      Western Power        day/month/year, time after
     "9/24/2026 6:05:00 AM"     Evoenergy            month/day/year
     "17:00 16-10-2026"         CitiPower/Powercor   time FIRST, dashes

   The dash form is the one that bites. Date.parse reads "05-11-2026" as 11
   May -- month first -- and "16-10-2026" not at all, so every date in the
   first twelve days of a month comes back confidently wrong and the rest
   come back empty. Measured, not assumed: "07:00 05-11-2026" parsed to
   2026-05-11. Fed into the staleness filter, a CitiPower outage on 5
   November would have been read as six months old and dropped.

   Day first, as these operators write it; month first only when day-first
   is not a real calendar date, which is how Evoenergy's 9/24 still reads.
   A leading four-digit year (ISO) never matches, so real timestamps are left
   to Date.parse, which handles them correctly. Returns null for anything it
   does not recognise -- including an impossible date like 31/02. */
/* ISO 8601's compact ("basic") form -- "20261020T080000+08:00" -- to the
   extended form Date.parse accepts.

   Western Power's own website API writes its times this way. That source is
   third in its list, behind two ArcGIS queries, and on a GitHub runner the
   ArcGIS queries failed and this one answered: 145 rows whose dates
   Date.parse returned NaN for, so not one could be called upcoming or
   stale, and every scheduled job -- next week's included -- counted as a
   live fault. 14,801 "customers off" in WA where the true figure was about
   eighty. Unlike the local d/m/y forms this one carries its zone, so it is
   an absolute time and safe to convert. */
function expandBasicIso(raw) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/.exec(String(raw || '').trim());
  if (!m) return null;
  let zone = m[7] || '';
  if (zone && zone !== 'Z' && zone.indexOf(':') === -1) zone = zone.slice(0, 3) + ':' + zone.slice(3);
  return m[1] + '-' + m[2] + '-' + m[3] + 'T' + m[4] + ':' + m[5] + ':' + (m[6] || '00') + zone;
}

const LOCAL_DATE_RE = /\b(\d{1,2})[\/-](\d{1,2})[\/-](\d{2,4})\b/;
function parseLocalDateParts(raw) {
  const text = raw ? String(raw).trim() : '';
  const dm = LOCAL_DATE_RE.exec(text);
  if (!dm) return null;
  const a = Number(dm[1]), b = Number(dm[2]);
  let year = Number(dm[3]);
  if (year < 100) year += 2000;
  /* The time may sit before or after the date. Searched outside the date
     itself, which carries no colon, so the two cannot be confused. */
  const tm = /\b(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?/i.exec(text);
  let hour = null, minute = null;
  if (tm) {
    hour = Number(tm[1]); minute = Number(tm[2]);
    if (tm[3]) { const pm = /pm/i.test(tm[3]); if (hour === 12) hour = pm ? 12 : 0; else if (pm) hour += 12; }
  }
  const valid = (day, month) => {
    if (month < 1 || month > 12 || day < 1 || day > 31) return false;
    const d = new Date(Date.UTC(year, month - 1, day));
    return d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
  };
  let day, month;
  if (valid(a, b)) { day = a; month = b; }
  else if (valid(b, a)) { day = b; month = a; }
  else return null;
  return { year, month, day, hour, minute, hasTime: hour !== null };
}

function normaliseWhen(raw) {
  const out = { when: raw ? String(raw).trim() : '' };
  if (!out.when) return out;
  let ms = null;
  if (/^\d{13}$/.test(out.when)) ms = Number(out.when);
  else if (/^\d{10}$/.test(out.when)) ms = Number(out.when) * 1000;
  else if (LOCAL_DATE_RE.test(out.when)) {
    /* Dashes as well as slashes: Date.parse reads "05-11-2026" as 11 May,
       the same transposition described below, just with a different
       separator -- see parseLocalDateParts. */
    /* Australian sources write the day first, and Date.parse reads d/m/y as
       US month-first: "09/03/2026" is 3 March here and comes back as 3
       September. A silently wrong date is worse than no date, and the raw
       string is already shown, so this deliberately emits no ISO rather than
       a confident wrong one. It cannot be fixed by reordering either -- these
       strings carry no timezone, and guessing AEST vs AEDT would shift every
       time by an hour for half the year. Feeds with a real timestamp (the
       open data APIs, the GeoJSON files) are unaffected. */
    return out;
  } else {
    const parsed = Date.parse(expandBasicIso(out.when) || out.when);
    if (!isNaN(parsed)) ms = parsed;
  }
  if (ms !== null && isFinite(ms)) out.whenIso = new Date(ms).toISOString();
  return out;
}

/* Roughly when a date string means, for deciding whether a record is old.

   normaliseWhen deliberately emits no ISO for a d/m/y string. Its reason is
   worth reading closely, because it is narrower than it first appears: the
   strings carry no timezone, so guessing AEST against AEDT would shift
   every displayed time by an hour for half the year. That is a statement
   about the HOUR. On the day it is explicit that Australian sources write
   the day first.

   This asks a much cruder question -- is this record days old? -- and an
   hour either way cannot change that answer. So it reads these the way the
   feeds are documented to write them, day first, and falls back to a
   month-first reading only when day-first is not a real calendar date.
   Every operator configured in OUTAGE_NETWORKS is an Australian
   distributor, which is what makes that convention safe to apply here and
   not something to reuse on a feed from elsewhere.

   The alternative, taking whichever reading is latest so nothing is ever
   dropped on an ambiguity, was tried first and is too weak to do the job:
   "12/10/2026" would be read as December and a record four days stale
   would survive for another two months. The threshold below is what
   provides the safety margin instead, and it is two days wide.

   Western Power is why any of this matters. Its layer holds 124 records,
   121 started today -- and two from 31 May, still published 137 days
   later. One reached the dashboard beside today's incidents, reading
   "Started 31/05/2026, Estimated back 01/06/2026" as though it were live. */
function latestPossibleMs(raw) {
  const text = raw ? String(raw).trim() : '';
  if (!text) return null;
  if (/^\d{13}$/.test(text)) return Number(text);
  if (/^\d{10}$/.test(text)) return Number(text) * 1000;
  const parts = parseLocalDateParts(text);
  if (parts) {
    /* A date with no time is taken as midday: the question here is whether
       it is DAYS old, and noon is the reading least wrong either way. */
    return Date.UTC(parts.year, parts.month - 1, parts.day,
      parts.hasTime ? parts.hour : 12, parts.hasTime ? parts.minute : 0);
  }
  /* Only reached for strings with no d/m/y or d-m-y date in them -- ISO and
     RFC forms, which Date.parse reads correctly. */
  const parsed = Date.parse(expandBasicIso(text) || text);
  return isNaN(parsed) ? null : parsed;
}

/* How far past an estimated restoration has to be before a record is no
   longer "current". Measured from the live Western Power layer rather than
   picked: of 124 records exactly 2 had a restoration time already past, and
   both were 137 days old. Nothing at all sat between one day past and
   thirty, so any threshold in that range catches the same two records.

   Two days, not two hours, for two reasons. An outage whose estimate has
   just slipped is the normal case and still very much live -- crews
   overrun. And these strings carry no timezone, so a reading can be out by
   up to eleven hours; two days absorbs that many times over, which is what
   makes it safe to read them day-first at all. A record four months past
   its estimate is not an overrun. */
const OUTAGE_STALE_AFTER_RESTORE_MS = 2 * 86400000;
/* For records with no usable restoration time at all. Longer, because the
   only evidence is how long ago it started and a major event legitimately
   runs for days. */
const OUTAGE_STALE_AFTER_START_MS = 14 * 86400000;

/* Is this row definitely not current? Only ever true on a date that is
   stale under every reading it could have. */
function outageIsStale(startRaw, restoreRaw, nowMs) {
  const now = nowMs === undefined ? Date.now() : nowMs;
  const restore = latestPossibleMs(restoreRaw);
  if (restore !== null) return (now - restore) > OUTAGE_STALE_AFTER_RESTORE_MS;
  const start = latestPossibleMs(startRaw);
  if (start !== null) return (now - start) > OUTAGE_STALE_AFTER_START_MS;
  /* No usable date is not evidence of staleness. Most operators publish
     none, and dropping those would empty the map. */
  return false;
}

/* Has this outage actually started yet?

   Reported from the live dashboard on 16 October: HOLT ROCK, Western
   Power, 4 customers, "Started 20/10/2026 08:00 AM" -- drawn as a red
   fault, four days before it was due to begin. Measured on the live layer
   that day, 123 of Western Power's 128 records started in the FUTURE, and
   its PLANNEDOUTAGE flag called 107 of those "Unplanned". It also uses an
   OUTAGETYPE of "F" on 105 records, a value beside "P" and "U" that this
   file had never handled. So the operator's own label cannot be trusted to
   separate scheduled work from live faults, and following it faithfully
   put a hundred future jobs into the "customers off" headline.

   This does not try to decode "F". It relies on something that does not
   need the operator's vocabulary: a job that has not started cannot be a
   current fault. Whatever the flag says, a future start means scheduled.

   The times are local and carry no timezone, so a naive parse reads WA's
   08:00 as 08:00 UTC -- eight hours late -- and would call a job that
   started an hour ago "not yet started", hiding a live outage. The offset
   is the state's, and deliberately the LARGEST it can be (daylight time
   where the state observes it): that makes the computed instant the
   earliest the job could have meant, so a job is only ever marked
   upcoming when it certainly has not begun. The cost is that outside
   daylight time a job can show as current for up to an hour before it
   truly starts -- the right side to err on, because hiding a real outage
   is the expensive mistake. */
const OUTAGE_STATE_MAX_UTC_OFFSET_H = {
  nsw: 11, act: 11, vic: 11, tas: 11,   // AEDT
  sa: 10.5,                              // ACDT
  qld: 10,                               // AEST, no daylight saving
  nt: 9.5,                               // ACST, no daylight saving
  wa: 8                                  // AWST, no daylight saving
};

/* The earliest instant a local start string could mean, or null. A string
   with no time of day is taken as midnight, again the earliest reading, so
   "starts 20/10/2026" is not called upcoming on the 20th itself. */
function outageStartInstantMs(o, state) {
  if (o && o.startIso) {
    const t = Date.parse(o.startIso);
    if (!isNaN(t)) return t;               // a real timestamp needs no offset
  }
  const text = o && o.start ? String(o.start).trim() : '';
  if (!text) return null;
  const offsetH = OUTAGE_STATE_MAX_UTC_OFFSET_H[state];
  if (offsetH === undefined) return null;   // unknown state: claim nothing
  const parts = parseLocalDateParts(text);
  if (!parts) return null;
  /* No time of day means midnight -- the earliest reading -- so "starts
     20/10/2026" is not called upcoming on the 20th itself. */
  const local = Date.UTC(parts.year, parts.month - 1, parts.day,
    parts.hasTime ? parts.hour : 0, parts.hasTime ? parts.minute : 0);
  return local - offsetH * 3600000;
}

/* Marks jobs that have not started as scheduled work, whatever the operator
   called them, and keeps the operator's own label beside it so nothing is
   rewritten invisibly. Returns how many were reclassified. */
function markUpcoming(outages, state, nowMs) {
  const now = nowMs === undefined ? Date.now() : nowMs;
  let reclassified = 0;
  (outages || []).forEach((o) => {
    const startMs = outageStartInstantMs(o, state);
    if (startMs === null || startMs <= now) return;
    o.upcoming = true;
    if (o.kind !== 'planned') {
      o.kindReported = o.kind || 'unlabelled';
      o.kind = 'planned';
      reclassified++;
    }
  });
  return reclassified;
}

/* Finds the list of incident records inside whatever envelope a feed uses:
   a GeoJSON FeatureCollection, a bare array, an object wrapping an array
   under some key, or an object whose values are the records (SA does this). */
function collectRecords(json) {
  if (!json || typeof json !== 'object') return { records: [], envelope: 'unrecognised' };

  if (Array.isArray(json.features)) {
    return {
      envelope: 'geojson',
      records: json.features.map((f) => ({ props: (f && f.properties) || {}, geometry: f && f.geometry }))
    };
  }
  if (Array.isArray(json)) {
    return { envelope: 'array', records: json.filter((r) => r && typeof r === 'object').map((r) => ({ props: r })) };
  }
  /* A FeatureCollection wrapped one level down, which is what the Northern
     Territory sends:

       { title, note, lastupdated, incidents: { type, features: [ ... ] } }

     Nothing below matched that. `incidents` is an object rather than an
     array, so the longest-array search skipped it; the object-values
     fallback then returned the FeatureCollection itself as a single record,
     which has no title and was dropped. The result was zero NT incidents
     from a feed carrying twenty-six of them -- and it reported ok, because
     an empty list is what a quiet day looks like too.

     Checked before the longest-array search deliberately. A nested
     `features` array is an exact structural match against the GeoJSON spec,
     where that search is explicitly a guess at which key holds the records;
     a precise signal should win over a heuristic. One level only, so the
     behaviour stays predictable rather than finding an array anywhere in a
     deep payload. */
  const nested = Object.entries(json).find(([, v]) =>
    v && typeof v === 'object' && !Array.isArray(v) && Array.isArray(v.features));
  if (nested) {
    return {
      envelope: 'nested-geojson:' + nested[0],
      records: nested[1].features.map((f) => ({
        props: (f && f.properties) || {}, geometry: f && f.geometry
      }))
    };
  }
  /* An object wrapping the real list under some key -- try the longest
     array-of-objects property rather than guessing its name. */
  let best = null;
  Object.keys(json).forEach((k) => {
    const v = json[k];
    if (Array.isArray(v) && v.some((e) => e && typeof e === 'object')) {
      if (!best || v.length > best.value.length) best = { key: k, value: v };
    }
  });
  if (best) {
    return {
      envelope: 'wrapped:' + best.key,
      records: best.value.filter((r) => r && typeof r === 'object').map((r) => ({ props: r }))
    };
  }
  const values = Object.values(json).filter((v) => v && typeof v === 'object' && !Array.isArray(v));
  if (values.length) {
    return { envelope: 'object-values', records: values.map((r) => ({ props: r })) };
  }
  return { records: [], envelope: 'unrecognised' };
}

/* Generic shape-tolerant normaliser -- used for the feeds whose exact field
   layout could not be verified from here (see the section header above).
   Returns the incidents plus, when nothing could be extracted, the keys that
   were actually present so the mismatch is diagnosable from the response. */
function normaliseRecords(json) {
  const { records, envelope } = collectRecords(json);
  const incidents = [];
  records.forEach(({ props, geometry }) => {
    const lowered = lowerKeyMap(props);
    const title = pickField(lowered, 'title');
    if (!title) return; // a record with no usable label would render as a blank row
    incidents.push(Object.assign(
      {
        title,
        status: pickField(lowered, 'status'),
        alertLevel: pickField(lowered, 'alertLevel'),
        type: pickField(lowered, 'type') || 'Incident'
      },
      normaliseWhen(pickField(lowered, 'when')),
      pickCoords(props, geometry)
    ));
  });

  const result = { incidents };
  /* Only flag a problem when there is genuinely something wrong. Zero
     incidents out of zero records is a quiet day, not a broken feed -- the
     client keys off `diagnostics` to tell those two apart, so attaching it
     unconditionally would report every calm state as a schema failure.
     A drift is: records came back but none of their fields were recognised,
     or no list could be located in the payload at all. */
  const noListFound = envelope === 'unrecognised';
  if (!incidents.length && (records.length > 0 || noListFound)) {
    const sample = records.length && records[0].props ? Object.keys(records[0].props).slice(0, 25) : [];
    result.diagnostics = { envelope, recordsSeen: records.length, sampleKeys: sample };
  }
  return result;
}

/* Several agencies sit behind a WAF that rejects requests which don't look
   like a normal browser -- an unrecognised User-Agent, or a missing Accept
   header, is enough to get a 403 from a cloud IP even though the data itself
   is public and the same URL answers fine from a desktop or a plain script.
   These are ordinary client headers, not an attempt to get at anything
   non-public: every feed here is a published, documented public data source.
   Sent to every upstream so no single agency needs a special case. */
const FEED_REQUEST_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (compatible; NewsRadar/1.0; +https://drec-oncall-updates-site.lacey-wood.workers.dev)',
  'Accept': 'application/json, application/geo+json, application/xml, text/xml, application/rss+xml, text/html;q=0.9, */*;q=0.8',
  'Accept-Language': 'en-AU,en;q=0.9',
  'Cache-Control': 'no-cache'
};

/* Short, readable excerpt of an unexpected response body. A WAF block page,
   a maintenance notice and a genuine API error all arrive as "HTTP 403" or
   "HTTP 503" otherwise, and they need completely different fixes -- so the
   first line of what actually came back is worth carrying into the error. */
function bodyExcerpt(text) {
  const clean = String(text || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > 160 ? clean.slice(0, 160) + '…' : clean;
}

/* Agencies routinely pack the useful detail into one free-text description
   ("Status: Under Control  Type: Bushfire  Updated: ...") instead of using
   discrete elements. Splitting that reliably needs a known label vocabulary:
   trying to infer where a label starts is genuinely ambiguous once newlines
   have been collapsed to spaces -- in "Status: Under Control Type: Bushfire"
   the text "Control Type:" looks exactly like a label, which silently
   truncates the status to "Under".
   Longer labels are listed before the shorter ones they contain, so
   "Alert Level:" wins over "Level:" and "Incident Type:" over "Type:". */
const FEED_LABELS = ['alert level', 'incident type', 'last updated', 'fire district',
  'warning level', 'status', 'type', 'level', 'updated', 'location', 'region',
  'size', 'agency', 'category', 'council', 'started'];

function labelledFields(text) {
  const alt = FEED_LABELS.map((l) => l.replace(/ /g, '\\s+')).join('|');
  const re = new RegExp('\\b(' + alt + ')\\s*:\\s*', 'gi');
  const marks = [];
  let m;
  while ((m = re.exec(text))) {
    marks.push({ key: m[1].toLowerCase().replace(/\s+/g, ' '), start: m.index, end: re.lastIndex });
  }
  const out = {};
  marks.forEach((mk, i) => {
    const stop = i + 1 < marks.length ? marks[i + 1].start : text.length;
    const value = text.slice(mk.end, stop).trim().replace(/[|,;·]+$/, '').trim();
    if (value && out[mk.key] === undefined) out[mk.key] = value; // first occurrence wins
  });
  return out;
}

/* Order matters here, and getting it wrong put markup on the dashboard.
   Tags were stripped first and entities decoded second, so a feed that
   encodes its markup -- "Informational&lt;br&gt;" -- had nothing to strip on
   the first pass and then had a live <br> built for it on the second. That
   is exactly how Tasmania's alert level arrived from alert.tas.gov.au: the
   live value was the string "Informational<br>".

   So decode first, then strip, then strip once more. The second strip is
   what catches markup that only existed as entities, and two passes is
   enough: stripping cannot create a new entity, so there is nothing for a
   third pass to find and no way for this to loop. */
function stripTags(html) {
  const decoded = String(html)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#3[49];/g, "'")
    /* &amp; last of the named entities, so "&amp;lt;" becomes "&lt;" and not
       a tag bracket -- decoding it earlier would turn an escaped entity into
       real markup. */
    .replace(/&amp;/gi, '&');
  return decoded
    .replace(/<[^>]*>/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/* ---------- reading a table out of a page ----------
   Several publishers -- electricity operators and at least one emergency
   agency -- put their current list on a page as an ordinary HTML table,
   alongside a map that is a JavaScript application a Worker cannot run. The
   table is the better target: it is linked from their own site, it is
   rendered on the server, and it is meant to stay readable.

   None of these pages could be inspected from the build environment, so the
   reader is driven by the table's own headings rather than by column
   positions -- a fixed layout would be a guess stacked on a guess. Callers
   supply the heading vocabulary for their domain; everything else is shared.

   The three outcomes are kept distinct, because they need different fixes:
   no table at all (the list is drawn client-side, so a data endpoint is
   needed instead), a table whose headings could not be matched (and here
   they are), or a table that was read. */

const TABLE_HTML_LIMIT = 400000; // guard against a page that is mostly inline script
const TABLE_CELL_LIMIT = 200;    // one runaway description shouldn't become the row

function headingToField(heading, hints) {
  const key = String(heading).toLowerCase().replace(/[^a-z]/g, '');
  if (!key) return null;
  /* Hints are in priority order and the first match wins, so more specific
     vocabulary has to come first: "incident type" is a type, not an incident,
     and "areas affected" is a place, not a customer count. */
  for (const hint of hints) {
    for (const w of hint.words) if (key.includes(w)) return hint.field;
  }
  return null;
}

function tableCells(rowHtml) {
  const cells = [];
  const re = /<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi;
  let m;
  while ((m = re.exec(rowHtml)) !== null) cells.push(stripTags(m[1]).slice(0, TABLE_CELL_LIMIT));
  return cells;
}

/* Reads one table into records keyed by field name. Returns null when it has
   no usable heading row at all, so the caller can move on to the next table
   rather than treating a layout or navigation table as the answer. */
function readTableWith(tableHtml, hints, requiredField) {
  const rows = [];
  const re = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let m;
  while ((m = re.exec(tableHtml)) !== null) rows.push(m[1]);
  /* A header row on its own is kept, not discarded: a publisher with nothing
     to report publishes exactly that, and treating it as unreadable would
     turn a quiet day into a reported fault. */
  if (!rows.length) return null;

  /* The heading row is the first made of <th>, falling back to the first row
     -- plenty of these tables use <td> throughout. */
  let headIndex = rows.findIndex((r) => /<th\b/i.test(r));
  if (headIndex === -1) headIndex = 0;
  const headings = tableCells(rows[headIndex]);
  if (!headings.length) return null;

  const map = headings.map((h) => headingToField(h, hints));
  /* `mapped` is what separates "this is the list and it is empty" from "this
     is some other table": both yield no rows, and only the first is news. */
  if (!map.some((f) => f === requiredField)) return { headings, mapped: false, records: [] };

  const records = [];
  for (let i = headIndex + 1; i < rows.length; i++) {
    const cells = tableCells(rows[i]);
    if (!cells.length) continue;
    const rec = {};
    map.forEach((field, col) => {
      if (!field) return;
      const v = (cells[col] || '').trim();
      if (v && !rec[field]) rec[field] = v;
    });
    if (rec[requiredField]) records.push(rec);
  }
  return { headings, mapped: true, records };
}

/* Finds the list table on a page. Returns { records } on success, or
   { diagnostics } naming what was actually there. */
function scrapeTable(html, hints, requiredField) {
  const text = String(html || '').slice(0, TABLE_HTML_LIMIT);
  const tables = [];
  const re = /<table\b[^>]*>([\s\S]*?)<\/table>/gi;
  let m;
  while ((m = re.exec(text)) !== null) tables.push(m[1]);

  if (!tables.length) {
    return { diagnostics: {
      envelope: 'no-table',
      recordsSeen: 0,
      note: /<html/i.test(text)
        ? 'Page loaded but contains no <table> — the list is probably rendered by JavaScript, so a data endpoint is needed instead'
        : 'Response was not HTML',
      sampleKeys: []
    } };
  }

  /* Every table that maps, not just the biggest one. Taking only the largest
     was quietly losing half these pages: publishers routinely split unplanned
     from planned into two tables under two headings, and the smaller one --
     which on a calm day is the unplanned faults, the part people actually
     care about -- was being dropped with nothing to show it had been seen.
     Tables that don't map are still skipped; those are layout and navigation. */
  const merged = [];
  const headingsSeen = [];
  const seen = new Set();
  let mappedTables = 0;
  tables.forEach((t) => {
    const read = readTableWith(t, hints, requiredField);
    if (!read) return;
    read.headings.forEach((h) => { if (h && headingsSeen.indexOf(h) === -1) headingsSeen.push(h); });
    if (!read.mapped) return;
    mappedTables++;
    read.records.forEach((rec) => {
      /* A page that carries both a summary table and a detail table would
         otherwise count its rows twice. Identical rows are the same row. */
      const key = JSON.stringify(rec);
      if (seen.has(key)) return;
      seen.add(key);
      merged.push(rec);
    });
  });

  if (!mappedTables) {
    return { diagnostics: {
      envelope: 'table-unmapped',
      recordsSeen: 0,
      note: 'Found ' + tables.length + ' table(s) but no column could be matched to a ' + requiredField,
      sampleKeys: headingsSeen.slice(0, 25)
    } };
  }
  const best = { records: merged, headings: headingsSeen };
  /* The headings come back on success too, not just on failure. Ausgrid's
     list read fine but yielded only three fields, which says the table has
     columns this doesn't recognise -- and the only way to find out which is
     to report what was there. */
  return { records: best.records, headings: best.headings };
}

/* ---------- per-state parsers ---------- */

/* NSW RFS majorIncidents.json -- GeoJSON whose useful detail lives inside a
   single HTML description blob ("LOCATION: ... STATUS: ... TYPE: ...")
   rather than in discrete properties, so it needs its own parser.
   Confirmed against real captured responses. */
function parseNsw(json) {
  const incidents = [];
  (json.features || []).forEach((f) => {
    const p = (f && f.properties) || {};
    const desc = p.description || '';
    const field = (label) => {
      const m = new RegExp(label + ':\\s*([^<\\r\\n]+)').exec(desc);
      return m ? m[1].trim() : '';
    };
    const title = p.title || field('LOCATION');
    if (!title) return;
    incidents.push(Object.assign(
      {
        title,
        /* NSW RFS puts the alert level in `category` and the fire's own state
           in the description's STATUS line. They were being read into one
           field, so "Not Applicable" -- the RFS saying it has issued no
           warning -- was rendered as "Advice". */
        alertLevel: p.category || '',
        status: field('STATUS') || '',
        type: field('TYPE') || 'Fire'
      },
      normaliseWhen(p.pubDate || field('UPDATED')),
      pickCoords(p, f && f.geometry)
    ));
  });
  return { incidents };
}

/* Emergency WA public warnings. Schema confirmed against the live feed and
   recorded in data/shape-probe.json.

   The level is not in a field of its own -- it is the suffix of a slug:

     entitySubType   "warnings_bushfire--advice"
     warning-type    "Bushfire Advice"
     name            "Bushfire Advice"
     title           "MONITOR CONDITIONS - DAMPIER PENINSULA"
     location        { latitude, longitude, value }
     cap-severity    "Minor - minimal threat"

   The slug is read rather than the prose, because the slug is what the
   agency generates for machines: "Bushfire Advice" and "Smoke Alert" are
   both warning-types, but only the first is a level, and telling them apart
   by parsing English would be guesswork. Splitting on '--' gives the level
   directly and keeps "Smoke Alert" correctly levelless.

   Worth recording about this feed's history here. The Worker already lists
   api.emergency.wa.gov.au/v1/rss/warnings as a 'partial' fallback behind
   incident_FCAD.json, and incident_FCAD.json does not fail -- so that
   fallback has never once been fetched in production. When it was finally
   fetched directly, it turned out to carry no level field at all. This
   sibling endpoint does. A fallback nobody reaches is indistinguishable from
   one that works. */
const WA_LEVELS = {
  'advice': 'Advice',
  'watch-and-act': 'Watch and Act',
  'watchandact': 'Watch and Act',
  'emergency-warning': 'Emergency Warning',
  'emergencywarning': 'Emergency Warning',
  'all-clear': 'All Clear',
  'allclear': 'All Clear'
};
function parseWa(json) {
  const incidents = [];
  const rows = Array.isArray(json && json.warnings) ? json.warnings : [];
  rows.forEach((w) => {
    if (!w || typeof w !== 'object') return;
    const slug = String(w.entitySubType || w['icon-name'] || '').toLowerCase();
    const suffix = slug.includes('--') ? slug.split('--').pop().trim() : '';
    /* Only a recognised suffix becomes a level. An unknown one is left blank
       rather than guessed at -- "Smoke Alert" is a real warning-type that is
       not one of the three levels, and promoting it would invent an
       instruction nobody issued. */
    const alertLevel = WA_LEVELS[suffix] || '';

    const title = [w.title, w.headline, w['warning-type']]
      .map((v) => String(v == null ? '' : v).trim())
      .find((v) => v) || '';
    if (!title) return;

    const coords = {};
    const loc = w.location;
    if (loc && typeof loc === 'object' && isFinite(loc.latitude) && isFinite(loc.longitude)) {
      coords.lat = Number(loc.latitude);
      coords.lon = Number(loc.longitude);
    }

    incidents.push(Object.assign(
      {
        title,
        alertLevel,
        /* "Monitor conditions" / "Escalating" -- what to do and where it is
           heading, which is not the level. */
        status: String(w['action-statement'] || w['cap-severity'] || '').trim(),
        type: String(w['cap-category'] || w['warning-type'] || 'Warning').trim()
      },
      normaliseWhen(w['issued-date-time'] || w['published-date-time'] || w.updatedAt || ''),
      coords,
      /* Falls back to the warning's mapped footprint when no point is given. */
      (coords.lat === undefined ? (geometryPoint(w['geo-source']) || {}) : {})
    ));
  });
  const result = { incidents };
  if (!incidents.length && !rows.length) result.diagnostics = { envelope: 'wrapped:warnings', itemsSeen: 0 };
  return result;
}

/* VicEmergency's public events feed, which carries three different kinds of
   record in one list and distinguishes them with `feedType`.

   That is the whole reason it needs its own parser. The same key means
   different things per kind, confirmed against the live feed and recorded in
   data/shape-probe.json:

     feedType=warning     category1 is the ALERT LEVEL -- "Advice",
                          "Watch and Act". name and sourceTitle are also just
                          the level, and the place is in `location`.
     feedType=incident    category1 is the EVENT TYPE -- Fire, Rescue, Tree
                          Down, Building Damage, Hazardous Material. The
                          real label is in `sourceTitle`
                          ("Seacombe - Longford-Loch Sport Rd"); `name` is
                          usually absent.
     feedType=earthquake  category1 is "Earthquake", and `name` carries the
                          magnitude and place.

   Read as one field, category1 produced exactly what the live service was
   reporting as Victoria's alert levels: Earthquake, Tree Down, Building
   Damage, Accident / Rescue. None of those is a warning anybody issued,
   which is the same mistake that was fixed for SA's "GOING" and is the worst
   thing a dashboard used to decide where to send people can do.

   The title needed fixing with it. `name` outranks `location` in the shared
   hint list, and for a warning `name` is the string "Advice" -- so those
   rows were titled "Advice" while "Barwon River downstream of Inverleigh"
   was discarded. */
function parseVic(json) {
  const incidents = [];
  (json.features || []).forEach((f) => {
    const p = (f && f.properties) || {};
    const kind = String(p.feedType || '').toLowerCase();
    const cap = (p.cap && typeof p.cap === 'object') ? p.cap : {};

    /* Only a warning publishes a level. For anything else category1 is a
       type, and inventing a level from it is the bug. */
    const alertLevel = kind === 'warning' ? String(p.category1 || '').trim() : '';

    /* First candidate that is not merely a restatement of the level. For a
       warning that rules out name and sourceTitle and leaves the place; for
       an incident sourceTitle is already the right label. */
    const sameAsLevel = (v) => {
      const a = String(v || '').toLowerCase().replace(/&/g, 'and').replace(/\s+/g, ' ').trim();
      const b = alertLevel.toLowerCase().replace(/&/g, 'and').replace(/\s+/g, ' ').trim();
      return !!a && a === b;
    };
    const title = [p.sourceTitle, p.name, p.location, p.webHeadline]
      .map((v) => String(v == null ? '' : v).trim())
      .find((v) => v && !sameAsLevel(v)) || '';
    if (!title) return;

    incidents.push(Object.assign(
      {
        title,
        alertLevel,
        /* "Minor", "Under Control" -- how the event is behaving, kept
           separate from the instruction to the public. */
        status: String(p.status || '').trim(),
        /* cap.event names the hazard properly ("Minor Flood Warning") where
           category2 is an opaque code ("Met"), so prefer it when present. */
        type: String(cap.event || p.category2 || p.category1 || 'Incident').trim()
      },
      normaliseWhen(p.updated || p.created || ''),
      pickCoords(p, f && f.geometry)
    ));
  });
  const result = { incidents };
  if (!incidents.length && !(json.features || []).length) {
    result.diagnostics = { envelope: 'geojson', itemsSeen: 0 };
  }
  return result;
}

/* Queensland Fire Department public warnings. A separate feed from the ESCAD
   incident feed already configured, and the one that answers the question
   ESCAD cannot: ESCAD reports operational state -- Going, Contained,
   Patrolled -- while this carries WarningLevel, the instruction to the
   public, which is what NSW's feed gives and what the dashboard ranks by.

   Schema confirmed against the live feed (data/shape-probe.json), not
   guessed. It is a GeoJSON FeatureCollection whose properties carry:

     WarningLevel            "Advice"
     WarningTitle            "STAY INFORMED - Murphys Creek and Fifteen Mile - fire as at ..."
     WarningArea             "Between White Mountain Road, Penderests Road and ..."
     CallToAction            "Stay Informed"
     EventType               "Fire"
     Latitude / Longitude    numbers, in their own fields
     ItemDateTimeLocal_ISO   "2026-10-05T13:43:38+10:00"

   A dedicated parser rather than the generic normaliser because three of
   those names are in none of the shared hint lists -- WarningTitle,
   WarningArea and ItemDateTimeLocal_ISO -- so the generic path finds no
   title and drops every row. Adding Queensland's spellings to the shared
   lists would make them a little more wrong for the other seven agencies
   each time a feed is added; a parser per schema stays honest. */
function parseQldWarnings(json) {
  const incidents = [];
  (json.features || []).forEach((f) => {
    const p = (f && f.properties) || {};
    /* WarningTitle already reads as a headline ("STAY INFORMED - Murphys
       Creek and Fifteen Mile - fire as at 1:43pm Monday"). WarningArea is
       the fallback because it at least names the place; a row with neither
       would render blank and is better dropped. */
    const title = String(p.WarningTitle || p.WarningArea || '').trim();
    if (!title) return;
    const coords = {};
    if (isFinite(p.Latitude) && isFinite(p.Longitude)) {
      coords.lat = Number(p.Latitude);
      coords.lon = Number(p.Longitude);
    }
    incidents.push(Object.assign(
      {
        title,
        alertLevel: String(p.WarningLevel || '').trim(),
        /* CallToAction is "Stay Informed" / "Prepare to Leave" -- what to do,
           which is closer to a status than to a level and is kept separate
           from both. */
        status: String(p.CallToAction || '').trim(),
        type: String(p.EventType || p.GroupedType || 'Warning').trim()
      },
      normaliseWhen(p.ItemDateTimeLocal_ISO || p.PublishDateLocal_ISO || ''),
      coords,
      /* Falls back to the feature geometry when the explicit pair is absent. */
      (coords.lat === undefined ? pickCoords(p, f && f.geometry) : {})
    ));
  });
  const result = { incidents };
  if (!incidents.length && !(json.features || []).length) {
    result.diagnostics = { envelope: 'geojson', itemsSeen: 0 };
  }
  return result;
}

/* SA CFS current incidents -- either a bare array or an object keyed by
   incident number; fields IncidentNo/Date/Time/Location_name/Type/Status,
   with Location as a "lat,lon" string. Confirmed schema. */
function parseSa(json) {
  const arr = Array.isArray(json) ? json : Object.values(json || {});
  const incidents = [];
  arr.filter((inc) => inc && typeof inc === 'object').forEach((inc) => {
    const title = inc.Location_name || (inc.IncidentNo ? 'SA incident ' + inc.IncidentNo : '');
    if (!title) return;
    incidents.push(Object.assign(
      {
        title,
        status: inc.Status || '',
        type: inc.Type || 'Incident'
      },
      normaliseWhen(((inc.Date || '') + ' ' + (inc.Time || '')).trim()),
      pickCoords(inc)
    ));
  });
  return { incidents };
}

/* Alert SA's combined CAP feed -- the state's incidents, from every agency.

   This replaced the CFS endpoints because those are gone, not because the
   address was wrong. Measured: the CFS incidents page loads its own feeds
   from data.eso.sa.gov.au -- CFS_Current_Incidents.xml and
   CFS_Fire_Warnings.xml -- and BOTH answer HTTP 200 with a 197-byte
   "SA ESS - File Unavailable" page. The data host is serving a soft-404 to
   the agency's own site. That soft-404 is why SA reported ok:true,
   complete:true, count:0 for weeks: a 200 holding an error page is
   indistinguishable from a quiet day unless something reads the body.

   Alert SA, found from that page's own Javascript bundle, answers properly:
   application/xml, CAP entries inside an Atom feed, every entry carrying a
   circle geometry. Measured on a live run, 16 of 16 entries were placeable
   and inside Australia. It is also a wider feed than what it replaces --
   SES, CFS and MFS together, where the CFS endpoints were one agency.

   Two things in this feed need care.

   First, the level. CAP grades severity as Extreme/Severe/Moderate/Minor,
   which is not the wording the dashboard colours by, and SA puts its own
   vocabulary in the CAP parameter pairs as WarningLevel. But its observed
   values are "Incident" and "Public Notice" -- a routine job and a notice,
   NOT declared public warnings. Passing those through as an alert level is
   precisely the bug that had VicEmergency showing "Tree Down" and
   "Earthquake" as alert levels: a field named like a level whose values are
   something else. So only the published public levels are accepted, and
   anything else leaves alertLevel empty and goes to status instead, where
   it belongs.

   Second, CAP says some entries must not be displayed at all, and says so
   in its own fields: status Test/Exercise/Draft is not a real event, and
   msgType Cancel withdraws one. Both are dropped -- but only when stated
   explicitly, so a feed that omits the field is not silently emptied. The
   agency runs a UAT host whose 106 entries are fabricated, which is a
   standing reminder that test data in a real-looking feed is not
   hypothetical here. */

/* The levels SA may declare to the public. Anything outside this list is an
   operational state, not an instruction, however the field is named. */
const SA_PUBLIC_LEVELS = /^(advice|watch and act|watch & act|emergency warning|all clear)$/i;

/* Reads one CAP <parameter> pair set into a plain map. The pairs are where
   every Australian jurisdiction keeps the fields CAP itself has no slot
   for, so this is not SA-specific plumbing. */
function capParameters(xml) {
  const out = {};
  const blocks = xml.match(/<(?:cap:)?parameter\b[^>]*>[\s\S]*?<\/(?:cap:)?parameter>/gi) || [];
  blocks.forEach((b) => {
    const name = (/<(?:cap:)?valueName\b[^>]*>([\s\S]*?)<\/(?:cap:)?valueName>/i.exec(b) || [])[1];
    const value = (/<(?:cap:)?value\b[^>]*>([\s\S]*?)<\/(?:cap:)?value>/i.exec(b) || [])[1];
    if (name) out[stripTags(name).trim()] = stripTags(value || '').trim();
  });
  return out;
}

function parseAlertSaCap(xml) {
  const incidents = [];
  /* Atom entries when wrapped, bare CAP alerts when not -- the feed is the
     former today and the fallback costs nothing. */
  let blocks = xml.match(/<entry\b[^>]*>[\s\S]*?<\/entry>/gi) || [];
  if (!blocks.length) blocks = xml.match(/<(?:cap:)?alert\b[^>]*>[\s\S]*?<\/(?:cap:)?alert>/gi) || [];
  const seen = [];

  blocks.forEach((block) => {
    const one = (tag, scope) => {
      const m = new RegExp('<(?:cap:)?' + tag + '\\b[^>]*>([\\s\\S]*?)<\\/(?:cap:)?' + tag + '>', 'i')
        .exec(scope);
      return m ? stripTags(m[1]).trim() : '';
    };

    /* CAP's own suppression fields, honoured only when explicitly set. */
    const capStatus = one('status', block);
    if (/^(test|exercise|draft)$/i.test(capStatus)) { seen.push({ dropped: capStatus }); return; }
    const msgType = one('msgType', block);
    if (/^cancel$/i.test(msgType)) { seen.push({ dropped: msgType }); return; }

    /* The detail lives in <info>. The first is the English one in every
       entry of this feed; a multilingual feed would repeat the same event. */
    const infoM = /<(?:cap:)?info\b[^>]*>[\s\S]*?<\/(?:cap:)?info>/i.exec(block);
    const info = infoM ? infoM[0] : block;
    const params = capParameters(info);

    const event = one('event', info);
    const areaDesc = one('areaDesc', info);
    /* headline reads as a label already ("ST AGNES : BURN OFF"). Falling
       back to event and place keeps an entry that has no headline rather
       than dropping a real incident for a missing field. */
    const title = one('headline', info)
      || [event, params.Location || areaDesc].filter(Boolean).join(' - ')
      || params.IncidentName || '';
    if (!title) return;

    /* circle is "lat,lon radius". The radius is deliberately dropped: the
       dashboard plots a point, and drawing a 30km circle over a city reads
       as a far larger emergency than the agency is declaring. */
    const geo = one('circle', info) || one('polygon', info);
    const cm = /(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/.exec(geo);
    const coords = cm ? { lat: Number(cm[1]), lon: Number(cm[2]) } : {};

    const declared = String(params.WarningLevel || '').trim();
    const isLevel = SA_PUBLIC_LEVELS.test(declared);

    incidents.push(Object.assign(
      {
        title,
        /* Empty unless SA has actually declared a public level. */
        alertLevel: isLevel ? declared : '',
        /* Where "Incident" and "Public Notice" go, alongside the
           operational state: how it is behaving, not what to do. */
        status: [params.Status, isLevel ? '' : declared]
          .map((v) => String(v || '').trim()).filter(Boolean).join(' - '),
        type: String(params.SubCategory || event || 'Incident').trim()
      },
      normaliseWhen(one('effective', info) || one('sent', block) || one('updated', block)),
      coords
    ));
  });

  const result = { incidents };
  /* A feed that parsed to nothing reports WHY, so an empty SA is never
     again mistaken for a quiet day. */
  if (!incidents.length) {
    result.diagnostics = { envelope: 'cap-atom', itemsSeen: blocks.length,
      suppressed: seen.filter((x) => x.dropped).length };
  }
  return result;
}

/* ACT ESA current incidents -- CAP/EDXL XML. Parsed with regexes rather than
   a DOM parse (Workers have no DOMParser) and in the same style as the NSW
   description blob above. Confirmed structure. */
function parseAct(xml) {
  const incidents = [];
  const blocks = xml.match(/<alert[^>]*>[\s\S]*?<\/alert>/g) || [];
  blocks.forEach((block) => {
    const headline = (/<headline>([\s\S]*?)<\/headline>/.exec(block) || [])[1] || '';
    const descMatch = /<description>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/description>/.exec(block);
    const desc = descMatch ? descMatch[1] : '';
    const field = (label) => {
      const m = new RegExp(label + ':\\s*([^\\r\\n<]+)').exec(desc);
      return m ? m[1].trim() : '';
    };
    const title = stripTags(headline) || field('Incident');
    if (!title) return;
    const coordsMatch = /<circle>\s*([-\d.]+),([-\d.]+)/.exec(block);
    const coords = coordsMatch
      ? { lat: Number(coordsMatch[1]), lon: Number(coordsMatch[2]) }
      : {};
    incidents.push(Object.assign(
      { title, status: field('Status'), type: field('Type') || 'Incident' },
      normaliseWhen(field('Updated') || (/<sent>([\s\S]*?)<\/sent>/.exec(block) || [])[1] || ''),
      coords
    ));
  });
  return { incidents };
}

/* Tasmania Fire Service current incidents. Unlike the other seven this URL
   serves an HTML page, not a data feed, so the incidents table is scraped:
   header cells decide which column is which (rather than assuming a fixed
   column order that a site tweak would silently shift), and rows are mapped
   through the same candidate-name logic as the JSON feeds. If TFS ever
   publishes a real JSON/GeoJSON endpoint this parser should be retired in
   favour of it. */
function parseTas(html) {
  const incidents = [];
  const tables = html.match(/<table[\s\S]*?<\/table>/gi) || [];
  let envelope = 'no-table';

  for (const table of tables) {
    const rows = table.match(/<tr[\s\S]*?<\/tr>/gi) || [];
    /* Only a header row and no data rows is the correct look for a quiet
       day in Tasmania, so this must still count as "found the table" --
       requiring two rows here would report every calm period as a broken
       scrape. */
    if (!rows.length) continue;

    const headerCells = (rows[0].match(/<t[hd][\s\S]*?<\/t[hd]>/gi) || []).map((c) => stripTags(c).toLowerCase());
    if (!headerCells.length) continue;
    const indexOfAny = (names) => headerCells.findIndex((h) => names.some((n) => h.includes(n)));
    const iTitle = indexOfAny(['location', 'incident', 'name', 'suburb', 'region']);
    /* Alert level looked for first and separately, so a table with both an
       "Alert level" and a "Status" column maps each to its own field. */
    const iAlert = indexOfAny(['alert', 'warning', 'severity']);
    const iStatus = indexOfAny(['status', 'level']);
    const iType = indexOfAny(['type', 'category']);
    const iWhen = indexOfAny(['updated', 'time', 'date', 'started']);
    if (iTitle < 0) continue; // not the incidents table

    envelope = 'html-table';
    rows.slice(1).forEach((row) => {
      const cells = (row.match(/<t[hd][\s\S]*?<\/t[hd]>/gi) || []).map((c) => stripTags(c));
      if (!cells.length) return;
      const title = cells[iTitle] || '';
      if (!title) return;
      incidents.push(Object.assign(
        {
          title,
          alertLevel: iAlert >= 0 ? (cells[iAlert] || '') : '',
          status: iStatus >= 0 && iStatus !== iAlert ? (cells[iStatus] || '') : '',
          type: (iType >= 0 ? cells[iType] : '') || 'Incident'
        },
        normaliseWhen(iWhen >= 0 ? cells[iWhen] : '')
      ));
    });
    if (incidents.length) break;
  }

  const result = { incidents };
  /* Same distinction as normaliseRecords(): finding the incidents table but
     no data rows means Tasmania is quiet; never finding the table at all
     means the page layout moved and this parser needs updating. */
  if (!incidents.length && envelope === 'no-table') {
    result.diagnostics = { envelope, tablesSeen: tables.length };
  }
  return result;
}

/* RSS / GeoRSS / Atom. Several agencies publish a syndication feed alongside
   (or instead of) a JSON one, and those tend to live on a plainer host that
   is less likely to be sitting behind the same WAF as the main site -- which
   makes them a useful second source when the primary is being refused. */
/* SecureNT publishes the NT's current bushfire alerts as a table on
   securent.nt.gov.au/respond/bushfire-alerts -- location, the message, and
   the alert level ("Advice", "Watch and Act", "Emergency Warning", "Planned
   Burn Advice"). That page is the Territory's own published list, which
   makes it a better primary than the incident map's internal JSON.

   Headings drive the mapping (see scrapeTable), so a column being renamed or
   reordered doesn't break it, and a column this doesn't recognise is
   reported by name rather than silently dropped. The message column is read
   as the incident's type/detail: it is the only place the actual fire is
   described, and TABLE_CELL_LIMIT keeps a long one from swamping the row. */
const INCIDENT_COLUMN_HINTS = [
  { field: 'when', words: ['updated', 'issued', 'published', 'datetime', 'date', 'time', 'reported'] },
  /* The alert level first, so a table carrying both columns maps each to
     itself rather than letting whichever comes first win. */
  { field: 'alertLevel', words: ['alertlevel', 'alert', 'warning', 'severity'] },
  { field: 'status', words: ['level', 'status'] },
  { field: 'type', words: ['incidenttype', 'type', 'category', 'message', 'description', 'detail'] },
  { field: 'title', words: ['location', 'area', 'place', 'suburb', 'region', 'locality',
    'incident', 'name', 'fire', 'title', 'event'] }
];

function parseIncidentTable(html) {
  const read = scrapeTable(html, INCIDENT_COLUMN_HINTS, 'title');
  if (read.diagnostics) return { incidents: [], diagnostics: read.diagnostics };
  /* An alerts page with the table present and no rows means no current
     alerts, which is the good outcome and must not read as a broken feed. */
  if (!read.records.length) return { incidents: [] };
  return normaliseRecords({ rows: read.records });
}

function parseGeoRss(xml) {
  const incidents = [];
  const items = xml.match(/<(?:item|entry)[\s>][\s\S]*?<\/(?:item|entry)>/gi) || [];
  items.forEach((item) => {
    const tag = (name) => {
      const m = new RegExp('<' + name + '(?:\\s[^>]*)?>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?<\\/' + name + '>', 'i').exec(item);
      return m ? stripTags(m[1]) : '';
    };
    const title = tag('title');
    if (!title) return;
    const desc = tag('description') || tag('summary') || tag('content');
    /* GeoRSS carries position as "<georss:point>lat lon</georss:point>". */
    const pt = /<georss:point>\s*([-\d.]+)[\s,]+([-\d.]+)\s*<\/georss:point>/i.exec(item);
    const coords = pt ? { lat: Number(pt[1]), lon: Number(pt[2]) } : {};
    /* This text has already been through stripTags(), so the newlines that
       separated the labels are now spaces -- see labelledFields(). */
    const f = labelledFields(desc);
    incidents.push(Object.assign(
      {
        title,
        alertLevel: f['alert level'] || f['warning level'] || tag('category') || '',
        status: f.status || f.level || '',
        type: f['incident type'] || f.type || 'Incident'
      },
      normaliseWhen(tag('updated') || tag('pubDate') || tag('published') || f.updated || f['last updated']),
      coords
    ));
  });
  const result = { incidents };
  if (!incidents.length && !items.length) result.diagnostics = { envelope: 'rss', itemsSeen: 0 };
  return result;
}

/* KML. Tasmania publishes its incidents this way (as does a fair bit of
   Australian emergency data), and it carries richer per-incident detail than
   the HTML page this replaces -- type, status, agency and coordinates are
   discrete rather than needing to be scraped out of a layout.
   Handles both conventions for the detail fields: a description blob with
   "Status: x" style labels, and ExtendedData <Data name="STATUS"> elements. */
function parseKml(xml) {
  const incidents = [];
  const marks = xml.match(/<Placemark[\s>][\s\S]*?<\/Placemark>/gi) || [];
  marks.forEach((mark) => {
    const tag = (name) => {
      const m = new RegExp('<' + name + '(?:\\s[^>]*)?>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?<\\/' + name + '>', 'i').exec(mark);
      return m ? stripTags(m[1]) : '';
    };
    const title = tag('name');
    if (!title) return;

    /* ExtendedData wins when present -- it's structured, where the
       description is free text that varies between agencies. */
    const ext = {};
    const dataEls = mark.match(/<Data\s+name="[^"]*"[\s\S]*?<\/Data>/gi) || [];
    dataEls.forEach((d) => {
      const key = (/name="([^"]*)"/i.exec(d) || [])[1];
      const val = (/<value>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/value>/i.exec(d) || [])[1];
      if (key) ext[key.toLowerCase()] = stripTags(val || '');
    });

    const f = labelledFields(tag('description'));

    /* KML coordinates are "lon,lat[,altitude]" -- the reverse of the lat/lon
       order these feeds use in text, so getting this backwards would put
       every Tasmanian incident in the wrong hemisphere. */
    let coords = {};
    const c = /<coordinates>\s*([-\d.]+)\s*,\s*([-\d.]+)/i.exec(mark);
    if (c) coords = { lon: Number(c[1]), lat: Number(c[2]) };

    incidents.push(Object.assign(
      {
        title,
        alertLevel: pickField(ext, 'alertLevel') || f['alert level'] || '',
        status: pickField(ext, 'status') || f.status || f.level || '',
        type: pickField(ext, 'type') || f['incident type'] || f.type || 'Incident'
      },
      normaliseWhen(pickField(ext, 'when') || f.updated || f['last updated'] || tag('TimeStamp')),
      coords
    ));
  });
  const result = { incidents };
  if (!incidents.length && !marks.length) result.diagnostics = { envelope: 'kml', placemarksSeen: 0 };
  return result;
}

/* The registry. Each state lists one or more `sources`, tried in order until
   one returns usable data -- so a primary that starts refusing cloud traffic
   degrades to a secondary rather than to an empty tab. `format` says how to
   read the body; `parse` turns it into normalised incidents. Anything using
   normaliseRecords is going through the shape-tolerant path described in the
   section header. */
const INCIDENT_FEEDS = {
  nsw: {
    name: 'New South Wales', agency: 'NSW RFS',
    sources: [
      { url: 'https://www.rfs.nsw.gov.au/feeds/majorIncidents.json', format: 'json', parse: parseNsw },
      { url: 'https://www.rfs.nsw.gov.au/feeds/majorIncidents.xml', format: 'text', parse: parseGeoRss }
    ]
  },
  qld: {
    name: 'Queensland', agency: 'Queensland Fire Department',
    sources: [
      { url: 'https://services1.arcgis.com/vkTwD8kHw2woKBqV/arcgis/rest/services/ESCAD_Current_Incidents_Public/FeatureServer/0/query?f=geojson&where=1%3D1&outFields=*', format: 'json', parse: normaliseRecords },
      /* Additive, not a fallback. ESCAD never fails, so anything listed
         after it as an ordinary source would never once be read -- which is
         exactly what happened to WA's warnings feed. `merge` means fetch it
         as well and combine the results. */
      { url: 'https://www.qfes.qld.gov.au/data/alerts/bushfireAlert.json', format: 'json', parse: parseQldWarnings, merge: true, label: 'QFD public warnings' }
    ]
  },
  vic: {
    name: 'Victoria', agency: 'VicEmergency',
    sources: [
      { url: 'https://emergency.vic.gov.au/public/events-geojson.json', format: 'json', parse: parseVic },
      { url: 'https://www.emergency.vic.gov.au/public/events-geojson.json', format: 'json', parse: parseVic }
    ]
  },
  /* WA's primary JSON feed is the documented one and answers fine from an
     ordinary client, but has been refusing this Worker. Falling back to
     DFES's own api. host covers the case where it's the main site's WAF
     doing the refusing. Note the fallback carries WARNINGS only, not every
     incident, so it is a reduced view rather than an equivalent one -- which
     is why it is second, and why the payload records which source answered. */
  wa: {
    name: 'Western Australia', agency: 'Emergency WA',
    sources: [
      { url: 'https://www.emergency.wa.gov.au/data/incident_FCAD.json', format: 'json', parse: normaliseRecords },
      { url: 'https://api.emergency.wa.gov.au/v1/rss/warnings', format: 'text', parse: parseGeoRss, partial: 'warnings only' },
      /* Additive. The RSS sibling above carries no level field; this one
         does. Marked merge because incident_FCAD.json never fails, so an
         ordinary source listed after it would never be read -- which is
         exactly what has been happening to that RSS fallback. */
      { url: 'https://api.emergency.wa.gov.au/v1/warnings', format: 'json', parse: parseWa, merge: true, label: 'Emergency WA warnings' },
      { url: 'https://www.emergency.wa.gov.au/data/message_FCAD.json', format: 'json', parse: normaliseRecords }
    ]
  },
  /* Alert SA leads because the CFS data host is gone, not misconfigured:
     both of the CFS page's own feeds answer 200 with a 197-byte "SA ESS -
     File Unavailable" page. Alert SA's combined CAP feed is also the wider
     view -- SES, CFS and MFS, where CFS alone was one agency.

     The two CFS addresses stay behind it, at the capitalised .xml names the
     CFS page itself requests rather than the lowercase .json pair that was
     guessed here. They cost nothing while the host is down (a JSON parse of
     an error page fails, so the source errors and the next is tried) and
     cover the case where the host comes back. */
  sa: {
    name: 'South Australia', agency: 'Alert SA (CFS/SES/MFS)',
    sources: [
      { url: 'https://combined-feed.alert.sa.gov.au/majorIncidentsCAP.xml', format: 'text', parse: parseAlertSaCap },
      { url: 'https://data.eso.sa.gov.au/prod/cfs/criimson/CFS_Current_Incidents.xml', format: 'text', parse: parseGeoRss },
      { url: 'https://data.eso.sa.gov.au/prod/cfs/criimson/cfs_current_incidents.json', format: 'json', parse: parseSa }
    ]
  },
  /* Tasmania was originally pointed at a TFS web page and scraped, because
     that was the URL to hand -- but TasALERT publishes the same incidents as
     real data feeds, which is both more reliable and much less likely to
     break on a site redesign. RSS first, then TasALERT's KML, then TFS's own
     KML, with the old HTML scrape kept as a last resort. */
  tas: {
    name: 'Tasmania', agency: 'Tasmania Fire Service / TasALERT',
    sources: [
      { url: 'https://alert.tas.gov.au/data/incidents-and-alerts.xml', format: 'text', parse: parseGeoRss },
      { url: 'https://alert.tas.gov.au/data/incidents-and-messages.kml', format: 'text', parse: parseKml },
      { url: 'https://www.fire.tas.gov.au/Show?pageId=bfKml', format: 'text', parse: parseKml },
      { url: 'https://www.fire.tas.gov.au/Show?pageId=colCurrentIncidents', format: 'text', parse: parseTas }
    ]
  },
  /* SecureNT's bushfire alerts page is the Territory's own published list of
     current alerts, so it leads. The PFES incident map's JSON stays behind it
     as a fallback: it covers all incident types rather than bushfires alone,
     which makes it a wider net but a less direct answer to "what is alerting
     right now". */
  nt: {
    name: 'Northern Territory', agency: 'Bushfires NT / SecureNT',
    sources: [
      { url: 'https://securent.nt.gov.au/respond/bushfire-alerts', format: 'text', parse: parseIncidentTable },
      { url: 'https://securent.nt.gov.au/alerts-warnings', format: 'text', parse: parseIncidentTable },
      { url: 'https://www.pfes.nt.gov.au/incidentmap/json/incidents.json', format: 'json', parse: normaliseRecords }
    ]
  },
  act: {
    name: 'Australian Capital Territory', agency: 'ACT ESA',
    sources: [
      { url: 'https://data.esa.act.gov.au/feeds/esa-cap-incidents.xml', format: 'text', parse: parseAct }
    ]
  }
};

/* Fetches and normalises one state, then caches the NORMALISED result.
   Parsing happens here -- on a cron tick -- rather than on a visitor's
   request, so serving a state is just a cache read with no JSON parsing at
   all. That matters on the Workers free plan, where a request invocation
   gets a small CPU budget; the expensive work stays on the scheduled path.
   A failure leaves the previous cache entry alone, so a state that blips
   keeps serving its last known-good list rather than going blank. */
/* Tries one source and reports precisely what happened. Never throws -- an
   unreachable host is a result, not an exception, because the caller needs to
   move on to the next source either way. */
/* Responses to `shared` sources, by URL, for a minute: one national feed
   read by several networks is fetched once per refresh, not once each.
   The promise is kept, so networks refreshed in parallel wait on the same
   request rather than each starting one. */
const SHARED_SOURCE_TTL_MS = 60000;
const sharedSourceBodies = new Map();
/* For tests, which swap the upstream between cases inside the minute. */
export function clearSharedSources() { sharedSourceBodies.clear(); }
function fetchSourceBody(source) {
  const go = async () => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const upstream = await fetch(source.url, {
        headers: FEED_REQUEST_HEADERS,
        signal: ctrl.signal,
        redirect: 'follow',
        cf: { cacheTtl: 0 }
      });
      return { ok: upstream.ok, status: upstream.status, text: await upstream.text().catch(() => '') };
    } finally {
      clearTimeout(timer);
    }
  };
  if (!source.shared) return go();
  const hit = sharedSourceBodies.get(source.url);
  if (hit && Date.now() - hit.at < SHARED_SOURCE_TTL_MS) return hit.body;
  const body = go();
  sharedSourceBodies.set(source.url, { at: Date.now(), body });
  /* A failed fetch is not kept: the next network should try for itself. */
  body.then((b) => { if (!b.ok) sharedSourceBodies.delete(source.url); },
    () => sharedSourceBodies.delete(source.url));
  return body;
}

async function tryIncidentSource(source) {
  try {
    const upstream = await fetchSourceBody(source);
    if (!upstream.ok) {
      const excerpt = bodyExcerpt(upstream.text);
      return { ok: false, error: 'HTTP ' + upstream.status + (excerpt ? ' — ' + excerpt : '') };
    }

    const bodyText = upstream.text;
    if (source.format === 'text') return { ok: true, parsed: source.parse(bodyText) };

    let json;
    try {
      json = JSON.parse(bodyText);
    } catch (e) {
      /* A JSON endpoint answering with HTML is the classic signature of a
         WAF interstitial or a login/maintenance page, so say what it
         actually sent rather than just "invalid JSON". */
      return { ok: false, error: 'Expected JSON, got ' + (/^\s*</.test(bodyText) ? 'HTML' : 'unparseable data') +
        (bodyExcerpt(bodyText) ? ' — ' + bodyExcerpt(bodyText) : '') };
    }
    return { ok: true, parsed: source.parse(json) };
  } catch (err) {
    return { ok: false, error: err.name === 'AbortError' ? 'Timed out after 15s' : err.message };
  }
}

/* Fetches every `merge` source and appends what it finds to `base`.

   De-duplicated, because the two feeds genuinely overlap: a fire large
   enough to carry a public warning is also an open ESCAD job, so it arrives
   twice. Matching is on the normalised title plus the position rounded to
   about a kilometre -- an exact coordinate compare would miss, since the two
   systems place the same fire slightly differently, and title alone would
   collapse two real fires that share a locality name.

   A failing merge source is recorded and skipped. It must never take down a
   state whose primary feed is fine, which is the whole reason this is
   additive. */
async function addMergeSources(mergeSources, base, attempts) {
  const incidents = base.slice();
  const urls = [];
  const key = (inc) => [
    String(inc.title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(),
    isFinite(inc.lat) ? Number(inc.lat).toFixed(2) : '',
    isFinite(inc.lon) ? Number(inc.lon).toFixed(2) : ''
  ].join('|');
  const seen = new Set(incidents.map(key));

  for (const source of mergeSources) {
    const result = await tryIncidentSource(source);
    if (!result.ok) {
      attempts.push({ url: source.url, error: result.error, merge: true });
      continue;
    }
    if (result.parsed.diagnostics) {
      attempts.push({ url: source.url, merge: true,
        error: 'Responded, but no recognisable incident fields' });
      continue;
    }
    let added = 0;
    result.parsed.incidents.forEach((inc) => {
      const k = key(inc);
      if (seen.has(k)) return;
      seen.add(k);
      incidents.push(inc);
      added++;
    });
    urls.push(source.url);
    attempts.push({ url: source.url, merge: true, added,
      duplicates: result.parsed.incidents.length - added });
  }
  /* Warned incidents first, so a merged list does not bury an Emergency
     Warning below a routine job the other feed happened to list earlier. */
  const rank = (inc) => {
    const a = String(inc.alertLevel || '').toLowerCase();
    if (/emergency warning|evacuat/.test(a)) return 0;
    if (/watch and act|watch & act/.test(a)) return 1;
    if (/advice/.test(a)) return 2;
    return 3;
  };
  incidents.sort((x, y) => rank(x) - rank(y));
  return { incidents, urls };
}

async function refreshStateIncidents(state) {
  const feed = INCIDENT_FEEDS[state];
  if (!feed) return { ok: false, state, error: 'Unknown state' };

  const attempts = [];
  let drifted = null; // a source that answered but whose shape wasn't recognised

  /* Two kinds of source, because two different things are being asked for.
     Ordinary sources are alternatives: the first that answers wins and the
     rest are never tried, which is right for a feed with a mirror or a
     fallback. Sources marked `merge` are additions: they are fetched as
     well, and their incidents join the winner's.

     Queensland needs this. Its warnings and its incidents are different
     feeds -- ESCAD carries Going and Contained, the warnings feed carries
     Advice -- and neither is a substitute for the other. Listing the
     warnings feed as an ordinary source after ESCAD would mean never
     reading it, since ESCAD does not fail. That is not hypothetical: it is
     precisely what happened to WA's warnings feed, which has sat in this
     config as a fallback behind a source that always succeeds and has
     therefore never once been fetched. */
  const mergeSources = feed.sources.filter((src) => src.merge);
  const primarySources = feed.sources.filter((src) => !src.merge);

  for (const source of primarySources) {
    const result = await tryIncidentSource(source);
    if (!result.ok) {
      attempts.push({ url: source.url, error: result.error });
      continue;
    }
    /* A recognised response wins immediately. One that parsed to nothing
       *and* flagged drift is held back: a later source may still work, and
       only if none does is the drift reported. */
    if (result.parsed.diagnostics) {
      attempts.push({ url: source.url, error: 'Responded, but no recognisable incident fields' });
      if (!drifted) drifted = { source, parsed: result.parsed };
      continue;
    }

    const merged = await addMergeSources(mergeSources, result.parsed.incidents, attempts);
    const payload = {
      /* Which Worker produced this payload. Added because verifying four
         parser fixes against production was impossible without it: a fix that
         had not deployed and a fix that had deployed but whose cached payload
         had not been rebuilt yet were indistinguishable, and the state feeds
         are refreshed on a cron rather than per request. The news payload has
         carried a build stamp for this reason since the page started warning
         about mismatches; the state payloads should too. */
      state: state.toUpperCase(),
      name: feed.name,
      build: WORKER_BUILD,
      agency: feed.agency,
      ok: true,
      count: merged.incidents.length,
      incidents: merged.incidents,
      sourceUrl: source.url,
      fetchedAt: Date.now()
    };
    if (merged.urls.length) payload.mergedFrom = merged.urls;
    /* Flag when the answer came from a reduced fallback, so "0 incidents"
       from a warnings-only source isn't read as "nothing is happening". */
    if (source.partial) payload.partial = source.partial;
    if (attempts.length) payload.attempts = attempts; // earlier sources that failed
    await writeSharedCache(incidentCacheUrl(state), JSON.stringify(payload), 'application/json');
    return { ok: true, state, payload };
  }

  /* No ordinary source worked. A merge source might still have, and a
     warnings feed carrying real warnings is worth far more than a blank
     state -- so try them before reporting failure rather than after. */
  if (mergeSources.length) {
    const rescued = await addMergeSources(mergeSources, [], attempts);
    if (rescued.incidents.length) {
      const payload = {
        state: state.toUpperCase(),
        name: feed.name,
        build: WORKER_BUILD,
        agency: feed.agency,
        ok: true,
        count: rescued.incidents.length,
        incidents: rescued.incidents,
        sourceUrl: rescued.urls[0],
        mergedFrom: rescued.urls,
        partial: 'warnings only — the incident feed is not responding',
        attempts,
        fetchedAt: Date.now()
      };
      await writeSharedCache(incidentCacheUrl(state), JSON.stringify(payload), 'application/json');
      return { ok: true, state, payload };
    }
  }

  /* Every source answered but none was recognisable -- report it as a schema
     problem (ok, with diagnostics) rather than an outage, since that's what
     it is and it needs a parser fix, not a retry. */
  if (drifted) {
    const payload = {
      state: state.toUpperCase(),
      name: feed.name,
      build: WORKER_BUILD,
      agency: feed.agency,
      ok: true,
      count: 0,
      incidents: [],
      sourceUrl: drifted.source.url,
      diagnostics: drifted.parsed.diagnostics,
      attempts,
      fetchedAt: Date.now()
    };
    await writeSharedCache(incidentCacheUrl(state), JSON.stringify(payload), 'application/json');
    return { ok: true, state, payload };
  }

  return {
    ok: false,
    state,
    error: attempts.length === 1 ? attempts[0].error
      : 'All ' + attempts.length + ' sources failed — ' + attempts.map((a) => a.error).join(' | '),
    attempts
  };
}

/* Reads a state's cached payload, or null if it has never been written. */
async function readStateIncidents(state) {
  const cached = await readSharedCache(incidentCacheUrl(state));
  if (!cached) return null;
  try {
    const payload = await cached.response.json();
    payload.cacheAgeSeconds = Math.round(cached.ageSeconds);
    return payload;
  } catch (e) {
    return null;
  }
}

/* Builds the eight-state aggregate and caches it, so the "/api/incidents"
   route is also a plain cache read. Called at the end of a cron tick, once
   every state has had its turn. */
async function rebuildIncidentsAggregate() {
  const states = await Promise.all(INCIDENT_STATES.map(async (state) => {
    const payload = await readStateIncidents(state);
    if (payload) return payload;
    const feed = INCIDENT_FEEDS[state];
    return {
      state: state.toUpperCase(),
      name: feed.name,
      build: WORKER_BUILD,
      agency: feed.agency,
      ok: false,
      count: 0,
      incidents: [],
      error: 'No data cached yet for this state'
    };
  }));

  const aggregate = {
    states,
    builtAt: Date.now(),
    liveStates: states.filter((s) => s.ok).map((s) => s.state)
  };
  await writeSharedCache(INCIDENTS_ALL_CACHE_URL, JSON.stringify(aggregate), 'application/json');
  return aggregate;
}

/* Refreshes all eight states in parallel. One state failing never affects
   another -- Promise.allSettled, and each refresh swallows its own error
   into a result object rather than throwing. */
async function refreshAllIncidents() {
  const results = await Promise.allSettled(INCIDENT_STATES.map((s) => refreshStateIncidents(s)));
  await rebuildIncidentsAggregate();
  return results;
}

/* GET /api/incidents/<state> -- one state, normalised. Serves cache when
   there is one (the normal path); only a genuine cold start does a live
   fetch. Always returns a JSON body, including on failure, so the client can
   render a specific per-state reason instead of a generic error. */
async function handleIncidentsState(state, ctx) {
  const feed = INCIDENT_FEEDS[state];
  if (!feed) {
    return new Response(JSON.stringify({ ok: false, error: 'Unknown state: ' + state }), {
      status: 404,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
    });
  }

  const cached = await readSharedCache(incidentCacheUrl(state));
  if (cached) {
    /* Stale-while-revalidate. The reader gets the cached answer immediately
       -- a slow agency feed must never hold up the page, and a stale list
       beats a blank one -- and a rebuild runs after the response has gone
       out, so the next reader in this location gets fresh data.

       Serving stale and refreshing is the right order round. Refreshing
       first would put an upstream government feed's latency, and its
       failures, in front of every visitor whose datacentre happened to be
       cold. */
    if (cached.ageSeconds > INCIDENT_FRESH_SECONDS && ctx && ctx.waitUntil) {
      ctx.waitUntil(refreshStateIncidents(state).catch(() => {}));
    }
    return respondFromCache(cached);
  }

  const result = await refreshStateIncidents(state);
  if (result.ok) {
    return new Response(JSON.stringify(result.payload), {
      status: 200,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
    });
  }
  return new Response(JSON.stringify({
    state: state.toUpperCase(),
    name: feed.name,
    build: WORKER_BUILD,
    agency: feed.agency,
    ok: false,
    count: 0,
    incidents: [],
    error: result.error,
    /* Every source tried and exactly why each one failed. Hitting
       /api/incidents/<state> in a browser is the fastest way to tell a WAF
       block apart from a timeout, a moved URL or a schema change. */
    attempts: result.attempts || []
  }), {
    status: 502,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}

/* GET /api/incidents -- all eight states in one response. The client uses
   this rather than firing eight parallel requests per page load: it carries
   the same per-state ok/error detail, but costs one request instead of
   eight against the Workers request budget. */
async function handleIncidentsAll() {
  const cached = await readSharedCache(INCIDENTS_ALL_CACHE_URL);
  if (cached) return respondFromCache(cached);

  /* Cold start only: populate every state, then build the aggregate. */
  await refreshAllIncidents();
  const rebuilt = await readSharedCache(INCIDENTS_ALL_CACHE_URL);
  if (rebuilt) return respondFromCache(rebuilt);

  const aggregate = await rebuildIncidentsAggregate();
  return new Response(JSON.stringify(aggregate), {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}

/* ============================================================
   ELECTRICITY OUTAGES -- per state, from the network operators
   ============================================================
   This replaces an embedded third-party outage map. That map was a single
   iframe from one aggregator: when it stopped rendering there was nothing to
   fall back to, no way to tell "no outages" from "the embed broke", and no
   way to see anything per state.

   Electricity distribution in Australia is carved up by operator, not by
   state, so a state's picture is the union of two or three networks -- NSW is
   Ausgrid plus Endeavour plus Essential, Victoria is five. Each is fetched
   independently and reported independently, so one operator being unreachable
   degrades that state's list to "partial, and here's who is missing" rather
   than to nothing.

   ENDPOINT STATUS. Operators publish this data to their own outage maps
   rather than as documented open APIs, and this build environment cannot
   reach any of these hosts (every request is refused at the proxy before it
   leaves), so nothing here could be confirmed by trying it. Two are confirmed
   from published descriptions of the services instead, and carry
   `confirmed: true`:

     Energy Queensland  plain GeoJSON files, planned and unplanned separately
                        (energex_po_current_*.geojson, ergon_po_current_*)
     Western Power      a public anonymous ArcGIS feature service,
                        WP_Outage_Prod/FeatureServer/0

   The rest are read from each operator's own text or list view of current
   outages -- the accessible alternative to the map that most of them
   publish. That is a better target than the map's internal endpoint for two
   reasons: the page is findable and linked from their own site, where the
   endpoint is undocumented and changes without notice; and the page is
   rendered on the server, where the map is a JavaScript application a Worker
   cannot run. Whether any given one really does render its table server-side
   could not be checked from here, so parseOutageTable says which of the
   three things happened -- no table on the page (so it is drawn by
   JavaScript and needs a data endpoint after all), a table whose headings it
   could not match (and what those headings were), or a table it read.

   Those operators report as `unconfirmed` rather than as unavailable until
   one of their sources works, because "we have not connected this operator
   yet" and "this operator's feed is down" are different claims and only one
   of them is true. Every attempt is recorded with its HTTP status and a body
   excerpt in /api/outages/<state>. Correcting one is a single line below. */

const OUTAGE_STATES = ['nsw', 'qld', 'vic', 'sa', 'wa', 'tas', 'nt', 'act'];

function outageCacheUrl(state) {
  return 'https://newsradar-internal-cache.example/outages/' + state;
}
const OUTAGES_ALL_CACHE_URL = 'https://newsradar-internal-cache.example/outages-all';

/* Candidate field names per normalised field, matched case-insensitively and
   in priority order -- the same approach as the incident feeds, for the same
   reason: a dozen operators with no shared schema between them. */
const OUTAGE_FIELDS = {
  /* The towns an outage covers, kept apart from `location` because the two
     are not the same thing and the wrong one is actively misleading. The
     Victorian list carries both "Fault location: Albert Road, South
     Melbourne" -- a street -- and "Areas affected: South Melbourne". For
     knowing whether a town is out, the second is the answer and the first is
     noise, and column order alone was handing it to the street. */
  /* 'towns' itself is in the list because the table reader keys its records
     by the normalised field name -- the same reason 'when' and 'restore' are
     in theirs. Without it an "Areas affected" column is found, mapped, and
     then dropped on the way out. */
  towns: ['areasaffected', 'areaaffected', 'affectedarea', 'affectedareas',
    'suburbsaffected', 'suburbaffected', 'townsaffected', 'localities', 'areas', 'towns',
    /* Endeavour calls it cityname, and its street_name sits earlier in the
       record -- both contain "name", so without this the row's place came
       out as "230-234 CLIFTON AVE" rather than KEMPS CREEK. */
    'cityname', 'city', 'suburbname', 'localityname', 'town',
    /* Last, so an explicit "areas affected" still wins where a feed has
       both: Energex and Ergon name the towns in SUBURBS and the street
       detail in STREETS, and with only the latter matched their rows came
       out addressed to a road. */
    'suburbs', 'suburb'],
  /* NOCUSTOMERSIMPACTED is Western Power's real column name, confirmed from
     its published feature service; EVENT_ID is Energy Queensland's. The rest
     stay broad for the operators whose schema still hasn't been seen. */
  location: ['affected_area', 'affectedarea', 'suburb', 'suburbs', 'locality', 'localities',
    'location', 'locationname', 'location_name', 'area', 'areas', 'town', 'place',
    'street', 'streets', 'address', 'region', 'name', 'title'],
  status: ['status', 'outagestatus', 'currentstatus', 'jobstatus', 'stage', 'progress', 'phase',
    /* CitiPower and Powercor: "Crews Attending", "Partially Restored". */
    'crewstatus'],
  cause: ['cause', 'reason', 'outagecause', 'causedescription', 'causedesc', 'faulttype',
    'description', 'comment', 'comments', 'details', 'event', 'eventdescription'],
  /* The total first: Western Power also carries AFFECTED_AREA_NOCUSTOMERS,
     which is a per-area breakdown and would understate the outage. */
  customers: ['nocustomersimpacted', 'customersaffected', 'customeraffected', 'affectedcustomers',
    'numcustomersaffected', 'numcustomers', 'custaffected', 'customercount', 'noofcustomers',
    'impactedcustomers', 'customers', 'custs', 'numberofcustomers', 'affected_area_nocustomers'],
  start: ['outagestarttime', 'starttime', 'startdate', 'start', 'begin', 'reportedtime',
    'reported', 'firstreported', 'datereported', 'created', 'createddate', 'timeoff', 'timeadded'],
  restore: ['estimatedrestorationtime', 'estimatedrestoretime', 'estimatedrestoration',
    'expectedrestoration', 'restorationtime', 'restoretime', 'etr', 'eta', 'timeon',
    'estimatedtimeofrestoration', 'estrestoretime', 'estimatedon', 'restore',
    /* Energex and Ergon's name for it. Nothing in the hint vocabulary below
       matches "EST_FIX_TIME" either, so without this the estimate was read
       by neither pass and simply disappeared. */
    'estfixtime', 'fixtime'],
  kind: ['plannedoutage', 'outagetype', 'type', 'plannedtype', 'worktype', 'jobtype',
    'category', 'classification', 'kind'],
  id: ['incidentref', 'event_id', 'outageid', 'jobid', 'eventid', 'incidentid', 'enarnumber',
    /* CitiPower and Powercor's ORDER_ID. */
    'orderid',
    'id', 'reference', 'ref', 'objectid']
};

function usableScalar(v) {
  if (v === undefined || v === null) return '';
  /* An array of plain values is a list, and a list of towns is exactly what
     this dashboard is for. Western Power's own API sends
     areas: ["EMBLETON","BAYSWATER"], which matched the towns vocabulary by
     name and was then discarded for not being a string -- the field looked
     correctly mapped and yielded nothing, which is worse than not matching
     at all. Joined here, it goes on to splitTowns like any other list.
     An array containing objects is still refused: that is a shape this
     cannot read, and guessing at which property held the name would be
     inventing data. */
  if (Array.isArray(v)) {
    if (!v.length || v.some((x) => x && typeof x === 'object')) return '';
    return v.map((x) => String(x).trim()).filter(Boolean).join(', ');
  }
  if (typeof v === 'object') return '';
  const s = String(v).trim();
  return (s && s.toLowerCase() !== 'null' && s.toLowerCase() !== 'undefined') ? s : '';
}

function pickOutageField(lowered, kind, props) {
  const candidates = OUTAGE_FIELDS[kind] || [];
  for (const name of candidates) {
    const s = usableScalar(lowered[name]);
    if (s) return s;
  }
  /* Nothing matched by name. Before giving up, read the record's keys the way
     a table's headings are read -- same vocabulary, substring rather than
     exact. An exhaustive list of names can't be kept for publishers whose
     schema has never been seen, and this is the difference between reading
     "locality_name" or "affected_suburbs" and reporting the whole feed
     unreadable over a word this happens not to have listed. It runs only
     after the exact pass, so a field named precisely stays authoritative. */
  if (props) {
    for (const key of Object.keys(props)) {
      if (headingToField(key, OUTAGE_COLUMN_HINTS) !== kind) continue;
      const s = usableScalar(props[key]);
      if (!s) continue;
      /* A count has to actually be a number -- "customer_type": "Residential"
         matches the word and is not what was asked for. */
      if (kind === 'customers' && parseCustomerCount(s) === null) continue;
      return s;
    }
  }
  return '';
}

/* Customer counts arrive as numbers, numeric strings, "1,234", or a range
   like "50-100". Anything that isn't a definite number stays absent rather
   than becoming a 0 -- "0 customers affected" and "the operator didn't say"
   are very different claims to put on a dashboard. */
function parseCustomerCount(raw) {
  if (raw === '' || raw === null || raw === undefined) return null;
  const s = String(raw).replace(/,/g, '').trim();
  const m = /^(\d+)/.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  return isFinite(n) ? n : null;
}

/* Collapses records that share an incident id into the one event they
   describe. Only does anything when ids actually repeat, so a feed with one
   record per outage passes through untouched. */
function groupByIncident(rows) {
  const order = [];
  const byId = new Map();
  let anyRepeat = false;
  rows.forEach((r) => {
    if (!r.id) { order.push(r); return; }
    if (byId.has(r.id)) anyRepeat = true;
    else { byId.set(r.id, []); order.push(r.id); }
    byId.get(r.id).push(r);
  });
  if (!anyRepeat) return rows;

  return order.map((entry) => {
    if (typeof entry !== 'string') return entry;
    const group = byId.get(entry);
    if (group.length === 1) return group[0];

    const towns = [];
    group.forEach((g) => (g.towns || []).forEach((t) => { if (towns.indexOf(t) === -1) towns.push(t); }));
    const counts = group.map((g) => g.customers).filter((c) => c !== null && c !== undefined);
    /* A count repeated identically on every record of an event is the
       event's total restated, and summing it would multiply the outage by
       the number of rows describing it. A count of one per record is one
       premise each, and there the sum is the answer. */
    const same = counts.length && counts.every((c) => c === counts[0]);
    const customers = !counts.length ? null
      : ((same && counts[0] > 1) ? counts[0] : counts.reduce((a, b) => a + b, 0));

    return Object.assign({}, group[0], {
      location: towns.length ? towns.join(', ') : group[0].location,
      towns: towns.length ? towns : group[0].towns,
      moreTowns: undefined,
      customers,
      premises: group.length
    });
  });
}

/* Splits the town list an operator publishes as one string into the towns it
   actually names, so a single outage covering four of them can be found by
   any one of them. Kept as a list beside the original text rather than
   replacing it -- the operator's own wording is what matches their site.

   "+4 more" is counted, not expanded: Endeavour hides the rest behind a
   control, and inventing names for them would be worse than saying four are
   missing. */
function splitTowns(raw) {
  if (!raw) return { towns: [], more: 0 };
  const text = String(raw);
  const m = /\+\s*(\d+)\s*more/i.exec(text);
  const towns = text.replace(/\+\s*\d+\s*more/i, '')
    .split(/\s*[,;/]\s*|\s+&\s+|\s+\band\b\s+/i)
    .map((t) => t.trim().replace(/\s+/g, ' '))
    /* A street or a sentence is not a town. Length and digits catch most of
       it; the rest is caught by the word a street name ends in, since
       "Albert Road" carries no number and would otherwise pass as a place.
       Matched on the last word only, so St Marys and Bondi Junction survive. */
    .filter((t) => t && t.length <= 40 && !/\d/.test(t) &&
      !/\b(road|rd|street|st|avenue|ave|lane|ln|drive|dr|highway|hwy|court|ct|place|pl|parade|pde|crescent|cres|terrace|tce|close|boulevard|blvd|way|esplanade|esp)$/i
        .test(t));
  return { towns, more: m ? Number(m[1]) : 0 };
}

/* Planned works and faults read very differently to someone checking whether
   their power is coming back, so they are separated when the operator says
   which it is -- and left unlabelled when it doesn't, rather than guessed. */
function classifyOutage(kindText, statusText, causeText) {
  /* Western Power answers this with a PLANNEDOUTAGE flag rather than a word,
     and the flag arrives as a boolean, "Yes"/"No" or 1/0 depending on the
     output format asked for. Checked before the text match, because "No"
     contains none of the words below and would otherwise fall through to
     unlabelled. */
  const flag = String(kindText).trim().toLowerCase();
  if (flag === 'true' || flag === 'yes' || flag === '1') return 'planned';
  if (flag === 'false' || flag === 'no' || flag === '0') return 'unplanned';
  const hay = (kindText + ' ' + statusText + ' ' + causeText).toLowerCase();
  if (/\bunplanned|\bfault|emergency|unexpected/.test(hay)) return 'unplanned';
  if (/\bplanned|\bscheduled|maintenance/.test(hay)) return 'planned';
  return '';
}

/* Shape-tolerant normaliser for one operator's payload. Same contract as
   normaliseRecords(): returns the rows, plus `diagnostics` only when
   something genuinely looks wrong, so a network with no outages reads as
   quiet rather than broken. */
/* `opts.kindHint` is for operators that split planned from unplanned across
   separate files rather than flagging it on the record -- Energy Queensland
   does this -- so the file the row came from is the only thing that knows. A
   value carried on the record itself still wins. */
const FINISHED_STATUS_RE = /^(?:cancell?ed|completed?|restored|power restored|resolved|closed|finished)$/i;
function normaliseOutages(json, opts) {
  const kindHint = (opts && opts.kindHint) || '';
  const { records, envelope } = collectRecords(json);
  const outages = [];
  let staleDropped = 0, finishedDropped = 0;
  records.forEach(({ props, geometry }) => {
    const lowered = lowerKeyMap(props);
    const townsRaw = pickOutageField(lowered, 'towns', props);
    /* The towns win when the operator names them separately: that column is
       the answer to "is my town out", which is what this list is for. */
    const location = townsRaw || pickOutageField(lowered, 'location', props);
    const id = pickOutageField(lowered, 'id', props);
    /* A row with neither a place nor an identifier can't be shown or
       de-duplicated, so it isn't a row. */
    if (!location && !id) return;
    const status = pickOutageField(lowered, 'status', props);
    const cause = pickOutageField(lowered, 'cause', props);
    const kindText = pickOutageField(lowered, 'kind', props);
    const start = normaliseWhen(pickOutageField(lowered, 'start', props));
    const restore = normaliseWhen(pickOutageField(lowered, 'restore', props));
    /* A record the operator has left published long after its restoration
       time is history, not an outage. Counted, never dropped quietly --
       "no outages" and "the feed was filtered" look identical otherwise,
       and telling those apart is most of this file. */
    if (outageIsStale(start.when, restore.when)) { staleDropped++; return; }
    /* A job the operator itself says is over or called off is not a current
       outage. Reported 17 December: Energex's public layer carried 9
       "Completed" and 13 "Cancelled" jobs among its 126 rows, and every one
       was drawn and counted as live. Only a status that is exactly one of
       these words: "Partially Restored" is still an outage. */
    if (FINISHED_STATUS_RE.test(String(status || '').trim())) { finishedDropped++; return; }
    const split = splitTowns(townsRaw || location);
    outages.push(Object.assign({
      id: id || undefined,
      location: location || 'Outage ' + id,
      towns: split.towns.length ? split.towns : undefined,
      moreTowns: split.more || undefined,
      status: status || undefined,
      cause: cause || undefined,
      kind: classifyOutage(kindText, status, cause) || kindHint || undefined,
      customers: parseCustomerCount(pickOutageField(lowered, 'customers', props)),
      start: start.when || undefined,
      startIso: start.whenIso,
      restore: restore.when || undefined,
      restoreIso: restore.whenIso
    }, pickCoords(props, geometry)));
  });

  /* Endeavour publishes one record per affected PREMISE, not per outage:
     1,267 records for the nine outages its own site reports, each with a
     street, a town and customers_affected of 1. Read literally that is 1,267
     outages, which is both wrong and exactly the kind of wrong that looks
     plausible. Records sharing an incident id are one event, and the towns
     of that event are the distinct towns across its records -- which is also
     the answer to the "+4 more" their site hides. */
  const grouped = groupByIncident(outages);

  const result = { outages: grouped };
  if (staleDropped) result.staleDropped = staleDropped;
  if (finishedDropped) result.finishedDropped = finishedDropped;
  /* The field names that were actually there, reported on success as well as
     on failure -- the same reason a scrape reports its headings. A feed that
     reads but yields three fields has columns going unread, and this is the
     only way to see which. */
  if (records.length && records[0].props) result.columns = Object.keys(records[0].props).slice(0, 30);
  const noListFound = envelope === 'unrecognised';
  /* Every row read and every one finished is a quiet network, not a feed
     that could not be read. */
  if (!grouped.length && !finishedDropped && (records.length > 0 || noListFound)) {
    result.diagnostics = { envelope, recordsSeen: records.length, sampleKeys: result.columns || [] };
  }
  return result;
}

/* ---------- the operators' text/list views ----------
   Most distributors publish a plain list or "text view" of current outages
   alongside the map. See scrapeTable() for why the page is the better target
   and how it is read. "affected" on its own is deliberately NOT a customer
   word -- "Affected areas" is a heading several of them use for the place. */
const OUTAGE_COLUMN_HINTS = [
  /* Ahead of everything, including the street: an operator that names the
     towns separately has answered the question this list exists for. */
  { field: 'towns', words: ['areasaffected', 'areaaffected', 'affectedarea', 'suburbsaffected',
    /* Evoenergy's CSV heads this column "Affected Suburbs", which none of
       the above matched -- it fell through to the location vocabulary on
       the word "suburb" and the town list stopped being a town list. */
    'affectedsuburb', 'affectedtown', 'affectedlocalit',
    'townsaffected', 'areas'] },
  /* Ahead of 'cause', which claims anything containing "fault": the
     Victorian sites label the street as "Fault location", and mapping that
     to the cause both loses the street and overwrites the real cause, which
     appears later in the same card. */
  { field: 'location', words: ['faultlocation'] },
  { field: 'restore', words: ['restor', 'estimat', 'etr', 'expected', 'backon', 'fixtime'] },
  { field: 'start', words: ['start', 'began', 'begun', 'reported', 'commenc', 'since', 'timeoff'] },
  { field: 'customers', words: ['customer', 'premises', 'properties', 'impacted', 'supplies'] },
  { field: 'kind', words: ['planned', 'unplanned', 'outagetype', 'type', 'category'] },
  { field: 'id', words: ['reference', 'jobno', 'jobnumber', 'eventid', 'outageid', 'incident'] },
  { field: 'status', words: ['status', 'progress', 'stage', 'crew'] },
  { field: 'cause', words: ['cause', 'reason', 'fault', 'description', 'details', 'event'] },
  { field: 'location', words: ['suburb', 'locality', 'location', 'area', 'town', 'street',
    'address', 'region', 'place', 'name'] }
];

function parseOutageTable(html, opts) {
  /* Either column identifies a row: a table naming the towns and a table
     naming the street are both outage lists, and normaliseOutages prefers
     the towns when both are there. */
  let read = scrapeTable(html, OUTAGE_COLUMN_HINTS, 'towns');
  if (read.diagnostics) read = scrapeTable(html, OUTAGE_COLUMN_HINTS, 'location');
  if (read.diagnostics) return { outages: [], diagnostics: read.diagnostics };
  /* The table was found and understood. No rows means the operator has
     nothing out -- a result, not a failure -- so it returns a clean empty
     list with no diagnostics to make it look broken. */
  if (!read.records.length) return { outages: [], columns: read.headings };
  const out = normaliseOutages({ rows: read.records }, opts);
  out.columns = read.headings;
  return out;
}

/* Evoenergy offers its outages as a CSV download rather than publishing a
   feed or rendering a list a scraper can read -- its page says so in words.
   A CSV is a table with different punctuation, so the headings go through
   the same vocabulary as an HTML table and the rows come out shaped the same
   way; nothing downstream needs to know which it was.

   Quoted fields matter here and are not optional politeness: a cause like
   "Fault, under investigation" and a town list like "Braddon, Turner" both
   carry commas, and splitting naively would shift every later column by one
   and quietly mis-attribute the data rather than fail. */
function splitCsvLine(line) {
  const out = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      /* "" inside a quoted field is a literal quote, not the end of one. */
      if (c === '"' && line[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { out.push(field); field = ''; }
    else field += c;
  }
  out.push(field);
  return out.map((f) => f.trim());
}

function parseOutageCsv(text, opts) {
  if (!text || typeof text !== 'string') return { outages: [], diagnostics: { note: 'Empty response' } };
  /* An HTML error page served with a CSV's URL is a common failure and must
     not be read as a one-column table. */
  if (/^\s*<(?:!doctype|html)/i.test(text)) {
    return { outages: [], diagnostics: { note: 'Expected CSV, got an HTML page' } };
  }
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return { outages: [], diagnostics: { note: 'Empty response' } };

  const headings = splitCsvLine(lines[0]);
  const mapped = headings.map((h) => headingToField(h, OUTAGE_COLUMN_HINTS));
  if (!mapped.some((f) => f === 'towns' || f === 'location')) {
    return { outages: [], diagnostics: { note: 'CSV headings name no place', envelope: 'csv-unmapped', headings } };
  }
  const rows = [];
  let skipped = 0;
  for (let i = 1; i < lines.length; i++) {
    const cells = splitCsvLine(lines[i]);
    /* A short row is the file's, not ours: read what is there rather than
       dropping the row, since a trailing empty column is common. Empty cells
       are skipped rather than stored, which also means that where a file
       carries both a planned and an actual time for the same thing, the one
       that is filled in wins. */
    const rec = {};
    mapped.forEach((field, idx) => {
      if (!field || cells[idx] === undefined || cells[idx] === '') return;
      if (rec[field] === undefined) rec[field] = cells[idx];
    });
    if (!Object.keys(rec).length) continue;
    /* A file the operator writes month-first ("12/2/2026 6:05:00 AM" is 2
       December) is turned day-first here, once, so everything after -- the
       stale filter, the has-it-started check, the time shown on the page --
       reads it the Australian way like every other feed. Left as it was,
       any date with a day of 12 or less is a valid day-first date too:
       2 December read as 12 February, ten months past its restoration, and
       every current Evoenergy outage was dropped as stale on the 1st to the
       12th of each month. */
    if (opts && opts.monthFirst) {
      for (const f of Object.keys(rec)) {
        rec[f] = String(rec[f]).replace(/^(\d{1,2})([\/-])(\d{1,2})\2(\d{2,4})\b/, '$3$2$1$2$4');
      }
    }
    /* An export is not a list of what is out now. Evoenergy's file is 44 rows
       of cancelled, scheduled, in-progress and finished jobs while its own
       page says two outages affecting thirteen customers -- publishing the
       file's length would overstate the day twentyfold.

       `keepRow` is given the row by its own column names rather than the
       normalised fields, because the lifecycle lives in columns the outage
       vocabulary has no use for. Matching on the status text was the
       obvious thing and is the weaker one: the statuses here are Cancelled,
       Scheduled, Restored, Completed and a sentence beginning "Our crews are
       on their way", and any operator may add a sixth tomorrow that means
       "not out" and matches nothing. Whether a job has started and not yet
       ended does not depend on how it is worded. */
    if (opts && opts.keepRow) {
      const raw = {};
      headings.forEach((h, idx) => { raw[h] = cells[idx] === undefined ? '' : cells[idx]; });
      if (!opts.keepRow(raw)) { skipped++; continue; }
    }
    rows.push(rec);
  }
  /* Headings understood and no rows means nothing is out -- a result, not a
     failure, exactly as for a table. */
  if (!rows.length) return { outages: [], columns: headings, skipped };
  const out = normaliseOutages({ rows }, opts);
  out.columns = headings;
  if (skipped) out.skipped = skipped;
  return out;
}

/* The distribution networks, by state. `area` is what the operator actually
   covers -- worth showing, because "Essential Energy is unavailable" means
   something quite different in Sydney than it does in Dubbo.

   Each operator lists its candidate data URLs in order; the first that
   answers with recognisable rows wins and the rest aren't tried. `site` is
   the operator's own outage page, always shown so there is a way through even
   when every candidate fails. */
/* Exported so the scraper agent (scripts/scrape-outages.mjs) works from the
   same list as the Worker. Two copies of "who the operators are and where
   their page lives" would drift the first time one changed. */
/* CitiPower and Powercor's live outage feed: one public JSON file on S3
   behind both companies' outage maps,

     https://s3-ap-southeast-2.amazonaws.com/cppc-outage/outages.json

   found by the browser scraper among the requests their map pages make for
   themselves. Shape: { ROWSET: { createDateTime, ROW: [ ... ] } }, each row
   carrying BUSINESS, TOWN, POSTCODE, CUSTOMERS, CAUSE, CREW_STATUS,
   START_TIME, ETR and a polygon. On 16 October it held 22 outages -- Powercor
   18, CitiPower 4 -- where the browser, reading the rendered list pages, had
   17 and 0, and the Worker's plain fetch of those pages had nothing at all.

   ONE file for TWO operators, so each takes only its own rows by BUSINESS.
   The scraper once read this platform's shared list from both sites and
   showed every outage twice with the customer totals doubled; a filter
   here is what prevents the same thing.

   Rows are passed on GeoJSON-shaped so the polygon goes through the same
   geometryPoint every other operator's does. A file without a ROWSET is
   reported as unrecognised rather than as a quiet zero -- an empty list and
   a changed format look identical otherwise. Times are "17:00 16-10-2026",
   which parseLocalDateParts exists to read correctly. */
function parseCppcOutages(business) {
  const want = String(business).toLowerCase();
  return function (json) {
    if (!json || typeof json !== 'object' || !json.ROWSET || typeof json.ROWSET !== 'object') {
      return { outages: [], diagnostics: { envelope: 'unrecognised', expected: 'ROWSET.ROW',
        sampleKeys: Object.keys(json || {}).slice(0, 10) } };
    }
    const rows = Array.isArray(json.ROWSET.ROW) ? json.ROWSET.ROW : [];
    const mine = rows.filter((r) => r && String(r.BUSINESS || '').toLowerCase() === want);
    const fc = { features: mine.map((r) => {
      const { geometry, centre, ...props } = r;
      return { properties: props, geometry };
    }) };
    const result = normaliseOutages(fc);
    /* When the file is fine but holds nothing for this business,
       normaliseOutages has nothing to diagnose -- and nothing should be
       diagnosed: zero outages in one of the two areas is an ordinary day. */
    return result;
  };
}

/* Power Outages Australia: an independent site that collects the outages
   distributors publish and serves them, nationally, as one JSON feed --
   the feed its own map reads. Used for the operators whose own pages
   cannot be read (bot checks, browser-only lists), and only as a last
   resort behind the operator's own sources.

   Agreed with the dashboard's owner on 19 Oct 2026, after reading POA's
   robots.txt (crawling and live answers allowed; training not) and its
   /terms/ (no ownership claimed; data indicative only; attribute to the
   reporting distributor and link to it as the authority). The rows are
   tagged `via`, so the page says whose account they are, and the
   operator's own map stays the link. It is not a published API: if its
   shape changes, the parser reports it rather than serving a zero.

   Not covered by POA, by its own terms: Energex, Ergon, Power and Water.
   POA's `sources` lists every distributor it collects, with its own ok
   flag; `byDistributor` lists only those with outages, so a quiet network
   is absent from it and that is not a gap. */
export const POA_FEED_URL = 'https://poa-outages-api.sk-9b3.workers.dev/outages';
const POA_MAP_URL = 'https://poweroutagesaustralia.com.au/map/?distributor=';
/* Older than this and POA's own collection has stalled; its rows would be
   history passed off as current. Its terms say it is "normally current
   within minutes". */
const POA_MAX_AGE_MS = 3 * 3600 * 1000;

/* A suburb entry as a place name, whatever shape it arrives in. */
function poaPlace(x) {
  if (x == null) return '';
  if (typeof x === 'string') return x.trim();
  if (typeof x === 'object') return String(x.name || x.suburb || x.locality || x.label || '').trim();
  return '';
}
/* POA's `centre` as GeoJSON, whichever form it takes. Australia's
   longitudes (110-155) and latitudes (-9 to -44) cannot be confused, so a
   bare pair is ordered by magnitude rather than trusted. */
function poaCentre(c) {
  if (!c) return null;
  let a, b;
  if (Array.isArray(c) && c.length >= 2) { a = Number(c[0]); b = Number(c[1]); }
  else if (typeof c === 'object') {
    a = Number(c.lng !== undefined ? c.lng : c.lon !== undefined ? c.lon : c.longitude);
    b = Number(c.lat !== undefined ? c.lat : c.latitude);
  } else return null;
  if (!isFinite(a) || !isFinite(b)) return null;
  const lon = Math.abs(a) > 90 ? a : b, lat = Math.abs(a) > 90 ? b : a;
  return { type: 'Point', coordinates: [lon, lat] };
}

export function parsePoaOutages(distributor) {
  const want = String(distributor).toLowerCase();
  return function (json, nowMs) {
    if (!json || typeof json !== 'object' || !Array.isArray(json.outages)) {
      return { outages: [], diagnostics: { envelope: 'unrecognised', expected: 'outages[]',
        sampleKeys: Object.keys(json || {}).slice(0, 10) } };
    }
    /* POA reports on its own collection per distributor. A distributor it
       does not carry, or whose collection it says failed, has an empty
       list that means "unknown", not "no outages" -- so it is reported as
       unreadable rather than as a quiet network. */
    const sources = Array.isArray(json.sources) ? json.sources : [];
    const src = sources.find((x) => x && String(x.name || '').toLowerCase() === want);
    const listed = json.byDistributor && Object.keys(json.byDistributor).some((k) => k.toLowerCase() === want);
    if (!src && !listed) {
      return { outages: [], diagnostics: { note: 'Power Outages Australia does not carry ' + distributor } };
    }
    if (src && src.ok === false) {
      return { outages: [], diagnostics: { note: 'Power Outages Australia reports its own collection from ' + distributor + ' failing' } };
    }
    const gen = Date.parse(json.generatedAt || '');
    const now = nowMs || Date.now();
    if (isFinite(gen) && now - gen > POA_MAX_AGE_MS) {
      return { outages: [], diagnostics: { note: 'Power Outages Australia feed last generated ' +
        Math.round((now - gen) / 60000) + ' minutes ago' } };
    }
    const fc = { features: json.outages
      .filter((o) => o && String(o.distributor || '').toLowerCase() === want)
      .map((o) => {
        const towns = (Array.isArray(o.suburbs) ? o.suburbs : (o.suburbs ? [o.suburbs] : []))
          .map(poaPlace).filter(Boolean);
        /* `scheduled` is POA's planned flag; `type` is 'planned' or
           'unplanned'. Compared whole -- "unplanned" contains "plan". */
        const planned = o.scheduled === true || /^(planned|scheduled)$/i.test(String(o.type || '').trim());
        return { properties: {
          id: o.id,
          suburbs: towns.join(', '),
          customersAffected: o.customersAffected,
          startTime: o.startTime,
          estimatedRestoration: o.estimatedRestoration,
          type: planned ? 'Planned' : (o.type || 'Unplanned'),
          /* crewStatus is the operator's own words ("Our crews are
             travelling to this area"); status is POA's. Its "active" says
             only that the outage is listed, so it is not shown. */
          status: o.crewStatus || (o.status && o.status !== 'active' ? String(o.status).replace(/-/g, ' ') : undefined),
          cause: o.cause
        }, geometry: poaCentre(o.centre) || o.geometry || null };
      }) };
    return normaliseOutages(fc);
  };
}
/* One POA fallback source for one distributor. `shared` lets every
   network read the one national response a capture fetches, rather than
   fetching it once per network. */
function poaSource(distributor, slug) {
  return { url: POA_FEED_URL, format: 'json', parse: parsePoaOutages(distributor), shared: true,
    via: 'Power Outages Australia', viaUrl: POA_MAP_URL + slug };
}

export const OUTAGE_NETWORKS = {
  nsw: {
    name: 'New South Wales',
    networks: [
      /* Ausgrid publishes a list view of its outage map -- a page, not an
         application, so it can be read server-side. */
      { name: 'Ausgrid', area: 'Sydney, Central Coast and the Hunter',
        site: 'https://www.ausgrid.com.au/outages-list',
        sources: [
          { url: 'https://www.ausgrid.com.au/outages-list', format: 'text', parse: parseOutageTable },
          { url: 'https://www.ausgrid.com.au/Outages/Current-Outages', format: 'text', parse: parseOutageTable }
        ] },
      /* Endeavour's outage map draws its list in the browser, so there is no
         table on the page to read -- but they publish the same data properly,
         through an Opendatasoft open data portal, anonymous and key-free.
         Unplanned and planned are separate datasets, hence the parts.
         The export returns the whole set as GeoJSON; /records is capped at
         100 by the platform, so it is the fallback rather than the primary. */
      { name: 'Endeavour Energy', area: "Sydney's greater west, Blue Mountains, Southern Highlands and Illawarra",
        confirmed: true, combine: true,
        site: 'https://www.endeavourenergy.com.au/power-outages/outage-map',
        sources: [
          { part: 'unplanned', url: 'https://data.endeavourenergy.com.au/api/explore/v2.1/catalog/datasets/outagecustomerlive/exports/geojson',
            format: 'json', parse: (j) => normaliseOutages(j, { kindHint: 'unplanned' }) },
          { part: 'unplanned', url: 'https://data.endeavourenergy.com.au/api/explore/v2.1/catalog/datasets/outagecustomerlive/records?limit=100',
            format: 'json', parse: (j) => normaliseOutages(j, { kindHint: 'unplanned' }) },
          { part: 'planned', url: 'https://data.endeavourenergy.com.au/api/explore/v2.1/catalog/datasets/plannedoutagecustomer/exports/geojson',
            format: 'json', parse: (j) => normaliseOutages(j, { kindHint: 'planned' }) },
          { part: 'planned', url: 'https://data.endeavourenergy.com.au/api/explore/v2.1/catalog/datasets/plannedoutagecustomer/records?limit=100',
            format: 'json', parse: (j) => normaliseOutages(j, { kindHint: 'planned' }) }
        ] },
      /* Essential Energy answers a bot challenge rather than its outage page,
         so their own site cannot be a source here (see looksLikeBotChallenge).
         Power Outages Australia republishes the same distributors' public
         data and is used as a fallback -- tried last, and tagged with `via`
         so the page can say whose figures these are. That matters on an
         operational dashboard: an aggregator is a second-hand account, it
         states itself that some networks are not covered, and it must not be
         mistaken for the operator's own numbers. The operator's page is still
         what `site` links to. */
      { name: 'Essential Energy', area: 'Regional and rural NSW',
        site: 'https://www.essentialenergy.com.au/outages-and-faults/power-outages',
        sources: [
          { url: 'https://www.essentialenergy.com.au/outages-and-faults/power-outages', format: 'text', parse: parseOutageTable },
          poaSource('Essential Energy', 'essential-energy')
        ] }
    ]
  },
  /* Energy Queensland is the one operator whose feeds are properly confirmed:
     it publishes plain GeoJSON files, and they split planned from unplanned
     across separate files rather than flagging it per record -- hence
     `combine` (fetch both and merge, rather than first-one-wins) and the
     kind hints. A third file each, *_po_future_planned.geojson, carries works
     scheduled for later; left out deliberately, since a dashboard of what is
     happening now shouldn't be padded with next month's roadworks. */
  qld: {
    name: 'Queensland',
    networks: [
      { name: 'Energex', area: 'South East Queensland', confirmed: true, combine: true,
        site: 'https://www.energex.com.au/outages/outage-finder/outage-finder-map',
        sources: [
          { part: 'unplanned', url: 'https://www.energex.com.au/static/Energex/energex_po_current_unplanned.geojson',
            format: 'json', parse: (j) => normaliseOutages(j, { kindHint: 'unplanned' }) },
          { part: 'planned', url: 'https://www.energex.com.au/static/Energex/energex_po_current_planned.geojson',
            format: 'json', parse: (j) => normaliseOutages(j, { kindHint: 'planned' }) },
          /* Energex's own site sits behind a bot challenge. The same outage
             areas are also published as an open ArcGIS feature service --
             the layer behind the Queensland Reconstruction Authority's
             "Energex & Ergon Current Outages" web map and Brisbane City
             Council's emergency dashboard. Reading a layer anyone may query
             is not a way around the challenge on the website; it is a
             second, public address for the same facts. It carries planned
             and unplanned together, so `whenAllFail` holds it back as a
             whole-network last resort rather than merging it into a part. */
          { whenAllFail: true,
            url: 'https://services.arcgis.com/bfVzktoY0OhzQCDj/arcgis/rest/services/VwEnergexOutages/FeatureServer/0/query?where=1%3D1&outFields=*&outSR=4326&resultRecordCount=400&f=geojson',
            format: 'json', parse: normaliseOutages,
            via: 'ArcGIS Online', viaUrl: 'https://www.arcgis.com/home/item.html?id=22eb173943984e86a9e03c3e04b64635' },
          /* Layer 0 is the outage areas; layer 1 is the same events as
             points. Either answers the question, so the second is only
             reached if the first has gone too. */
          { whenAllFail: true,
            url: 'https://services.arcgis.com/bfVzktoY0OhzQCDj/arcgis/rest/services/VwEnergexOutages/FeatureServer/1/query?where=1%3D1&outFields=*&outSR=4326&resultRecordCount=400&f=geojson',
            format: 'json', parse: normaliseOutages,
            via: 'ArcGIS Online', viaUrl: 'https://www.arcgis.com/home/item.html?id=b568ce59af7c4f848705a7b600f66334' }
        ] },
      { name: 'Ergon Energy', area: 'Regional Queensland', confirmed: true, combine: true,
        site: 'https://www.ergon.com.au/network/outages/outage-finder/outage-finder-map',
        sources: [
          { part: 'unplanned', url: 'https://www.ergon.com.au/static/Ergon/ergon_po_current_unplanned.geojson',
            format: 'json', parse: (j) => normaliseOutages(j, { kindHint: 'unplanned' }) },
          { part: 'planned', url: 'https://www.ergon.com.au/static/Ergon/ergon_po_current_planned.geojson',
            format: 'json', parse: (j) => normaliseOutages(j, { kindHint: 'planned' }) }
          ,
          /* Ergon's counterpart to the Energex layer above, from the same
             QRA web map. Same reasoning: a layer anyone may query, carrying
             the whole network, so it is held back by `whenAllFail` rather
             than merged into a part -- alongside the two GeoJSON files it
             would count every row twice. */
          { whenAllFail: true,
            url: 'https://services.arcgis.com/33eHbTVqo7gtiCE8/arcgis/rest/services/VwErgonOutages/FeatureServer/0/query?where=1%3D1&outFields=*&outSR=4326&resultRecordCount=400&f=geojson',
            format: 'json', parse: normaliseOutages,
            via: 'ArcGIS Online', viaUrl: 'https://www.arcgis.com/home/item.html?id=bc6a594873cb40208a9f81fdedcfb9c6' },
          /* Ergon's own outage-finder text view, last of all for the same
             reason: it carries planned and unplanned together. */
          { whenAllFail: true, url: 'https://www.ergon.com.au/network/outages/outage-finder/outage-finder-text',
            format: 'text', parse: parseOutageTable }
        ] }
    ]
  },
  vic: {
    name: 'Victoria',
    networks: [
      /* AusNet's tracker is a Salesforce Sites page, which is rendered on the
         server -- more promising for a scrape than the main site's map. */
      { name: 'AusNet Services', area: 'Eastern and north-eastern Victoria',
        site: 'https://www.ausnetservices.com.au/outages',
        sources: [
          { url: 'https://ausnetservices.my.salesforce-sites.com/OutageTracker/', format: 'text', parse: parseOutageTable },
          { url: 'https://www.ausnetservices.com.au/outages', format: 'text', parse: parseOutageTable },
          poaSource('AusNet Services', 'ausnet-services')
        ] },
      /* CitiPower, Powercor and United Energy are one operator group on one
         platform, and each publishes the same "full outage list" page. */
      /* Both read the shared feed behind their maps first (see
         parseCppcOutages), each taking its own rows; the rendered list page
         stays behind it as a fallback. confirmed, because it is a published
         machine-readable feed rather than a page being scraped. */
      { name: 'Powercor', area: 'Western Victoria', confirmed: true,
        site: 'https://www.powercor.com.au/power-outages-and-emergencies/full-outage-list/',
        sources: [
          { url: 'https://s3-ap-southeast-2.amazonaws.com/cppc-outage/outages.json', format: 'json', parse: parseCppcOutages('Powercor') },
          { url: 'https://www.powercor.com.au/power-outages-and-emergencies/full-outage-list/', format: 'text', parse: parseOutageTable }
        ] },
      { name: 'CitiPower', area: 'Inner Melbourne', confirmed: true,
        site: 'https://www.citipower.com.au/power-outages-and-emergencies/full-outage-list/',
        sources: [
          { url: 'https://s3-ap-southeast-2.amazonaws.com/cppc-outage/outages.json', format: 'json', parse: parseCppcOutages('CitiPower') },
          { url: 'https://www.citipower.com.au/power-outages-and-emergencies/full-outage-list/', format: 'text', parse: parseOutageTable }
        ] },
      /* The list page below now answers 404; the site's outage page moved to
         /outage-map (found by scripts/probe-embeddable.mjs), so that is the
         page readers are sent to. The source stays until its data is found. */
      { name: 'United Energy', area: 'South-eastern Melbourne and the Mornington Peninsula',
        site: 'https://www.unitedenergy.com.au/outage-map',
        sources: [
          { url: 'https://www.unitedenergy.com.au/power-outages-and-emergencies/full-outage-list/', format: 'text', parse: parseOutageTable },
          poaSource('United Energy', 'united-energy')
        ] },
      { name: 'Jemena', area: 'North-western Melbourne',
        /* The old path redirects twice -- jemena.com.au/electricity/outages
           to www, then to this. Each hop is a chance to lose the page, and
           the capture recorded the whole chain, so the destination is used
           directly. */
        site: 'https://www.jemena.com.au/outages/electricity-outages/',
        sources: [
          { url: 'https://www.jemena.com.au/outages/electricity-outages/', format: 'text', parse: parseOutageTable },
          poaSource('Jemena', 'jemena')
        ] }
    ]
  },
  sa: {
    name: 'South Australia',
    networks: [
      /* SA Power Networks runs its outage report as a separate application
         rather than a page on the main site, and publishes no list view that
         could be found. These are the app's own paths -- the most likely
         place a readable list lives. */
      { name: 'SA Power Networks', area: 'All of South Australia',
        site: 'https://outage.apps.sapowernetworks.com.au/OutageReport/OutageMap',
        sources: [
          { url: 'https://outage.apps.sapowernetworks.com.au/OutageReport/OutageList', format: 'text', parse: parseOutageTable },
          { url: 'https://outage.apps.sapowernetworks.com.au/OutageReport/api/outages', format: 'json', parse: normaliseOutages },
          { url: 'https://www.sapowernetworks.com.au/outages/', format: 'text', parse: parseOutageTable },
          /* Last resort: the same data republished by Power Outages
             Australia. Tagged `via` so the page says whose figures these
             are -- an aggregator is a second-hand account. */
          poaSource('SA Power Networks', 'sa-power-networks')
        ] }
    ]
  },
  wa: {
    name: 'Western Australia',
    networks: [
      /* Western Power's outage map is backed by a public, anonymous ArcGIS
         feature service. Its columns (AFFECTED_AREA, NOCUSTOMERSIMPACTED,
         OUTAGESTARTTIME, ESTIMATEDRESTORATIONTIME, PLANNEDOUTAGE, INCIDENTREF)
         are in OUTAGE_FIELDS. resultRecordCount is well under the service's
         2,000 page size and keeps one bad day from returning a payload this
         Worker has to parse inside a small CPU budget. */
      { name: 'Western Power', area: 'South-west interconnected system (Perth and the south-west)',
        confirmed: true,
        site: 'https://www.westernpower.com.au/faults-outages/power-outages/',
        sources: [
          { url: 'https://services2.arcgis.com/tBLxde4cxSlNUxsM/ArcGIS/rest/services/WP_Outage_Prod/FeatureServer/0/query?where=1%3D1&outFields=*&outSR=4326&resultRecordCount=400&f=geojson',
            format: 'json', parse: normaliseOutages },
          { url: 'https://services2.arcgis.com/tBLxde4cxSlNUxsM/ArcGIS/rest/services/WP_Outage_Prod/FeatureServer/0/query?where=1%3D1&outFields=*&resultRecordCount=400&f=json',
            format: 'json', parse: normaliseOutages },
          /* Western Power's own API, which its outage page calls on load.
             First-party and so in principle the better source, but it is
             listed behind the feature service rather than ahead of it: the
             service's AFFECTED_AREA is a proven town list and this one's
             `areas` field has not been seen yet. Promoting it before its
             shape is known would risk trading town-level accuracy for
             provenance, which is the wrong way round for this dashboard. */
          { url: 'https://www.westernpower.com.au/api/corp/outage/all-outages',
            format: 'json', parse: normaliseOutages }
        ] },
      { name: 'Horizon Power', area: 'Regional and remote WA',
        site: 'https://www.horizonpower.com.au/faults-outages/',
        sources: [
          { url: 'https://www.horizonpower.com.au/faults-outages/power-outages/', format: 'text', parse: parseOutageTable },
          { url: 'https://www.horizonpower.com.au/faults-outages/', format: 'text', parse: parseOutageTable },
          poaSource('Horizon Power', 'horizon-power')
        ] }
    ]
  },
  tas: {
    name: 'Tasmania',
    networks: [
      { name: 'TasNetworks', area: 'All of Tasmania',
        site: 'https://www.tasnetworks.com.au/outages',
        sources: [
          /* Their own page fetches this on load -- an OData endpoint, found
             by watching what the site asks for rather than by guessing. A
             JSON list beats scraping the rendered table, and if its shape
             is not recognised the reader falls through to that table. */
          { url: 'https://www.tasnetworks.com.au/api/odata/GetPowerOutages',
            format: 'json', parse: normaliseOutages },
          /* /current-power-outages 301s here; following the redirect
             ourselves saves a hop and stops a future redirect change from
             looking like an outage. */
          { url: 'https://www.tasnetworks.com.au/outages', format: 'text', parse: parseOutageTable },
          /* Last resort: the same data republished by Power Outages
             Australia. Tagged `via` so the page says whose figures these
             are -- an aggregator is a second-hand account. */
          poaSource('TasNetworks', 'tasnetworks')
        ] }
    ]
  },
  nt: {
    name: 'Northern Territory',
    networks: [
      { name: 'Power and Water Corporation', area: 'All of the Northern Territory',
        site: 'https://www.powerwater.com.au/outages',
        sources: [
          { url: 'https://www.powerwater.com.au/outages/current-outages', format: 'text', parse: parseOutageTable },
          { url: 'https://www.powerwater.com.au/outages', format: 'text', parse: parseOutageTable }
        ] }
    ]
  },
  act: {
    name: 'Australian Capital Territory',
    networks: [
      { name: 'Evoenergy', area: 'All of the ACT',
        site: 'https://www.evoenergy.com.au/Outages',
        confirmed: true,
        sources: [
          /* Evoenergy's page renders its list into a DataTable the extractor
             could not read, but the page also offers the same outages as a
             CSV download, and links to it in as many words. A file the
             operator publishes for anyone to download is a better source
             than the markup around it. */
          { url: 'https://www.evoenergy.com.au/api/sitecore/Outage/ExportOutages',
            format: 'text',
            /* Out right now means started and not yet finished. A cancelled
               or scheduled job has no actual start; a restored one has an
               actual end. This is a deliberate choice to match what
               Evoenergy itself reports -- "currently 2 outages affecting 13
               customers" -- which means future planned work is left out.
               A planned outage that is under way has an actual start like
               any other and is kept, so this excludes what has not begun,
               not planned work as a category. */
            parse: (t) => parseOutageCsv(t, {
              monthFirst: true,
              keepRow: (r) => !!String(r['Actual Start'] || '').trim()
                && !String(r['Actual End'] || '').trim()
            }) },
          { url: 'https://www.evoenergy.com.au/Outages', format: 'text', parse: parseOutageTable },
          { url: 'https://www.actewagl.com.au/outages', format: 'text', parse: parseOutageTable },
          /* Last resort: the same data republished by Power Outages
             Australia. Tagged `via` so the page says whose figures these
             are -- an aggregator is a second-hand account. */
          poaSource('Evoenergy', 'evoenergy')
        ] }
    ]
  }
};

/* Some operators put their outage page behind a bot challenge -- a 403
   carrying "Just a moment..." or "Checking your browser" rather than the
   page. That is a decision they have made about automated access, not a
   broken URL and not a puzzle to solve: no header makes a JavaScript
   challenge pass, and dressing the request up to look less like a robot in
   order to get through one would be evading an access control rather than
   reading something published for machines. So it is detected, named, and
   left alone -- the reader gets sent to the operator's own map, and the fix,
   if there is one, is a feed the operator actually publishes. */
function looksLikeBotChallenge(text) {
  return /just a moment|attention required|checking your browser|cf-browser-verification|enable javascript and cookies|ddos protection/i
    .test(String(text || ''));
}

/* A hard ceiling on upstream calls for one state's refresh, so that on a bad
   day where everything fails an unbounded sweep can't eat the invocation's
   50-subrequest budget. Operators past the ceiling are reported as
   not-yet-checked rather than as failed.

   It has to clear the busiest state with room to spare, not just fit it. NSW
   now has eight sources across its three operators, and at a ceiling of seven
   Essential Energy's fallback was silently never reached -- the budget ran
   out one source short, and nothing said so. The outage refresh has its own
   cron tick now (it alternates with the incidents), so the headroom is there. */
const MAX_OUTAGE_ATTEMPTS_PER_STATE = 12;

/* Fetches every operator in a state, normalises, and caches the result.
   Parsing happens here on the cron rather than on a visitor's request, for
   the same CPU-budget reason as the incident feeds. A total failure leaves
   the previous cache entry in place. */
/* Rows from a third-party source carry its name, so each outage -- in a
   popup, in the list -- says whose account it is, not only the footer. */
function viaRows(rows, source) {
  return source.via ? rows.map((o) => Object.assign({}, o, { via: source.via })) : rows;
}

async function refreshStateOutages(state) {
  const group = OUTAGE_NETWORKS[state];
  if (!group) return { ok: false, state, error: 'Unknown state' };

  let budget = MAX_OUTAGE_ATTEMPTS_PER_STATE;
  const networks = [];

  for (const net of group.networks) {
    const entry = { name: net.name, area: net.area, site: net.site, confirmed: net.confirmed,
      ok: false, count: 0, outages: [] };
    const attempts = [];
    let drifted = null;

    /* `combine` means the sources are complementary parts of one picture --
       planned and unplanned published separately -- rather than fallbacks for
       each other. `part` says which is which: within a part the first success
       wins and the rest are its fallbacks, and the parts are then merged.
       Without that distinction a part's fallback would be fetched even after
       its primary succeeded and every row would be counted twice. */
    const partsDone = new Set();
    /* `whenAllFail` holds a source back until every other one has been tried.
       A `combine` network's sources are parts of one picture, so a fallback
       that carries the whole picture cannot sit inside a part -- merged with
       the parts it would double-count, and pinned to one part it would be
       skipped whenever that part happened to succeed. Held to the end it is
       what it actually is: a replacement for the lot. */
    const primary = net.sources.filter((s) => !s.whenAllFail);
    const lastResort = net.sources.filter((s) => s.whenAllFail);
    for (const source of primary) {
      if (budget <= 0) break;
      const part = source.part || source.url;
      if (net.combine && partsDone.has(part)) continue;
      budget--;
      /* tryIncidentSource is the generic "fetch, check, parse, never throw"
         step -- the same headers, timeout and HTML-instead-of-JSON detection
         apply here, so it is reused rather than duplicated. */
      const result = await tryIncidentSource(source);
      if (!result.ok) { attempts.push({ url: source.url, error: result.error, via: source.via }); continue; }
      if (result.parsed.diagnostics) {
        attempts.push({ url: source.url, error: 'Responded, but no recognisable outage fields', via: source.via });
        if (!drifted) drifted = { source, parsed: result.parsed };
        continue;
      }
      entry.ok = true;
      entry.outages = entry.outages.concat(viaRows(result.parsed.outages, source));
      entry.count = entry.outages.length;
      entry.sourceUrl = entry.sourceUrl || source.url;
      if (result.parsed.columns) entry.columns = result.parsed.columns;
      /* Added, because a combined operator reads several parts and the
         count has to be the total across them, not whichever part ran
         last. */
      if (result.parsed.staleDropped) {
        entry.staleDropped = (entry.staleDropped || 0) + result.parsed.staleDropped;
      }
      if (source.via) { entry.via = source.via; entry.viaUrl = source.viaUrl; }
      partsDone.add(part);
      if (!net.combine) break;
    }

    if (!entry.ok) {
      for (const source of lastResort) {
        if (budget <= 0) break;
        budget--;
        const result = await tryIncidentSource(source);
        if (!result.ok) { attempts.push({ url: source.url, error: result.error, via: source.via }); continue; }
        if (result.parsed.diagnostics) {
          attempts.push({ url: source.url, error: 'Responded, but no recognisable outage fields', via: source.via });
          if (!drifted) drifted = { source, parsed: result.parsed };
          continue;
        }
        entry.ok = true;
        entry.outages = viaRows(result.parsed.outages, source);
        entry.count = entry.outages.length;
        entry.sourceUrl = source.url;
        if (result.parsed.columns) entry.columns = result.parsed.columns;
        /* Assigned, not accumulated: this branch takes the first source
           that answers and the others are never read. */
        if (result.parsed.staleDropped) entry.staleDropped = result.parsed.staleDropped;
        if (source.via) { entry.via = source.via; entry.viaUrl = source.viaUrl; }
        break;
      }
    }

    if (!entry.ok && drifted) {
      /* Answered, shape unrecognised. Worth saying apart from "down",
         because it is a parser fix rather than an outage -- but NOT worth
         calling a report, which is what this used to do by setting ok.
      
         Marking it ok put the operator into `reporting`, and `reporting`
         drives both the state's ok flag and `complete`. So South Australia
         answered ok:true, complete:true, count:0 -- "every operator
         reported and there are no outages in South Australia" -- when in
         fact all four of its sources had failed: two with an Incapsula 403
         and two with an unreadable page. On a dashboard used to decide where
         to send people during a storm, a confident zero is the worst
         available way to be wrong, and it is worse than an error because
         nobody investigates a quiet state.
      
         So the distinction is kept in its own flag and the operator is not
         counted as having reported. */
      entry.unreadable = true;
      entry.sourceUrl = drifted.source.url;
      entry.diagnostics = drifted.parsed.diagnostics;
    }
    if (!entry.ok) {
      /* Judged on the operator's own sources only. Whether a third-party
         fallback happened to answer is a separate fact -- "this operator
         blocks us" stays true either way, and it is the one that tells you no
         amount of URL-fixing will help. */
      const own = attempts.filter((a) => !a.via);
      const challenged = own.length && own.every((a) => looksLikeBotChallenge(a.error));
      if (entry.unreadable && !challenged) {
        /* Said plainly, because the three cases need different responses:
           blocked is a conversation with the operator, unreadable is a
           parser fix here, and down is a wait. */
        entry.error = 'Their outage page answered but could not be read — the page layout has '
          + 'probably changed. Their own map is linked and still works in a browser.';
      } else if (challenged) {
        entry.blocked = true;
        entry.error = 'This operator blocks automated access to its outage page (bot challenge)'
          + (attempts.length > own.length ? ', and the third-party fallback did not answer either' : '')
          + '. Their own map is linked and still works in a browser.';
      } else {
        entry.error = attempts.length
          ? (attempts.length === 1 ? attempts[0].error
            : 'All ' + attempts.length + ' sources failed — ' + attempts.map((a) => a.error).join(' | '))
          : 'Not checked on this pass';
      }
      /* An operator whose endpoint was never confirmed failing is a different
         claim from a confirmed one going down: the first means we haven't
         found its feed yet, the second means its feed is broken. Reporting
         both as "unavailable" would be telling the reader we looked when we
         haven't. */
      /* A blocked operator is not an unfound feed -- we found the page, they
         declined to serve it to us. Saying "not connected yet" would imply
         there is a URL still to find. */
      if (!net.confirmed && !entry.blocked) entry.unconfirmed = true;
    }
    if (attempts.length) entry.attempts = attempts;
    networks.push(entry);
  }

  /* Merge for the state-level list, tagging each row with the operator that
     reported it -- without that tag a list spanning three networks gives no
     way to tell which one to ring.

     De-duplicated on what identifies an outage rather than on the whole
     record: the same job routinely appears twice on one page (a summary row
     and a detail row, or a desktop and a mobile table) differing only in some
     column we don't read, and an exact-record compare misses that. An
     overstated customer count is worse than an understated one here, because
     it still looks plausible -- nobody double-takes at a bigger number. */
  const outages = [];
  const seenRows = new Set();
  networks.forEach((net) => {
    (net.outages || []).forEach((o) => {
      /* Deliberately not keyed on the operator. CitiPower and Powercor
         publish one combined list on both their sites, so reading each
         returned the same events twice with the customer totals doubled to
         match. Two operators in one state reporting the identical place,
         count and times is the same event republished, not a coincidence. */
      const key = [o.id || '', o.location || '', o.customers, o.start || '', o.restore || '']
        .join('|').toLowerCase().replace(/\s+/g, ' ');
      if (seenRows.has(key)) return;
      seenRows.add(key);
      outages.push(Object.assign({ network: net.name }, o));
    });
  });
  outages.sort((a, b) => {
    const ca = a.customers === null || a.customers === undefined ? -1 : a.customers;
    const cb = b.customers === null || b.customers === undefined ? -1 : b.customers;
    if (cb !== ca) return cb - ca;
    return (Date.parse(b.startIso || 0) || 0) - (Date.parse(a.startIso || 0) || 0);
  });

  /* Same reasoning as the scraper: an operator whose rows were all claimed
     by another must not read as "none listed". */
  networks.forEach((n) => {
    const before = (n.outages || []).length;
    const kept = outages.filter((o) => o.network === n.name).length;
    if (before && !kept) {
      const owner = outages.find((o) => (n.outages || []).some((x) =>
        x.location === o.location && x.customers === o.customers));
      if (owner) { n.mergedInto = owner.network; n.count = 0; }
    }
  });

  /* Before anything is counted: a job that has not started is scheduled
     work, not a fault, whatever the operator's flag says. See markUpcoming. */
  const reclassifiedUpcoming = markUpcoming(outages, state);
  const upcoming = outages.filter((o) => o.upcoming);

  const reporting = networks.filter((n) => n.ok);
  const customers = outages.reduce((sum, o) => sum + (o.customers || 0), 0);
  /* "Customers affected" has to mean people without power now. Planned work
     is mostly scheduled, often for a date that has not arrived, and it
     dominates these lists -- rolling it into one headline turns a handful of
     live faults into a number several times larger than anything actually
     happening. Counted, but counted separately. */
  const unplanned = outages.filter((o) => o.kind !== 'planned');
  const planned = outages.filter((o) => o.kind === 'planned');
  const unplannedCustomers = unplanned.reduce((sum, o) => sum + (o.customers || 0), 0);
  const plannedCustomers = planned.reduce((sum, o) => sum + (o.customers || 0), 0);
  const payload = {
    state: state.toUpperCase(),
    name: group.name,
    /* Which code produced this payload. The incident payloads gained this
       after a build mismatch was repeatedly mistaken for a code fault, and
       the outage payloads were left without it -- so when the staleness
       filter shipped and WA still showed the same row count, there was no
       way to tell a stale cached payload from a filter that was not
       working. A payload that cannot say which build built it cannot be
       debugged after a deploy. */
    build: WORKER_BUILD,
    /* ok means at least one operator answered. A state is never all-or-
       nothing here: the per-network list below says exactly who is in. */
    ok: reporting.length > 0,
    count: outages.length,
    customers,
    unplannedCount: unplanned.length,
    unplannedCustomers,
    plannedCount: planned.length,
    plannedCustomers,
    /* The scheduled jobs that have not started, a subset of planned. Kept
       visible because they are useful to know about -- they just are not
       people without power. reclassifiedUpcoming is how many the operator
       had labelled as something other than planned, so the override is
       counted rather than silent. */
    upcomingCount: upcoming.length,
    upcomingCustomers: upcoming.reduce((sum, o) => sum + (o.customers || 0), 0),
    reclassifiedUpcoming: reclassifiedUpcoming || undefined,
    /* Only meaningful if every operator reported, so the client can say
       "partial" instead of quoting a total that silently excludes a network. */
    complete: reporting.length === networks.length,
    outages: outages.slice(0, 400),
    truncated: outages.length > 400 || undefined,
    networks: networks.map((n) => ({
      name: n.name, area: n.area, site: n.site, ok: n.ok, count: n.count,
      customers: (n.outages || []).reduce((s, o) => s + (o.customers || 0), 0),
      confirmed: n.confirmed,
      /* Every flag has to be listed here. This payload is built from an
         explicit field list, so one set on the entry and not named here is
         silently dropped -- which has now happened FOUR times in this file:
         to viaDiagnostic, to endpoints, to unreadable, and to
         staleDropped. Each existed, each did its job internally, and each
         was invisible to every caller.

         staleDropped is the count of records the operator was still
         publishing long after their restoration time. It matters precisely
         because "this operator reports no outages" and "we filtered its
         outages out" look identical without it. */
      error: n.error, unconfirmed: n.unconfirmed, blocked: n.blocked, unreadable: n.unreadable,
      staleDropped: n.staleDropped,
      via: n.via, viaUrl: n.viaUrl, mergedInto: n.mergedInto,
      sourceUrl: n.sourceUrl, columns: n.columns,
      diagnostics: n.diagnostics, attempts: n.attempts
    })),
    fetchedAt: Date.now()
  };

  await writeSharedCache(outageCacheUrl(state), JSON.stringify(payload), 'application/json');
  return { ok: true, state, payload };
}

async function readStateOutages(state) {
  const cached = await readSharedCache(outageCacheUrl(state));
  if (!cached) return null;
  try {
    const payload = await cached.response.json();
    payload.cacheAgeSeconds = Math.round(cached.ageSeconds);
    return payload;
  } catch (e) {
    return null;
  }
}

/* The aggregate carries per-state totals and network status but NOT every
   outage row -- a storm across two states can run to hundreds of rows, and
   the page only ever displays one state at a time. The tabs render from this;
   selecting a state fetches that state's own route for the list. */
async function rebuildOutagesAggregate() {
  const states = await Promise.all(OUTAGE_STATES.map(async (state) => {
    const payload = await readStateOutages(state);
    const group = OUTAGE_NETWORKS[state];
    if (!payload) {
      return {
        state: state.toUpperCase(), name: group.name, ok: false, count: 0, customers: 0,
        complete: false, networks: group.networks.map((n) => ({
          name: n.name, area: n.area, site: n.site, ok: false, count: 0,
          error: 'No data cached yet for this network'
        })),
        error: 'No data cached yet for this state'
      };
    }
    const { outages, ...rest } = payload;
    return rest;
  }));

  const aggregate = {
    states,
    builtAt: Date.now(),
    liveStates: states.filter((s) => s.ok).map((s) => s.state)
  };
  /* Only cache an aggregate that says something. An aggregate built in a
     datacentre where nothing has been fetched yet is not the answer "no
     operator is reporting" -- it is "we have not looked here". Caching it
     would pin that non-answer in front of every visitor routed to this
     location for the full two-hour entry lifetime, which is exactly how
     every tab ended up showing (!) while the feeds themselves were fine. */
  if (aggregate.liveStates.length) {
    await writeSharedCache(OUTAGES_ALL_CACHE_URL, JSON.stringify(aggregate), 'application/json');
  }
  return aggregate;
}

/* The Cache API is per datacentre and the cron only ever runs in one of them,
   so every other location starts empty and has no way to fill itself: unlike
   the incident routes, the aggregate is built purely from cache reads and
   makes no upstream call of its own. Each request therefore warms a couple of
   the states this location is still missing, after its response has gone out
   -- the same top-up the news feed uses, for the same reason. */
const OUTAGE_WARM_PER_REQUEST = 2;
const OUTAGE_WARM_MARKER_URL = 'https://newsradar-internal-cache.example/outages-warmed-at';
const OUTAGE_WARM_MIN_INTERVAL_S = 60;

/* Missing is not the only thing worth warming. A state written once by a
   cold start and never touched again is worse than one that was never
   written: it keeps answering, so nothing looks wrong, while the figures and
   even the code that produced them go stale -- a payload built before a
   deploy will still be served after it, with the old build's attempts and
   URLs inside, in every datacentre the cron does not run in. That is a
   permanent freeze, not a delay, and it reads exactly like a broken feed
   that nobody fixed. Anything older than this gets rebuilt, oldest first.

   This number, not the cron, is what sets how fresh outages look to a
   reader: the cron runs in ONE datacentre and the Cache API is per
   datacentre, so everywhere else it is this threshold and the warm sweep,
   driven by the reader's own traffic, that decide.

   It was briefly lowered to 4 minutes -- the point at which the sweep's own
   rate limit, not this number, becomes the constraint. That reasoning still
   holds for subrequests and for upstream politeness, both of which the rate
   limit caps either way. What it missed is that a warm sweep runs inside a
   VISITOR's invocation and spends that invocation's CPU parsing two states
   of outage data, and the free plan allows 10ms. At 15 minutes most sweeps
   find nothing to do and cost nothing; at 4 minutes a sweep has work almost
   every time, continuously, on page loads. That is the one of today's three
   changes that spent CPU on the request path rather than the cron path, and
   it is the first to go back. */
const OUTAGE_STALE_S = 15 * 60;

async function warmColdOutages() {
  /* Rate limit per datacentre, so a burst of visitors doesn't each start
     their own sweep of the same operators. */
  const marker = await readSharedCache(OUTAGE_WARM_MARKER_URL);
  if (marker && marker.ageSeconds < OUTAGE_WARM_MIN_INTERVAL_S) return;

  const due = [];
  for (const state of OUTAGE_STATES) {
    const cached = await readSharedCache(outageCacheUrl(state));
    if (!cached) { due.push({ state, age: Infinity }); continue; }
    if (cached.ageSeconds >= OUTAGE_STALE_S) due.push({ state, age: cached.ageSeconds });
  }
  if (!due.length) return;
  /* Never fetched first, then the most stale. */
  due.sort((a, b) => b.age - a.age);
  const batch = due.slice(0, OUTAGE_WARM_PER_REQUEST).map((d) => d.state);

  await writeSharedCache(OUTAGE_WARM_MARKER_URL, String(Date.now()), 'text/plain');
  await Promise.allSettled(batch.map((s) => refreshStateOutages(s)));
  await rebuildOutagesAggregate();
}

/* Refreshes one shard of states. Outages are sharded across cron ticks where
   the incident feeds are not, because there are far more operators than
   agencies -- sweeping all eight states every tick would compete with the
   news and incident refreshes for the same invocation's subrequest budget.
   Two shards, refreshed on alternate ticks of a 2-minute cron, means every
   state is re-read every 8
   minutes, which is well inside how fast an operator updates its own map. */
const OUTAGE_SHARDS = 2;
async function refreshOutageShard(shard) {
  const due = OUTAGE_STATES.filter((_, i) => i % OUTAGE_SHARDS === shard);
  await Promise.allSettled(due.map((s) => refreshStateOutages(s)));
  await rebuildOutagesAggregate();
}

/* ---------- the scraped snapshot ----------
   data/outages.json is written by scripts/scrape-outages.mjs, run by hand
   from the Actions tab. It drives a real browser, so it can read the lists
   that only exist after JavaScript runs -- which a Worker fetch never sees.

   It is the primary source for every operator it covers. The live feeds stay
   underneath rather than being deleted, and are used for an operator the
   snapshot has nothing for: the snapshot is only as current as the last time
   someone ran it, and a dashboard that shows nothing at all until somebody
   remembers to click a button is worse than one showing a feed. Which of the
   two answered is carried on every network, and the page says so, because a
   figure captured three hours ago and one fetched a minute ago should not
   look alike on a screen people act on. */
const SNAPSHOT_URL = 'https://assets.local/data/outages.json';

/* ---------- captured data, without waiting for a deploy ----------
   The captures commit data/outages.json, rivers.json and road-flooding.json
   to the repository, and those files used to reach readers only as the
   Worker's static assets -- that is, only when Cloudflare rebuilt the
   Worker. From 4 December Cloudflare stopped building: every capture after
   03:07 UTC was committed and none was deployed, and the dashboard showed
   electricity and BOM data two days old while every capture "succeeded".

   So the Worker reads the committed file itself. The repository is public,
   and GitHub serves its raw files (cached about five minutes); the
   deployed copy is read too, and whichever was captured later is served.
   A capture now reaches the page within minutes, with or without a
   deploy; if GitHub cannot be reached, the deployed copy still answers. */
/* road-flooding.json is off the page for now (10 December); dams.json took its place. */
/* news-search.json: the scheduled web search for the /suncorp page (docs/news-search-job.md). */
const FRESH_DATA_FILES = ['outages.json', 'rivers.json', 'dams.json', 'news-search.json'];
const FRESH_DATA_RAW_BASE = 'https://raw.githubusercontent.com/' + CAPTURE_DISPATCH.repo + '/' + CAPTURE_DISPATCH.ref + '/data/';
const FRESH_DATA_MEMO_MS = 60000;
const freshDataMemo = new WeakMap();
/* capturedAt is the first key every capture writes, so this reads the head
   of the file instead of parsing half a megabyte to compare two times. */
export function capturedAtOf(text) {
  const m = /"capturedAt"\s*:\s*(\d{10,})/.exec(String(text || '').slice(0, 400));
  return m ? Number(m[1]) : 0;
}
async function fetchTextWithin(url, ms, init) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, Object.assign({ signal: ctrl.signal }, init || {}));
    return res && res.ok ? await res.text() : null;
  } catch (e) { return null; } finally { clearTimeout(t); }
}
export async function readFreshData(name, env) {
  if (FRESH_DATA_FILES.indexOf(name) === -1) return null;
  let memo = env && freshDataMemo.get(env);
  if (!memo && env) { memo = new Map(); freshDataMemo.set(env, memo); }
  const hit = memo && memo.get(name);
  if (hit && Date.now() - hit.at < FRESH_DATA_MEMO_MS) return hit.value;
  const [repoText, deployText] = await Promise.all([
    fetchTextWithin(FRESH_DATA_RAW_BASE + name, 8000, { cf: { cacheTtl: 60, cacheEverything: true } }),
    (async () => {
      try {
        if (!env || !env.ASSETS) return null;
        const res = await env.ASSETS.fetch(new Request('https://assets.local/data/' + name));
        return res && res.ok ? await res.text() : null;
      } catch (e) { return null; }
    })()
  ]);
  const a = capturedAtOf(repoText), b = capturedAtOf(deployText);
  const value = !a && !b ? null
    : a > b ? { text: repoText, capturedAt: a, from: 'repository' }
    : { text: deployText, capturedAt: b, from: 'deploy' };
  if (memo) memo.set(name, { at: Date.now(), value });
  return value;
}
/* Keyed on the binding rather than held in a module variable: the parse is
   worth caching for a minute, but a plain global would outlive whatever it
   was read from and hand one caller another's answer. */
const snapshotMemo = new WeakMap();

async function readOutageSnapshot(env) {
  const memo = env && snapshotMemo.get(env);
  if (memo && Date.now() - memo.at < 60000) return memo.value;
  let value = null;
  try {
    /* The newer of the committed and the deployed copy -- see readFreshData. */
    const fresh = await readFreshData('outages.json', env);
    if (fresh) {
      const parsed = JSON.parse(fresh.text);
      /* capturedAt 0 is the placeholder committed with the workflow -- the
         scraper has never run, which is not the same as an empty result. */
      if (parsed && parsed.capturedAt) value = parsed;
    }
  } catch (e) { /* no snapshot is a normal state, not an error */ }
  if (env) snapshotMemo.set(env, { at: Date.now(), value });
  return value;
}

/* Overlays the snapshot onto a state's live payload: snapshot first for any
   operator it has, live underneath for the rest. */
/* Power Outages Australia's per-distributor page puts one figure where the
   capture expects two, and it lands in both slots. TasNetworks settles which
   figure it is: its own live list is 6 outages and 366 customers, and the
   aggregator's page for it comes back "366 outages, 366 customers". So the
   number being read is the customer count, and the outage count beside it is
   an artefact of reading it twice.

   Quoting it would tell a reader there are 2,760 separate outages across
   Essential Energy's network when the fact is 2,760 customers off -- a
   two-orders-of-magnitude overstatement of how bad the day is, on the number
   a dashboard is read for. The customer figure is corroborated, so it stays;
   the count does not. `> 1` leaves alone the one case where the pair is
   honestly equal, a single outage affecting a single customer. */
function sanitiseReported(reported) {
  if (!reported) return reported;
  const { outages, customers } = reported;
  if (outages !== null && outages !== undefined && outages === customers && outages > 1) {
    return Object.assign({}, reported, { outages: null });
  }
  return reported;
}

/* Re-decides "has this job started" against the clock at the moment of the
   request, on every response, and corrects the counts to match.

   A state payload is cached for minutes, and whether a job has started is a
   question about now: a row marked upcoming at 07:59 is a live outage at
   08:01, and the cache would keep calling it scheduled until the next
   refresh. The first version did this inside applyOutageSnapshot, which
   returns early for any state without snapshot data -- WA among them -- so
   the pass never ran where the problem was found. It runs here instead,
   unconditionally.

   Counts are ADJUSTED by the rows whose status changed, never recomputed
   from the rows. The row list is capped at 400 while the counts cover every
   outage -- Queensland regularly hits the cap -- so recounting from the
   list would quietly understate a big state. Rows beyond the cap keep the
   classification they were given at refresh time, minutes ago.

   It also means a payload cached by an older build, which never marked
   anything, is corrected on its first request rather than after a refresh. */
function applyUpcoming(payload, state, nowMs) {
  if (!payload || !Array.isArray(payload.outages) || !payload.outages.length) return payload;
  const now = nowMs === undefined ? Date.now() : nowMs;
  const before = payload.outages;
  const after = before.map((o) => {
    const c = Object.assign({}, o);
    /* Undo the earlier decision first, so a job that has begun since is
       back to whatever the operator called it. */
    if (c.upcoming) {
      delete c.upcoming;
      if (c.kindReported) {
        if (c.kindReported === 'unlabelled') delete c.kind; else c.kind = c.kindReported;
        delete c.kindReported;
      }
    }
    return c;
  });
  markUpcoming(after, state, now);

  let dU = 0, dUC = 0, dP = 0, dPC = 0, dUp = 0, dUpC = 0;
  for (let i = 0; i < before.length; i++) {
    const o = before[i], c = after[i];
    const cust = o.customers || 0;
    const wasPlanned = o.kind === 'planned', isPlanned = c.kind === 'planned';
    if (wasPlanned !== isPlanned) {
      if (isPlanned) { dP++; dPC += cust; dU--; dUC -= cust; }
      else { dP--; dPC -= cust; dU++; dUC += cust; }
    }
    const wasUp = !!o.upcoming, isUp = !!c.upcoming;
    if (wasUp !== isUp) { dUp += isUp ? 1 : -1; dUpC += isUp ? cust : -cust; }
  }
  const n = (v) => (typeof v === 'number' && isFinite(v) ? v : 0);
  const reclassified = after.filter((c) => c.kindReported).length;
  const out = Object.assign({}, payload, { outages: after });
  /* Only touch counts the payload already carries, so an error payload or
     a pre-split one does not sprout fields it never had. */
  if (payload.unplannedCount !== undefined) {
    out.unplannedCount = n(payload.unplannedCount) + dU;
    out.unplannedCustomers = n(payload.unplannedCustomers) + dUC;
    out.plannedCount = n(payload.plannedCount) + dP;
    out.plannedCustomers = n(payload.plannedCustomers) + dPC;
  }
  out.upcomingCount = n(payload.upcomingCount) + dUp;
  out.upcomingCustomers = n(payload.upcomingCustomers) + dUpC;
  out.reclassifiedUpcoming = reclassified || undefined;
  return out;
}

function applyOutageSnapshot(payload, snapshot, state) {
  const snap = snapshot && snapshot.states && snapshot.states[state];
  if (!snap) return payload;
  const capturedAt = snapshot.capturedAt;
  const ageSeconds = Math.round((Date.now() - capturedAt) / 1000);

  const fromSnap = new Map();
  /* Totals are carried across even from an operator the capture could not
     list, because a true "47 outages, 3,067 customers off" attributed to
     where it came from is worth more on a dashboard than a blank state. */
  const totalsOnly = new Map();
  (snap.networks || []).forEach((n) => {
    if (n.ok) fromSnap.set(n.name, n);
    else if (n.reported) totalsOnly.set(n.name, n);
  });
  if (!fromSnap.size && !totalsOnly.size) return payload;

  const networks = (payload.networks || []).map((live) => {
    const taken = fromSnap.get(live.name);
    if (!taken) {
      const totals = totalsOnly.get(live.name);
      if (totals && !live.count) {
        return Object.assign({}, live, { reported: sanitiseReported(totals.reported), reportedVia: totals.reportedVia });
      }
      return live;
    }
    /* A verified machine-readable feed is not replaced by a capture that read
       less than it did. Endeavour publishes an open data API and keeps its
       list behind a panel the scraper never opens; Western Power's map is an
       Esri widget with no list in the page at all. In both cases the browser
       comes back with almost nothing, and letting that win would replace good
       data with worse. A capture that genuinely reads more still wins. */
    if (live.confirmed && live.ok && (taken.count || 0) <= (live.count || 0)) return live;
    return {
      name: live.name, area: live.area, site: live.site, mergedInto: taken.mergedInto,
      via: taken.via, viaUrl: taken.viaUrl, ok: true, count: taken.count || 0,
      customers: (snap.outages || []).filter((o) => o.network === live.name)
        .reduce((t, o) => t + (o.customers || 0), 0),
      /* The network's own read time, not the file's: rows only a browser
         can read are carried between captures and are older than the file
         that holds them -- see BROWSER_ROWS_MAX_AGE_MS in the merge. */
      source: 'snapshot', capturedAt: taken.capturedAt || capturedAt, shape: taken.shape,
      origin: taken.origin
    };
  });

  /* Copies, not the objects themselves: the snapshot is memoized across
     requests, and the upcoming marking below writes to each row. */
  const outages = [];
  networks.forEach((n) => {
    if (n.source === 'snapshot') {
      (snap.outages || []).filter((o) => o.network === n.name).forEach((o) => outages.push(Object.assign({}, o)));
    } else {
      (payload.outages || []).filter((o) => o.network === n.name).forEach((o) => outages.push(Object.assign({}, o)));
    }
  });
  outages.sort((a, b) => {
    const ca = a.customers === null || a.customers === undefined ? -1 : a.customers;
    const cb = b.customers === null || b.customers === undefined ? -1 : b.customers;
    return cb - ca;
  });

  const sum = (rows) => rows.reduce((t, o) => t + (o.customers || 0), 0);
  const unplanned = outages.filter((o) => o.kind !== 'planned');
  const planned = outages.filter((o) => o.kind === 'planned');
  /* Counted from the rows like the others. Rows from the capture arrive
     already marked upcoming, and applyUpcoming adjusts counts only by what
     CHANGES -- so without a starting count here, a capture whose 105 WA jobs
     were all still upcoming reported upcomingCount 0: nothing changed, and
     zero plus nothing is zero. */
  const upcomingRows = outages.filter((o) => o.upcoming);
  return Object.assign({}, payload, {
    upcomingCount: upcomingRows.length,
    upcomingCustomers: sum(upcomingRows),
    ok: networks.some((n) => n.ok),
    complete: networks.every((n) => n.ok),
    count: outages.length,
    customers: sum(outages),
    unplannedCount: unplanned.length, unplannedCustomers: sum(unplanned),
    plannedCount: planned.length, plannedCustomers: sum(planned),
    outages: outages.slice(0, 400),
    networks,
    snapshotAgeSeconds: ageSeconds,
    snapshotCapturedAt: capturedAt
  });
}

/* GET /api/outages/<state> -- one state's full list. */
/* Where outages come from: a capture made on a GitHub Actions runner,
   unless OUTAGE_LIVE_FETCH is set.

   Cloudflare's free plan allows a Worker 10ms of CPU per invocation, and
   reported this one exceeding it 100+ times in a day. Measured, outage
   parsing was the worst of it: NSW alone about 300ms, a visitor's request
   that warmed a cold state about 340ms. No schedule or sharding fits 300ms
   into 10, so the parsing moved off the Worker entirely.
   scripts/capture-outages.mjs runs THIS file's outage code in Node on a
   runner, every half hour or so, and commits the result to
   data/outages.json; the Worker serves that, which costs it a JSON parse
   (about a millisecond, memoized per isolate for a minute) and a merge.

   The trade is freshness: outages are as old as the last capture rather
   than refreshed every few minutes. The page says how old.

   OUTAGE_LIVE_FETCH restores the old behaviour. The capture sets it in the
   env it builds, so it reads live. On the Workers Paid plan -- 30 seconds
   of CPU per invocation rather than 10ms -- adding it as a var in
   wrangler.jsonc brings live fetching back for everyone with no code
   change. */
function outageLiveFetch(env) {
  if (!env || env.OUTAGE_LIVE_FETCH === undefined || env.OUTAGE_LIVE_FETCH === null) return false;
  const v = String(env.OUTAGE_LIVE_FETCH).trim().toLowerCase();
  return v !== '' && v !== '0' && v !== 'false' && v !== 'no';
}

/* One state's outages from the capture alone: no fetch, no Cache API, no
   parsing beyond the snapshot itself. Networks the capture could not read
   are kept, with the capture's own reason, so "not reporting" is still said
   rather than silently dropped. */
function outagesFromSnapshot(state, snapshot) {
  const group = OUTAGE_NETWORKS[state];
  const snapState = snapshot && snapshot.states && snapshot.states[state];
  const skeleton = {
    state: state.toUpperCase(), name: group.name, build: WORKER_BUILD,
    ok: false, count: 0, customers: 0,
    unplannedCount: 0, unplannedCustomers: 0, plannedCount: 0, plannedCustomers: 0,
    complete: false, outages: [],
    networks: group.networks.map((n) => {
      const s = snapState && (snapState.networks || []).find((x) => x.name === n.name);
      const entry = { name: n.name, area: n.area, site: n.site, ok: false, count: 0 };
      if (n.confirmed) entry.confirmed = true;
      entry.error = !snapshot ? 'No outage capture has been published yet'
        : !s ? 'Not in the latest capture'
          : (s.error || 'Not read in the latest capture');
      if (s && s.blocked) entry.blocked = true;
      if (s && s.unreadable) entry.unreadable = true;
      return entry;
    }),
    outageSource: 'capture'
  };
  if (snapshot && snapshot.capturedAt) {
    skeleton.snapshotCapturedAt = snapshot.capturedAt;
    skeleton.snapshotAgeSeconds = Math.round((Date.now() - snapshot.capturedAt) / 1000);
  } else {
    skeleton.error = 'No outage capture has been published yet';
  }
  const merged = applyUpcoming(applyOutageSnapshot(skeleton, snapshot, state), state);
  /* staleDropped is the capture's, carried per network: "the operator lists
     none" and "we filtered its stale rows" must still look different. */
  if (snapState) {
    (merged.networks || []).forEach((n) => {
      const s = (snapState.networks || []).find((x) => x.name === n.name);
      if (s && s.staleDropped) n.staleDropped = s.staleDropped;
    });
  }
  return merged;
}

const OUTAGE_JSON_HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };

async function handleOutagesState(state, ctx, env) {
  const group = OUTAGE_NETWORKS[state];
  if (!group) {
    return new Response(JSON.stringify({ ok: false, error: 'Unknown state: ' + state }), {
      status: 404, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
    });
  }
  const snapshot = await readOutageSnapshot(env);
  if (!outageLiveFetch(env)) {
    return new Response(JSON.stringify(outagesFromSnapshot(state, snapshot)), {
      status: 200, headers: Object.assign({ 'X-Worker-Build': WORKER_BUILD, 'X-Outage-Source': 'capture' },
        OUTAGE_JSON_HEADERS) });
  }
  const send = (payload, extraHeaders) => new Response(
    JSON.stringify(applyUpcoming(applyOutageSnapshot(payload, snapshot, state), state)),
    { status: 200, headers: Object.assign({
      'Content-Type': 'application/json', 'Cache-Control': 'no-store',
      'X-Worker-Build': WORKER_BUILD }, extraHeaders || {}) });

  const cached = await readSharedCache(outageCacheUrl(state));
  if (cached) {
    /* Serve what is stored, then bring this location up to date behind the
       response -- the reader waits for none of it, and the state they are
       actually looking at is the one most worth refreshing. */
    if (ctx && ctx.waitUntil) ctx.waitUntil(warmColdOutages().catch(() => {}));
    let payload;
    try { payload = await cached.response.json(); } catch (e) { payload = null; }
    if (payload) {
      payload.cacheAgeSeconds = Math.round(cached.ageSeconds);
      return send(payload, { 'X-Cache-Age': String(Math.round(cached.ageSeconds)) });
    }
  }

  const result = await refreshStateOutages(state);
  return send(result.payload || {
    state: state.toUpperCase(), name: group.name, ok: false, count: 0, outages: [],
    error: result.error || 'Refresh failed'
  });
}

/* GET /api/outages -- every state's totals and per-network status, no rows.
   Warms whatever this datacentre is still missing after the response, so a
   location the cron never runs in fills itself over a few page loads instead
   of reporting eight dead states forever. */
async function handleOutagesAll(ctx, env) {
  if (!outageLiveFetch(env)) {
    /* The same shape the live aggregate has -- every state's totals and
       networks, no rows -- built from the capture, with no warming behind
       the response, because there is nothing to warm. */
    const snapshot = await readOutageSnapshot(env);
    const states = OUTAGE_STATES.map((st) => {
      const { outages, ...rest } = outagesFromSnapshot(st, snapshot);
      return rest;
    });
    return new Response(JSON.stringify({
      states, builtAt: Date.now(), outageSource: 'capture',
      snapshotCapturedAt: snapshot ? snapshot.capturedAt : null,
      liveStates: states.filter((x) => x.ok).map((x) => x.state)
    }), { status: 200, headers: Object.assign({ 'X-Worker-Build': WORKER_BUILD, 'X-Outage-Source': 'capture' },
      OUTAGE_JSON_HEADERS) });
  }
  const cached = await readSharedCache(OUTAGES_ALL_CACHE_URL);
  const warm = () => { if (ctx && ctx.waitUntil) ctx.waitUntil(warmColdOutages().catch(() => {})); };
  if (cached) { warm(); return respondFromCache(cached); }
  const aggregate = await rebuildOutagesAggregate();
  warm();
  return new Response(JSON.stringify(aggregate), {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
      'X-Worker-Build': WORKER_BUILD }
  });
}

/* ============================================================
   RUNNING THE SCRAPER FROM THE PAGE
   ============================================================
   The scraper is a GitHub Action, and starting one needs a token with write
   access to Actions. That token cannot go anywhere near the browser --
   anything the page holds is public -- so the page asks the Worker and the
   Worker holds the credential. It is a Worker secret, set with

     npx wrangler secret put SCRAPE_TOKEN

   and never a var, never in wrangler.jsonc, never in this file. Without it
   the route reports itself unconfigured and does nothing; it does not fail
   in a way that hints at what is missing.

   The endpoint is public, because the dashboard is. Two things keep that from
   being a way to burn someone's Actions minutes: only POST starts anything,
   and a cooldown means one run per COOLDOWN_S however many times it is
   called. The cooldown lives in the shared cache, which is per datacentre --
   so it is a brake, not a lock, and a determined caller could get one run per
   datacentre. Binding KV would make it global; it is noted in wrangler.jsonc
   along with everything else that binding fixes. */

const SCRAPE_COOLDOWN_S = 10 * 60;
const SCRAPE_MARKER_URL = 'https://newsradar-internal-cache.example/scrape-last-run';
const SCRAPE_WORKFLOW = 'scrape-outages.yml';

function scrapeConfig(env) {
  return {
    token: env && env.SCRAPE_TOKEN,
    repo: (env && env.SCRAPE_REPO) || 'laceywoodsuncorp/DREC-2.0',
    ref: (env && env.SCRAPE_REF) || 'claude/news-feed-loading-yx55qa'
  };
}

async function cooldownLeft(markerUrl, totalS) {
  const marker = await readSharedCache(markerUrl);
  if (!marker) return 0;
  const left = Math.round(totalS - marker.ageSeconds);
  return left > 0 ? left : 0;
}
const scrapeCooldownLeft = () => cooldownLeft(SCRAPE_MARKER_URL, SCRAPE_COOLDOWN_S);

const pageReply = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
});

/* Starting a workflow from a button on the page: one path for every such
   button, so each gets the same guarantees -- the token stays in the
   Worker and never in a response, nothing starts without a configured
   token, and a cooldown claimed BEFORE dispatching (two clicks arriving
   together would otherwise both get through) caps runs at one per window. */
async function dispatchFromPage(spec) {
  const { token, repo, ref, workflow, inputs, markerUrl, cooldownS, unconfigured, started } = spec;
  if (!token) return pageReply(503, { ok: false, configured: false, error: unconfigured });
  const cooldown = await cooldownLeft(markerUrl, cooldownS);
  if (cooldown > 0) {
    return pageReply(429, { ok: false, cooldownSeconds: cooldown,
      error: 'A capture was started recently. Try again in ' + Math.ceil(cooldown / 60) + ' minute(s).' });
  }
  await writeSharedCache(markerUrl, String(Date.now()), 'text/plain');

  const url = 'https://api.github.com/repos/' + repo + '/actions/workflows/' + workflow + '/dispatches';
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + token,
        'Accept': 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'NewsRadar-Dashboard',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ ref, inputs: inputs || {} })
    });
  } catch (err) {
    return pageReply(502, { ok: false, error: 'Could not reach GitHub: ' + err.message });
  }
  if (res.status === 204) return pageReply(202, Object.assign({ ok: true, started: true }, started));

  /* GitHub's own reason, trimmed -- a 404 here almost always means the token
     cannot see the repo or the workflow is not on that branch, and saying so
     saves a long hunt. The token is never echoed. */
  const detail = (await res.text().catch(() => '')).slice(0, 300);
  return pageReply(502, { ok: false,
    error: 'GitHub refused the request (HTTP ' + res.status + ').'
      + (res.status === 404 ? ' The token may not have access to this repository, or the workflow may not exist on branch ' + ref + '.' : ''),
    detail });
}

/* GET -- what the button should render as, without starting anything. */
async function handleScrapeStatus(env) {
  const { token } = scrapeConfig(env);
  const cooldown = await scrapeCooldownLeft();
  return pageReply(200, { configured: !!token, cooldownSeconds: cooldown, cooldownTotalSeconds: SCRAPE_COOLDOWN_S });
}

/* POST -- asks GitHub to run the scraper. */
async function handleScrapeRun(request, env) {
  const { token, repo, ref } = scrapeConfig(env);
  let only = '';
  try {
    const body = await request.json();
    /* Only ever a list of state codes we know, so nothing a caller sends
       reaches the workflow as-is. */
    if (body && typeof body.only === 'string') {
      only = body.only.split(',').map((x) => x.trim().toLowerCase())
        .filter((x) => OUTAGE_STATES.indexOf(x) !== -1).join(',');
    }
  } catch (e) { /* no body is fine -- it means every state */ }
  return dispatchFromPage({ token, repo, ref, workflow: SCRAPE_WORKFLOW, inputs: only ? { only } : {},
    markerUrl: SCRAPE_MARKER_URL, cooldownS: SCRAPE_COOLDOWN_S,
    unconfigured: 'The refresh button is not configured on this deployment. An operator needs to set the SCRAPE_TOKEN secret.',
    started: { only: only || 'all states', note: 'The capture takes a few minutes, then a few more to deploy.' } });
}

/* The capture -- electricity outages and BOM river heights, both written
   by capture-outages.yml -- run on demand from the page's refresh button.
   No browser, so it is quick (45 seconds measured) and cheap: one billed
   Actions minute. The cooldown is shorter than the scraper's for that
   reason. Either dispatch token will do -- GITHUB_DISPATCH_TOKEN, which the
   scheduled dispatcher uses, or SCRAPE_TOKEN; both are Worker secrets for
   this repository's Actions and nothing else. */
const CAPTURE_REFRESH_COOLDOWN_S = 5 * 60;
const CAPTURE_REFRESH_MARKER_URL = 'https://newsradar-internal-cache.example/capture-refresh-last-run';
function captureRefreshToken(env) {
  return (env && (env.GITHUB_DISPATCH_TOKEN || env.SCRAPE_TOKEN)) || '';
}
async function handleCaptureRefresh(request, env) {
  if (!request || request.method !== 'POST') {
    return pageReply(200, { configured: !!captureRefreshToken(env),
      cooldownSeconds: await cooldownLeft(CAPTURE_REFRESH_MARKER_URL, CAPTURE_REFRESH_COOLDOWN_S),
      cooldownTotalSeconds: CAPTURE_REFRESH_COOLDOWN_S });
  }
  return dispatchFromPage({ token: captureRefreshToken(env), repo: CAPTURE_DISPATCH.repo, ref: CAPTURE_DISPATCH.ref,
    workflow: CAPTURE_DISPATCH.workflow, inputs: {},
    markerUrl: CAPTURE_REFRESH_MARKER_URL, cooldownS: CAPTURE_REFRESH_COOLDOWN_S,
    unconfigured: 'The refresh button is not configured on this deployment. An operator needs to set the GITHUB_DISPATCH_TOKEN secret.',
    started: { note: 'BOM river heights and electricity outages are being captured: about a minute, then a few more to deploy.' } });
}

/* ---- Insurance Council of Australia declarations ----
   The catastrophes and significant events the ICA lists as current, read from
   its two public pages. Each is dated by when the ICA published the page it
   links to, so the dashboard can hold them to the same age rule as the news.
   A declaration whose date cannot be read carries none. */
const ICA_BASE = 'https://insurancecouncil.com.au';
const ICA_CATASTROPHES_URL = ICA_BASE + '/news-hub/current-catastrophes/';
const ICA_EVENTS_URL = ICA_CATASTROPHES_URL + 'significant-events/';
const ICA_CACHE_URL = 'https://newsradar-internal-cache.example/ica-dated';
const ICA_REFRESH_S = 30 * 60;

function icaText(html) {
  return String(html || '').replace(/<[^>]+>/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ').replace(/ ([.,;:])/g, '$1').trim();
}
const icaUrl = (href, fallback) =>
  String(href || '').indexOf(ICA_BASE + '/') === 0 ? href : fallback;

export function parseIcaCatastrophes(html) {
  const out = [];
  const cards = String(html || '').split('class="card-lrg-content"').slice(1);
  for (const card of cards) {
    const code = /class="sub-heading">\s*CATASTROPHE\s+(\d+)\s*</i.exec(card);
    const name = /class="heading">([\s\S]*?)<\/h2>/i.exec(card);
    if (!code || !name) continue;
    const about = /class="description">([\s\S]*?)<\/p>/i.exec(card);
    const link = /<a href="([^"]+)"/i.exec(card);
    out.push({ kind: 'catastrophe', code: 'CAT ' + code[1], name: icaText(name[1]),
      about: about ? icaText(about[1]) : '', url: icaUrl(link && link[1], ICA_CATASTROPHES_URL) });
  }
  return out;
}

export function parseIcaEvents(html) {
  const s = String(html || '');
  const start = s.indexOf('Current Significant Events');
  if (start === -1) return [];
  const list = /<ul>([\s\S]*?)<\/ul>/i.exec(s.slice(start));
  if (!list) return [];
  const out = [];
  const item = /<li[^>]*>\s*<a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = item.exec(list[1]))) {
    const parts = /^SE\s*(\d+)\s*[-\u2013:]\s*(.+)$/i.exec(icaText(m[2]));
    if (!parts) continue;
    /* The page's own paragraph under the event's heading, where it has one. */
    const about = new RegExp('<h2[^>]*>\\s*<strong>\\s*SE\\s*' + parts[1] +
      '\\b[\\s\\S]*?</h2>\\s*<p[^>]*>([\\s\\S]*?)</p>', 'i').exec(s);
    out.push({ kind: 'event', code: 'SE ' + parts[1], name: parts[2],
      about: about ? icaText(about[1]) : '', url: icaUrl(m[1], ICA_EVENTS_URL) });
  }
  return out;
}

/* The events page also links the announcement for some catastrophes that began
   as significant events ("Cat. 261"). That is the declaration itself; the
   catastrophe's own page can be created weeks later. */
export function parseIcaEscalations(html) {
  const out = {};
  const link = /<a href="([^"]+)"[^>]*>\s*Cat\.\s*(\d+)\s*,?\s*<\/a>/gi;
  let m;
  while ((m = link.exec(String(html || '')))) {
    const url = icaUrl(m[1], '');
    if (url) out['CAT ' + m[2]] = url;
  }
  return out;
}

export function parseIcaPublished(html) {
  const m = /"datePublished"\s*:\s*"([^"]+)"/.exec(String(html || ''));
  return (m && Date.parse(m[1])) || null;
}

async function handleIca() {
  const reply = (body) => new Response(body, { status: 200, headers: {
    'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  const cached = await readSharedCache(ICA_CACHE_URL);
  if (cached && cached.ageSeconds < ICA_REFRESH_S) return reply(await cached.response.text());
  const init = { headers: { 'User-Agent': 'NewsRadar/1.0', 'Accept': 'text/html' } };
  const [cats, events] = await Promise.all([
    fetchTextWithin(ICA_CATASTROPHES_URL, 8000, init),
    fetchTextWithin(ICA_EVENTS_URL, 8000, init)
  ]);
  const declarations = parseIcaCatastrophes(cats).concat(parseIcaEvents(events));
  const escalated = parseIcaEscalations(events);
  /* A date already read is kept if this round cannot read it again. */
  const known = new Map();
  if (cached) {
    for (const d of (await cached.response.clone().json()).declarations) known.set(d.code, d);
  }
  const pages = new Map();
  await Promise.all(declarations.map(async (d) => {
    const from = escalated[d.code] || d.url;
    if (from !== ICA_CATASTROPHES_URL && from !== ICA_EVENTS_URL) {
      if (!pages.has(from)) pages.set(from, fetchTextWithin(from, 8000, init));
      d.pubMs = parseIcaPublished(await pages.get(from));
    }
    const before = known.get(d.code);
    if (!d.pubMs && before && before.url === d.url) d.pubMs = before.pubMs;
  }));
  /* Either page unreadable or no longer the shape expected: keep the last full
     list rather than show half of one as though the rest had been lifted. */
  const complete = declarations.some(d => d.kind === 'catastrophe') &&
    declarations.some(d => d.kind === 'event');
  if (!complete && cached) return reply(await cached.response.text());
  const body = JSON.stringify({ ok: declarations.length > 0, complete,
    fetchedAt: Date.now(), source: ICA_CATASTROPHES_URL, declarations });
  if (complete) await writeSharedCache(ICA_CACHE_URL, body);
  return reply(body);
}

/* The /api routes, split out so every one of them can be stamped with the
   build in one place rather than each handler remembering to. */
async function handleApi(url, env, ctx, request) {
  if (url.pathname === '/api/scrape') {
    return request && request.method === 'POST'
      ? handleScrapeRun(request, env)
      : handleScrapeStatus(env);
  }
  if (url.pathname === '/api/capture') return handleCaptureRefresh(request, env);
  /* The river and dam-level snapshots, the newest copy (readFreshData).
     The page reads these rather than the static files, which are only as
     new as the last deploy. */
  if (url.pathname.startsWith('/api/data/')) {
    const name = url.pathname.slice('/api/data/'.length);
    const fresh = FRESH_DATA_FILES.indexOf(name) !== -1 && name !== 'outages.json' ? await readFreshData(name, env) : null;
    if (!fresh) return pageReply(404, { ok: false, error: 'No such data file, or none could be read.' });
    return new Response(fresh.text, { status: 200, headers: {
      'Content-Type': 'application/json', 'Cache-Control': 'no-store',
      'X-Data-From': fresh.from, 'X-Captured-At': new Date(fresh.capturedAt).toISOString() } });
  }
  /* What the cron has actually been doing in this datacentre. See
     recordCronFiring -- every other way of asking this measures the asker. */
  if (url.pathname === '/api/crons') {
    const cached = await readSharedCache(CRON_LOG_URL);
    let log = null;
    if (cached) { try { log = await cached.response.json(); } catch (e) { log = null; } }
    return new Response(JSON.stringify({
      ok: true, build: WORKER_BUILD,
      expected: { main: MAIN_CRON },
      expectedGapSeconds: { main: CRON_PERIOD_MS / 1000 },
      /* null, not {} -- "this location has seen no firing" and "the cron
         fired and logged nothing" are different answers. */
      seen: log ? cronLogReport(log) : null,
      /* Whether the Worker is starting the outage capture, and how that
         last went. `configured` says only whether the secret exists --
         never anything about the secret itself. */
      captureDispatch: await (async () => {
        const c = await readSharedCache(CAPTURE_DISPATCH_LOG_URL);
        let recent = null;
        if (c) { try { recent = await c.response.json(); } catch (e) { recent = null; } }
        return { configured: !!captureRefreshToken(env),
          /* Which secret is in use, by name -- never anything about it. */
          token: env && env.GITHUB_DISPATCH_TOKEN ? 'GITHUB_DISPATCH_TOKEN' : env && env.SCRAPE_TOKEN ? 'SCRAPE_TOKEN' : null,
          everyMinutesDay: CAPTURE_DAY_EVERY_TICKS * CRON_PERIOD_MS / 60000,
          everyMinutesNight: CAPTURE_NIGHT_EVERY_TICKS * CRON_PERIOD_MS / 60000,
          recent };
      })(),
      cacheAgeSeconds: cached ? Math.round(cached.ageSeconds) : null
    }, null, 1), { status: 200, headers: {
      'Content-Type': 'application/json', 'Cache-Control': 'no-store',
      'X-Worker-Build': WORKER_BUILD } });
  }
  if (url.pathname === '/api/news') return handleNews(env, ctx);
  if (url.pathname === '/api/gdelt') return handleGdelt();
  if (url.pathname === '/api/ica') return handleIca();

  if (url.pathname === '/api/incidents' || url.pathname === '/api/incidents/') return handleIncidentsAll();
  if (url.pathname.startsWith('/api/incidents/')) {
    return handleIncidentsState(url.pathname.slice('/api/incidents/'.length).replace(/\/+$/, '').toLowerCase(), ctx);
  }

  if (url.pathname === '/api/outages' || url.pathname === '/api/outages/') return handleOutagesAll(ctx, env);
  if (url.pathname.startsWith('/api/outages/')) {
    return handleOutagesState(url.pathname.slice('/api/outages/'.length).replace(/\/+$/, '').toLowerCase(), ctx, env);
  }
  return null;   // not an API route we serve; fall through to the assets
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    /* Every /api response carries the build stamp, so the deployed version is
       one header away on any route rather than something to infer from
       whether the data looks new. */
    if (url.pathname.startsWith('/api/')) {
      const res = await handleApi(url, env, ctx, request);
      if (res && !res.headers.get('X-Worker-Build')) {
        const stamped = new Response(res.body, res);
        stamped.headers.set('X-Worker-Build', WORKER_BUILD);
        return stamped;
      }
      if (res) return res;
    }

    /* /suncorp is the same page in its Suncorp-news view (the page reads its
       own path); served from the one file so the two never drift apart. */
    if (url.pathname === '/' || url.pathname === '/suncorp' || url.pathname === '/suncorp/') {
      /* Asked for without ".html": Cloudflare's asset server answers
         "/x.html" with a 307 to "/x" (html_handling auto-trailing-slash),
         and passing that redirect on sent /suncorp back to the full
         dashboard -- the "button does nothing" of 18 Dec. Any redirect
         that still comes back is followed here, so the browser keeps the
         address it asked for. */
      const assetUrl = new URL(request.url);
      assetUrl.pathname = '/index_updated_abc_emergency_map';
      let res = await env.ASSETS.fetch(new Request(assetUrl, { method: request.method, headers: request.headers }));
      for (let hop = 0; hop < 2 && res.status >= 300 && res.status < 400 && res.headers.get('Location'); hop++) {
        const next = new URL(res.headers.get('Location'), assetUrl);
        res = await env.ASSETS.fetch(new Request(next, { method: request.method, headers: request.headers }));
      }
      return res;
    }

    return env.ASSETS.fetch(request);
  },

  /* Fires on the cron schedule in wrangler.jsonc (every 2 minutes). Runs the
     news and incident refreshes independently via ctx.waitUntil so one
     failing doesn't stop the other, and so the Worker instance isn't
     recycled before both finish. */
  async scheduled(event, env, ctx) {
    /* Rotate through the news shards so each tick parses only its share --
       see refreshNewsShard() for why. Derived from the scheduled time rather
       than kept in memory, since a Worker isn't guaranteed to be the same
       instance between ticks.

       Counted in absolute cron periods since the epoch, NOT as
       minute-of-hour. A minute-of-hour tick only ever takes 12 values, so a
       given shard would only ever see 3 of them -- and since the discovery
       slot rotates with the tick, feeds at the other positions in that shard
       would never get a discovery attempt at all. An absolute counter keeps
       advancing, so every position comes round. */
    const nowMs = event && event.scheduledTime ? event.scheduledTime : Date.now();
    const tick = Math.floor(nowMs / CRON_PERIOD_MS);

    /* One trigger again, so one shape: news every tick, and the incident
       and outage refreshes on alternating ticks.

       This alternation is doing two jobs, which is why it is back. It
       halves the peak subrequests -- all three refreshes together measured
       59 against a ceiling of 50 -- and it halves the CPU, because parsing
       eight incident feeds and four states of outage data in the same
       invocation is the expensive part and a 10ms CPU budget on the free
       plan is not generous. Running incidents on EVERY tick, which is what
       this did until the CPU limit was hit, doubled that cost for a
       freshness gain nobody had asked for. */
    const cron = (event && event.cron) || '';
    /* Logged on every path, so an unrecognised schedule shows up as itself
       rather than as silence. Writes to the per-datacentre cache, which
       costs no KV write and no subrequest. */
    ctx.waitUntil(recordCronFiring(cron, nowMs));

    ctx.waitUntil(refreshNewsShard(tick % NEWS_SHARDS, tick, env));
    if (tick % 2 === 0) {
      ctx.waitUntil(refreshAllIncidents());
    } else if (outageLiveFetch(env)) {
      ctx.waitUntil(refreshOutageShard(Math.floor(tick / 2) % OUTAGE_SHARDS));
    }
    /* Otherwise the odd tick is news alone. Outages come from the capture
       (see outageLiveFetch), so the most expensive refresh this Worker had
       -- an outage shard measured at up to ~450ms of CPU against a 10ms
       allowance -- is simply not run here any more. */

    /* And this cron, which is reliable where GitHub's scheduler is not,
       starts that capture. Only in capture mode, only with the token. */
    /* Either dispatch token. Only GITHUB_DISPATCH_TOKEN used to count, and
       with only SCRAPE_TOKEN set (as on the live deployment, December) the
       refresh buttons worked while this never ran -- leaving the capture to
       GitHub's scheduler, which started 2 to 7 of its 35 runs a day. */
    if (!outageLiveFetch(env) && captureRefreshToken(env) && captureDue(tick, nowMs)) {
      ctx.waitUntil(dispatchCapture(env, nowMs).catch(() => {}));
    }

    /* GDELT is only a fallback for /api/gdelt -- the page reads /api/news
       first -- and it rejects most attempts anyway, so once an hour is
       plenty for a backstop. Derived from the period rather than written as
       a tick count: it was 12 when a tick was five minutes, and speeding
       the cron to two quietly turned "hourly" into every 24 minutes. */
    if (tick % GDELT_EVERY_TICKS === 0) ctx.waitUntil(refreshGdeltCache().catch(() => {}));
  }
};
