/* The disaster resilience lookup's data: the ADRI 2 report read row by
   row, joined to the ABS SA2s by name, and suburbs placed in the SA2 that
   contains their centre.

   Run: node test/adri.test.mjs */
import { readFileSync } from 'node:fs';
import { parseAdriReport, normName, matchAreas, pointInRings, bboxOf, assignLocalities, buildAdriData, cleanLocality, kmToRings, NEAREST_MAX_KM } from '../scripts/lib/adri.mjs';

let pass = 0, fail = 0;
const ck = (n, c, x) => {
  if (c) { pass++; console.log('  ok   ' + n); }
  else { fail++; console.log('  FAIL ' + n + (x !== undefined ? '  -> ' + JSON.stringify(x).slice(0, 400) : '')); }
};

/* Lines as pdftotext -layout writes the real report (4 Dec 2026). */
const PAGE = [
  'Disaster Resilience Data Report - ADRI 2',
  ' Low = 0.0000 to 0.5215                                Moderate = 0.5216 to 0.7110                                                   High = 0.7111 to 1.0000',
  ' SA2                                           State                                           Remoteness                                      Disaster Resilience          Class',
  ' ACT - South West                              ACT                                             Metropolitan                                                          0.5409 Moderate',
  ' Flynn (ACT)                                   ACT                                             Metropolitan                                                          0.7817 High',
  ' Denman Prospect                               ACT                                             Metropolitan                                                          0.3543 Low',
  ' Daly River                                    NT                                              Very remote                                                           0.4011 Low',
  'Date generated: 04/12/2026     © Natural Hazards Research Australia. Citation, usage and reproduction permitted as per https://adri.naturalhazards.com.au/'
].join('\n');

console.log('== the report, row by row ==');
{
  const r = parseAdriReport(PAGE + '\n' + PAGE);
  ck('each row once, even across repeated pages', r.rows.length === 4 && r.duplicates === 4, r.rows.length);
  ck('name, state, remoteness, score and class', JSON.stringify(r.rows[0]) ===
    JSON.stringify({ name: 'ACT - South West', state: 'ACT', remoteness: 'Metropolitan', score: 0.5409, class: 'Moderate' }), r.rows[0]);
  ck('a two-word remoteness is kept whole', r.rows[3].remoteness === 'Very remote');
  ck('the bands are the report\'s own', r.bands.Low[1] === 0.5215 && r.bands.Moderate[0] === 0.5216 && r.bands.High[0] === 0.7111, r.bands);
  ck('the date it was generated', r.generated === '2026-12-04', r.generated);
  ck('nothing unread, nothing misclassed', !r.unread.length && !r.misclassed.length, r);
  const bad = parseAdriReport(PAGE.replace('0.7817 High', '0.4817 High') + '\n Broken row 0.1234');
  ck('a class that disagrees with the bands is caught', bad.misclassed.length === 1, bad.misclassed);
  ck('a line with a score that is not a row is reported, not dropped', bad.unread.length === 1, bad.unread);
}

console.log('\n== the real report ==');
{
  const s = JSON.parse(readFileSync(new URL('../data/adri-scores.json', import.meta.url), 'utf8'));
  ck('2,330 SA2s, every state and territory', s.rows.length === 2330 && new Set(s.rows.map((x) => x[1])).size === 8, s.rows.length);
  ck('every score between 0 and 1', s.rows.every((x) => x[3] >= 0 && x[3] <= 1));
  ck('every class agrees with the bands', s.rows.every((x) => x[3] >= s.bands[x[4]][0] && x[3] <= s.bands[x[4]][1]));
  ck('licence and attribution carried with the data', /BY-NC-SA/.test(s.licence) && /Natural Hazards Research Australia/.test(s.attribution));
}

console.log('\n== joined to the ABS SA2s by name ==');
{
  ck('a state in brackets is not part of the name', normName('Flynn (ACT)') === normName('Flynn'));
  ck('dashes and spacing are made the same', normName('Kenmore-Brookfield - Moggill') === normName('Kenmore - Brookfield - Moggill'));
  const sa2s = [{ code: '801011001', name: 'ACT - South West', state: 'ACT' }, { code: '801041043', name: 'Flynn', state: 'ACT' },
    { code: '1', name: 'Richmond', state: 'NSW' }, { code: '2', name: 'Richmond', state: 'NSW' }];
  const rows = [{ name: 'ACT - South West', state: 'ACT' }, { name: 'Flynn (ACT)', state: 'ACT' }, { name: 'Richmond', state: 'NSW' }, { name: 'Gone', state: 'ACT' }];
  const m = matchAreas(rows, sa2s);
  ck('exact and normalised names join', m.matched.map((x) => x.code).join() === '801011001,801041043', m.matched);
  ck('a name two SA2s share is not guessed', m.unmatched.some((x) => x.name === 'Richmond'));
  ck('and a name with no SA2 is listed', m.unmatched.some((x) => x.name === 'Gone'));
}

