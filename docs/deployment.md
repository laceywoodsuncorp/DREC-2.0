# How this dashboard gets deployed

**Cloudflare deploys it automatically from `claude/news-feed-loading-yx55qa`.**
Pushing to that branch is the deploy. There is no deploy button, no workflow to
run, and no API token in this repository.

This is written down because it was not, and that cost something: a GitHub
Actions deploy workflow sat in `.github/workflows/deploy.yml` and failed every
time it was run, because the `CLOUDFLARE_API_TOKEN` secret it wanted had never
been set. Reading that failure, I told the user the branch was not deployed.
It was. The branch had been live the whole time, put there by Cloudflare's Git
integration, which nothing in the repo mentioned.

A failed deploy workflow means the workflow could not authenticate. It does
not mean the code is not live. Those are different facts.

## Confirming what is actually serving

The Worker stamps every response with its own build:

```
curl -sI https://drec-oncall-updates-site.lacey-wood.workers.dev/api/outages/nsw \
  | grep -i x-worker-build
```

Compare that against `WORKER_BUILD` in `src/worker.js`. If they match, the
branch is live. Actions → **Live check** → Run workflow does the same
comparison and prints both, and it needs no credential because it only reads.

The page carries the same stamp in `EXPECTED_WORKER_BUILD` and shows a "Worker
out of date" warning when the two disagree. `test/build_stamp.test.mjs` pins
them together so the warning cannot go stale again — it was wrong for seven
builds because nothing checked.

## What the CI workflow is, and is not

`.github/workflows/ci.yml` runs the whole test suite on every push to every
branch. It holds no credential and deploys nothing.

It is a smoke alarm, not a gate. Because Cloudflare deploys straight from the
branch, a push reaches production whether CI passes or not — CI only tells you
quickly that it should not have. Closing that gap means changing the deploy
side: either point Cloudflare's Git integration at a branch that only receives
merges from reviewed pull requests, or turn the integration off and deploy with
`wrangler deploy` from a workflow that runs after the tests. Both are decisions
for whoever owns the Cloudflare account.

## Deploying by hand, if the Git integration is ever off

```
npx wrangler deploy
```

Secrets already set with `wrangler secret put` survive a deploy, so
`SCRAPE_TOKEN` is not re-sent and must never be committed here.

## Captured data does not need a deploy

From 4 December 2026 Cloudflare stopped building this branch. The last
build was at 04:18 UTC that day, and nothing pushed after it, data or
code, started one. The outage, river and road captures kept running and
committing, but readers were served the deployed copy from 03:07 UTC that
day, two days old, while every Actions run showed green.

So the Worker no longer depends on a deploy for captured data. It reads
`data/outages.json`, `data/rivers.json` and `data/road-flooding.json` from
this public repository (GitHub's raw files, cached about five minutes) as
well as from its deployed assets, and serves whichever was captured later
(`readFreshData` in `src/worker.js`). The page reads rivers and roads
through `/api/data/<file>`, which answers with an `X-Data-From` header
(`repository` or `deploy`) and `X-Captured-At`.

The capture workflows mark their data commits so that Cloudflare and CI do
not rebuild for data alone (the usual skip marker in the commit message).
Code changes still need a Cloudflare build to go live, so if builds stop
again, check in the Cloudflare dashboard: Workers & Pages, the
`drec-oncall-updates-site` Worker, then **Deployments** and **Settings,
Builds** for the build history, the connected repository and branch, and
any usage limit. The **Live check** workflow reports the live build stamp,
whether the Worker has a dispatch token (`/api/crons`), and how old the
served data is.
