/* Reads a "Disaster Resilience Data Report - ADRI 2" PDF's text into
   data/adri-scores.json, the scores the suburb lookup is built from.

   The report is generated on Natural Hazards Research Australia's ADRI map
   site (adri.naturalhazards.com.au) for every SA2 and saved as a PDF. To
   update the scores, generate a new report there, then:

     pdftotext -layout report.pdf report.txt
     node scripts/parse-adri-report.mjs report.txt

   and run the "Build resilience lookup" workflow. This refuses to write a
   file if any row could not be read, or any class disagrees with the
   report's own bands -- a partial index would read as complete. */
import { readFileSync, writeFileSync } from 'node:fs';
import { parseAdriReport } from './lib/adri.mjs';

const file = process.argv[2];
if (!file) { console.error('usage: node scripts/parse-adri-report.mjs <report.txt>'); process.exit(2); }
const r = parseAdriReport(readFileSync(file, 'utf8'));
const byState = {};
r.rows.forEach((x) => { byState[x.state] = (byState[x.state] || 0) + 1; });
console.log('rows: ' + r.rows.length + '  ' + JSON.stringify(byState));
console.log('bands: ' + JSON.stringify(r.bands) + '  generated: ' + r.generated);
if (r.unread.length || r.misclassed.length || !r.rows.length || Object.keys(r.bands).length !== 3) {
  console.error('not written: ' + r.unread.length + ' unread lines, ' + r.misclassed.length + ' misclassed rows');
  r.unread.slice(0, 20).forEach((l) => console.error('  unread: ' + l));
  r.misclassed.slice(0, 20).forEach((x) => console.error('  misclassed: ' + JSON.stringify(x)));
  process.exit(1);
}
const out = {
  report: 'Disaster Resilience Data Report - ADRI 2',
  publisher: 'Natural Hazards Research Australia',
  site: 'https://adri.naturalhazards.com.au/',
  /* As printed on every page of the report. */
  licence: 'Creative Commons BY-NC-SA (as marked on the report)',
  attribution: '© Natural Hazards Research Australia. Citation, usage and reproduction permitted as per https://adri.naturalhazards.com.au/',
  generated: r.generated,
  bands: r.bands,
  fields: ['name', 'state', 'remoteness', 'score', 'class'],
  rows: r.rows.map((x) => [x.name, x.state, x.remoteness, x.score, x.class])
};
writeFileSync('data/adri-scores.json', JSON.stringify(out) + '\n');
console.log('wrote data/adri-scores.json');