console.log('\n== suburbs into the SA2 containing their centre ==');
{
  const sq = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]];
  ck('inside a square', pointInRings(-35.5, 149.5, [sq(149, -36, 150, -35)]));
  ck('outside it', !pointInRings(-34.5, 149.5, [sq(149, -36, 150, -35)]));
  ck('a hole is outside', !pointInRings(-35.5, 149.5, [sq(149, -36, 150, -35), sq(149.4, -35.6, 149.6, -35.4)]));
  const polys = [
    { code: 'A', state: 'ACT', rings: [sq(149, -36, 150, -35)] },
    { code: 'B', state: 'NSW', rings: [sq(150, -36, 151, -35)] }
  ].map((p) => Object.assign(p, { bbox: bboxOf(p.rings) }));
  const r = assignLocalities([['FLYNN', 'ACT', -35.2, 149.04], ['QUEANBEYAN', 'NSW', -35.35, 150.2], ['NOWHERE', 'QLD', -20, 140]], polys);
  ck('each to the SA2 around it', r.bySa2.get('A')[0] === 'FLYNN' && r.bySa2.get('B')[0] === 'QUEANBEYAN', [...r.bySa2]);
  ck('one in no SA2 is listed, not forced', r.unplaced.join() === 'NOWHERE QLD', r.unplaced);

  /* Palm Beach, Narrabeen, Stockton: the ABS centre of a coastal locality
     can sit over the water. 0.02 degrees of longitude is about 2 km. */
  const off = assignLocalities([['PALM BEACH', 'NSW', -35.5, 151.02], ['CORAL SEA', 'NSW', -35.5, 151.5]], polys);
  ck('an offshore centre a few km out goes to the nearest SA2', off.bySa2.get('B')[0] === 'PALM BEACH', [...off.bySa2]);
  ck('and is marked as placed that way', off.nearest.join() === 'PALM BEACH|NSW', off.nearest);
  ck('one far out at sea stays unplaced', off.unplaced.join() === 'CORAL SEA NSW', off.unplaced);
  ck('distance to an edge is in km', Math.abs(kmToRings(-35.5, 151.02, polys[1].rings) - 1.81) < 0.05, kmToRings(-35.5, 151.02, polys[1].rings));
  ck('the limit is the documented one', NEAREST_MAX_KM === 4);
  ck('a nearest match keeps to the locality\'s own state',
    assignLocalities([['X', 'ACT', -35.5, 151.02]], polys).unplaced.length === 1);

  ck('the state tag is dropped from a name', cleanLocality('RICHMOND (VIC.)') === 'RICHMOND' && cleanLocality('CROMER (NSW)') === 'CROMER');
  ck('but the LGA that tells two apart in one state is kept', cleanLocality('RICHMOND (MACKAY - QLD)') === 'RICHMOND (MACKAY)');
  ck('names are stored clean', assignLocalities([['FLYNN (ACT)', 'ACT', -35.2, 149.04]], polys).bySa2.get('A')[0] === 'FLYNN');

  const out = buildAdriData({
    report: { generated: '2026-12-04', bands: {}, rows: [{ name: 'Flynn (ACT)', state: 'ACT', remoteness: 'Metropolitan', score: 0.78, class: 'High' }] },
    sa2s: [{ code: 'A', name: 'Flynn', state: 'ACT' }, { code: 'B', name: 'Queanbeyan', state: 'NSW' }],
    polys, gazetteer: { items: [['FLYNN', 'ACT', -35.2, 149.04], ['QUEANBEYAN', 'NSW', -35.35, 150.2]] }, source: {}
  });
  ck('a scored SA2 carries its suburbs', JSON.stringify(out.areas[0]) === JSON.stringify(['A', 'Flynn (ACT)', 'ACT', 'Metropolitan', 0.78, 'High', ['FLYNN']]), out.areas);
  ck('an SA2 the index does not score is kept, so the page can say so', out.unscored[0][0] === 'B' && out.unscored[0][3][0] === 'QUEANBEYAN', out.unscored);
}

console.log('\n----------------------------------------');
console.log('passed: ' + pass + '   failed: ' + fail);
process.exit(fail ? 1 : 0);
