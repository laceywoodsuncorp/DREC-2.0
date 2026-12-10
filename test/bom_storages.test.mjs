/* Dam levels from BOM's water data web service.

   The responses below are BOM's KiWIS table shape ([header, ...rows]) with
   values taken from the capture of 10 December 2026 -- Wivenhoe, Moogerah,
   Hinze, Lake Pedder, Paloona, Warragamba -- each the case it is named for.

   What must hold: percent full is BOM's volume over BOM's capacity, nothing
   estimated; "above full supply" is confirmed by the water level where BOM
   has one; a percentage BOM's own figures contradict is withheld, never
   shown; a level on another datum is not used; every reading keeps its
   date.

   Run: node test/bom_storages.test.mjs */
import { buildStorageSnapshot, ownerOf, tidyName, pickSeries, readingFrom, table, STATE_CODES } from '../scripts/lib/bom-storages.mjs';

let pass = 0, fail = 0;
const ck = (n, c, x) => {
  if (c) { pass++; console.log('  ok   ' + n); }
  else { fail++; console.log('  FAIL ' + n + (x !== undefined ? '  -> ' + JSON.stringify(x).slice(0, 400) : '')); }
};

const NOW = Date.parse('2026-12-10T01:00:00Z');
const day = (d) => '2026-12-0' + d + 'T00:00:00.000+10:00';
const ST = ['station_name', 'station_no', 'station_latitude', 'station_longitude', 'DATA_OWNER_NAME', 'FullStorageVolume', 'FullStorageLevel'];
const stations = [ST,
  ['WIVENHOE', '143035A', '-27.39', '152.61', 'QLD - Seqwater', '1165238', '67.0'],
  ['Reynolds Ck at Moogerah Dam HW', '145020A', '-28.03', '152.55', 'QLD - Seqwater', '83765', '155.47'],
  ['Hinze Dam', '146100A', '-28.05', '153.29', 'QLD - Seqwater', '310730', '82.0'],
  ['PEDDER LAKE - AT SERPENTINE', '1.1', '-42.9', '146.0', 'TAS - Hydro-electric Corporation (Hydro Tasmania)', '353283', '309.0'],
  ['PALOONA LAKE - AT DAM', '2.1', '-41.3', '146.2', 'TAS - Hydro-electric Corporation (Hydro Tasmania)', '6755', '58.0'],
  ['Warragamba', '212242', '-33.88', '150.6', 'NSW - Water NSW', '2027000', '116.72'],
  ['Warragamba', '212243', '-33.88', '150.6', 'NSW - Water NSW', '2027000', '235.0'],
  ['Maude Storage', '410', '-34.4', '144.3', 'NSW - Water NSW', '4920', '72.0'],
  ['No capacity weir', '999', '-30', '150', 'QLD - Sunwater', '', '10'],
  ['Old reading dam', '998', '-30', '150', 'QLD - Sunwater', '1000', '10']
];
const SE = ['station_no', 'ts_id', 'ts_name', 'from', 'to'];
const series = [SE,
  ['143035A', '11', 'DMQaQc.Merged.DailyMean.24HR', '', day(8)],
  ['143035A', '12', 'PR02AVQaQc.Merged.DailyMean.24HR', '', '2019-01-01T00:00:00.000+10:00'],
  ['145020A', '21', 'DMQaQc.Merged.DailyMean.24HR', '', day(7)],
  ['146100A', '31', 'DMQaQc.Merged.DailyMean.24HR', '', day(7)],
  ['1.1', '41', 'PR02TVQaQc.Merged.DailyMean.24HR', '', day(5)],
  ['2.1', '51', 'PR02TVQaQc.Merged.DailyMean.24HR', '', day(5)],
  ['212242', '61', 'DMQaQc.Merged.DailyMean.24HR', '', day(7)],
  ['212243', '62', 'DMQaQc.Merged.DailyMean.24HR', '', day(7)],
  ['410', '71', 'DMQaQc.Merged.DailyMean.24HR', '', day(7)],
  ['999', '81', 'DMQaQc.Merged.DailyMean.24HR', '', day(7)],
  ['998', '91', 'DMQaQc.Merged.DailyMean.24HR', '', '2026-10-01T00:00:00.000+10:00']
];
const v = (id, rows) => ({ ts_id: id, rows: String(rows.length), columns: 'Timestamp,Value,Quality Code', data: rows });
const values = [
  v('11', [['2026-12-01T00:00:00.000+10:00', 990000, 10], [day(8), 983500, 10], [day(8).replace('00:00:00', '00:00:01'), null, -1]]),
  v('21', [['2026-11-30T00:00:00.000+10:00', 83000, 10], [day(7), 85520, 10]]),
  v('31', [[day(7), 313800, 10]]),
  v('41', [[day(5), 2663400, 10]]),
  v('51', [[day(5), 15884, 10]]),
  v('61', [[day(7), 1832000, 10]]), v('62', [[day(7), 1832000, 10]]),
  v('71', [[day(7), 8237, 10]]),
  v('81', [[day(7), 500, 10]]),
  v('91', [['2026-10-01T00:00:00.000+10:00', 700, 10]])
];
const levelSeries = [SE, ['143035A', '111', 'DMQaQc.Merged.DailyMean.24HR', '', day(8)], ['145020A', '121', 'x.DailyMean.24HR', '', day(7)],
  ['146100A', '131', 'x.DailyMean.24HR', '', day(7)], ['1.1', '141', 'x.DailyMean.24HR', '', day(5)], ['2.1', '151', 'x.DailyMean.24HR', '', day(5)],
  ['212243', '162', 'x.DailyMean.24HR', '', day(7)]];
