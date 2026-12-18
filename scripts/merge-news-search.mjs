/* Merges one run of the scheduled news search into data/news-search.json.

   Usage: node scripts/merge-news-search.mjs <candidates.json>

   <candidates.json> is a JSON array the search session wrote, one object
   per article it found:
     { "title": "...", "url": "https://...", "source": "ABC News",
       "published": "2026-12-18T03:10:00+10:00", "summary": "One sentence.",
       "topic": "suncorp" | "insurance" }

   Every candidate is checked (scripts/lib/news-search.mjs); what fails is
   listed with the reason and left out. Prints a one-line result the session
   can report. */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { mergeSearchResults } from './lib/news-search.mjs';

const file = process.argv[2];
if (!file) { console.error('usage: node scripts/merge-news-search.mjs <candidates.json>'); process.exit(2); }
let candidates;
try { candidates = JSON.parse(readFileSync(file, 'utf8')); }
catch (e) { console.error('could not read ' + file + ': ' + e.message); process.exit(1); }
if (!Array.isArray(candidates)) { console.error(file + ' must hold a JSON array'); process.exit(1); }

const OUT = 'data/news-search.json';
let existing = null;
if (existsSync(OUT)) { try { existing = JSON.parse(readFileSync(OUT, 'utf8')); } catch (e) { existing = null; } }
const merged = mergeSearchResults(existing, candidates, Date.now());
writeFileSync(OUT, JSON.stringify(merged, null, 1) + '\n');
const r = merged.lastRun;
console.log('news search: ' + r.candidates + ' candidates, ' + r.added + ' new, ' + r.rejected.length + ' rejected; ' +
  merged.articles.length + ' articles kept (' + merged.articles.filter((a) => a.topic === 'suncorp').length + ' Suncorp)');
r.rejected.forEach((x) => console.log('  rejected: ' + x.why + '  ' + x.url));
