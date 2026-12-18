# Scheduled news search for the /suncorp page

Asked for on 18 December 2026: instead of relying only on a fixed list of
outlets, search the web for Suncorp news and add what is found to the
`/suncorp` page, with a second category for general insurance (not health).

A dedicated Claude Code session, woken by a scheduled task every four hours,
follows the steps below. Its results go into `data/news-search.json`, which
the Worker serves to the page straight from the repository
(`/api/data/news-search.json`), so no deploy is needed.

## Each run

1. `git pull` on `claude/news-feed-loading-yx55qa` (the session's checkout).

2. Search the web with the WebSearch tool in **extended** mode. Standard
   mode returns mostly older, undated pages (the first two runs on 18 Dec
   found nothing from the last 48 hours with it); extended mode returns
   recent stories with their dates. Run these five searches, in one turn:
   - `Suncorp news last 48 hours`
   - `AAMI GIO Apia Shannons Vero Bingle insurance news this week`
   - `Australian general insurance news last 48 hours`
   - `IAG QBE Allianz Youi insurance Australia news this week`
   - `Insurance Council of Australia catastrophe claims news this week`

   Add one standard-mode search only to check a story's date when the
   extended results did not give one.

3. Keep only **news articles** (an outlet's own story, or a company's own
   media release), published in the last 48 hours. Leave out:
   - health insurance (Medibank, Bupa, nib, HCF, health funds, private health);
   - sport and venues named after insurers (Suncorp Stadium, AAMI Park,
     GIO Stadium, Suncorp Super Netball);
   - search pages, aggregators and social posts;
   - anything behind a bot check or paywall that cannot be read as a normal
     visitor. Never try to get around either.

4. For each article, give its **publication time** if you found it — in the
   search result, or by opening the article where the session's network
   allows. When the search result gives a date but no time ("reported
   Dec 16"), write the date alone as `2026-12-16`: the merge script marks it
   as a date only. If you found no date at all, leave `published` empty: the merge
   script then takes the date from the article's own address where the
   outlet put one there (ABC, SMH/The Age/AFR/Brisbane Times, The Guardian
   and others), marks it as a date only, and otherwise leaves the article
   out. Never guess or invent a date.

5. Write the results to a JSON file in the session's scratchpad, as an array:

   ```json
   [{ "title": "Headline as published",
      "url": "https://the-article-url",
      "source": "Outlet name",
      "published": "2026-12-18T09:15:00+10:00, or 2026-12-18, or empty",
      "summary": "One factual sentence that names the company or insurer.",
      "topic": "suncorp" }]
   ```

   `topic` is `suncorp` for Suncorp Group stories and `insurance` for the
   rest. The summary must name the company or say "insurance": the page's
   own classifier decides each article's category from the headline and
   summary, the same way it does for feed articles.

6. Merge and commit:

   ```
   node scripts/merge-news-search.mjs <that file>
   BRANCH=claude/news-feed-loading-yx55qa scripts/commit-data.sh "Search Suncorp and insurance news [skip ci]" data/news-search.json
   ```

   The merge script checks every article (scripts/lib/news-search.mjs) and
   says what it rejected and why. Run it even when nothing was found (an
   empty array), so the page can say when the search last ran.

7. Reply with the merge script's one-line result and nothing else.

## Rules for the session

- Change no file other than `data/news-search.json`. Push only to
  `claude/news-feed-loading-yx55qa`. No pull requests.
- Do not use Google News or Bing News feeds: their terms allow only
  personal, non-commercial use.
- Do not get around bot checks, paywalls or rate limits.

## Turning it off

Delete or pause the scheduled task in the Claude app (scheduled tasks). The
page keeps working without it and says "web search not run yet" or how long
ago the search last ran.