const levelValues = [v('111', [[day(8), 65.2, 10]]), v('121', [[day(7), 155.69, 10]]), v('131', [[day(7), 94.51, 10]]),
  v('141', [[day(5), 307.86, 10]]), v('151', [[day(5), 58.81, 10]]), v('162', [[day(7), 115.64, 10]])];

const snap = buildStorageSnapshot({ stations, series, values, levelSeries, levelValues }, NOW);
const get = (re) => snap.storages.find((x) => re.test(x.name));

console.log('== reading BOM ==');
{
  ck('KiWIS tables become rows', table([['a', 'b'], [1, 2]])[0].b === 2 && table({ x: 1 }) === null);
  ck('the owner and state come from BOM\'s owner name', JSON.stringify(ownerOf('QLD - Seqwater')) === '{"state":"QLD","owner":"Seqwater"}');
  ck('an owner name without a state keeps the name', ownerOf('Murray-Darling Basin Authority').state === null);
  ck('capitals are tidied, the place kept', tidyName('PEDDER LAKE - AT SERPENTINE') === 'Pedder Lake - at Serpentine');
  ck('a series description is not part of the name', tidyName('10 Mile Brook Dam Water Level Daily Value, South W') === '10 Mile Brook Dam');
  ck('gauge suffixes go', tidyName('Reynolds Ck at Moogerah Dam HW') === 'Reynolds Ck at Moogerah Dam' && tidyName('Mundaring Wsl-Logger') === 'Mundaring');
  ck('of a station\'s series, the one read most recently', pickSeries(table(series)).get('143035A').tsId === '11');
  const r = readingFrom(values[0]);
  ck('the latest real value, not BOM\'s trailing null', r.value === 983500 && new Date(r.at).toISOString() === '2026-12-07T14:00:00.000Z', r);
  ck('and the one a week before', r.weekAgo === 990000);
}

console.log('\n== percent full ==');
{
  const w = get(/^Wivenhoe$/);
  ck('volume over BOM\'s capacity, one decimal', w && w.pct === 84.4, w);
  ck('with the 7-day change', w.change7d === -0.6, w.change7d);
  ck('and the reading\'s own date', w.at === Date.parse(day(8)));
  ck('level against full supply, where BOM has both', w.aboveFsl === -1.8 && !w.over, w);
  ck('a station BOM has no capacity for is left out, and counted', !get(/No capacity/) && snap.skipped.noCapacity === 1);
  ck('a reading over a month old is left out', !get(/Old reading/) && snap.skipped.noReading + snap.skipped.stale >= 1);
  ck('coordinates are kept', w.lat === -27.39 && w.lon === 152.61);
}

console.log('\n== above full supply, and figures that contradict each other ==');
{
  const m = get(/Moogerah/);
  ck('over 100% with the level above full supply is above full supply', m.over && m.pct === 102.1 && m.aboveFsl === 0.22, m);
  const h = get(/Hinze/);
  ck('a level 12 m off full supply is another datum, and not used', h.aboveFsl === undefined, h);
  ck('so the volume decides: 101% is above full supply', h.over && h.pct === 101, h);
  const p = get(/Pedder/);
  ck('754% with the level under full supply: the percentage is withheld', p.pct === null && !p.over && /does not match/.test(p.note), p);
  const pa = get(/Paloona/);
  ck('235% with the level only 0.8 m over: withheld, still above full supply', pa.pct === null && pa.over && /more than that level allows/.test(pa.note), pa);
  const ma = get(/Maude/);
  ck('167% with no usable level: withheld', ma.pct === null && /no level to confirm/.test(ma.note), ma);
  ck('withheld percentages are counted', snap.withheld === 3, snap.withheld);
}

console.log('\n== order and counts ==');
{
  ck('one storage reported by two stations appears once', snap.storages.filter((x) => x.name === 'Warragamba').length === 1);
  const order = snap.storages.map((x) => x.name);
  ck('above full supply first', snap.storages.findIndex((x) => !x.over) > snap.storages.filter((x) => x.over).length - 1 &&
    snap.storages.slice(0, snap.storages.filter((x) => x.over).length).every((x) => x.over), order);
  ck('withheld percentages after the rest', snap.storages[snap.storages.length - 1].pct === null, order);
  ck('counts by state', snap.counts.byState.QLD.over === 2 && snap.counts.byState.QLD.total === 3, snap.counts.byState);
  ck('90% and over, not above full supply, is "near"', snap.counts.near === 1 && snap.counts.byState.NSW.near === 1, snap.counts);
  ck('every state code is one the page knows', snap.storages.every((x) => STATE_CODES.includes(x.state)));
  ck('a shape BOM did not send is a failure, not "no dams"', buildStorageSnapshot({ stations: { x: 1 }, series: [] }, NOW).ok === false);
}

console.log('\n----------------------------------------');
console.log('passed: ' + pass + '   failed: ' + fail);
process.exit(fail ? 1 : 0);
