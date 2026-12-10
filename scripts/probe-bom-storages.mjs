/* BOM water storages through BOM's documented water data web service
   (the KiWIS service behind Water Data Online), which answered a plain
   request on 10 December where BOM's web pages refuse them.

   Finds: which parameter types cover storages, how many storages have a
   volume or level series, whether a capacity (full supply volume) or a
   percent-full series exists, how recent the values are, and the terms.

   Run: node scripts/probe-bom-storages.mjs   (writes data/bom-storages-probe.json) */
import { writeFileSync, mkdirSync } from 'node:fs';

const UA = 'Mozilla/5.0 (compatible; NewsRadar/1.0; +https://drec-oncall-updates-site.lacey-wood.workers.dev)';
const BASE = 'http://www.bom.gov.au/waterdata/services?service=kisters&type=queryServices&datasource=0&format=json&request=';
const out = { at: new Date().toISOString(), steps: [] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function kiwis(label, req, keep) {
  const url = BASE + req;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 150000);
  let row;
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: ctrl.signal });
    const text = await res.text();
    let j = null; try { j = JSON.parse(text); } catch {}
    row = { label, req, status: res.status, size: text.length, json: j, head: j ? undefined : text.slice(0, 600) };
  } catch (e) { row = { label, req, error: e.name === 'AbortError' ? 'timeout' : String(e.message).slice(0, 160) }; }
  finally { clearTimeout(t); }
  const kept = Object.assign({}, row, { json: row.json ? JSON.stringify(row.json).slice(0, keep || 4000) : undefined });
  out.steps.push(kept);
  console.log(String(row.status || row.error).padEnd(8) + label + '  ' + (row.size || 0) + 'B');
  await sleep(1200);
  return row.json;
}
/* KiWIS JSON tables are [headerRow, ...rows]. */
const table = (j) => Array.isArray(j) && Array.isArray(j[0]) ? j.slice(1).map((r) => Object.fromEntries(j[0].map((k, i) => [k, r[i]]))) : [];

/* Round two: the full storage-volume series list timed out, so narrower
   questions. Storage stations with BOM's own capacity figure; every series
   one known dam has, with coverage; its recent values; then the list of
   volume series for the one series name that turns out current. */
if (process.env.ROUND !== '1') {
  const SF = 'station_name,station_no,station_id,station_latitude,station_longitude,FullStorageVolume,FullStorageLevel,DATA_OWNER,catchment_name';
  const stations = await kiwis('storage stations', 'getStationList&parametertype_name=Storage%20Volume&returnfields=' + encodeURIComponent(SF), 6000);
  const sRows = table(stations);
  out.storageStations = { count: sRows.length, withCapacity: sRows.filter((r) => Number(r.FullStorageVolume) > 0).length,
    owners: [...new Set(sRows.map((r) => r.DATA_OWNER))].slice(0, 60), sample: sRows.slice(0, 10) };
  console.log('storage stations: ' + sRows.length + ', with FullStorageVolume: ' + out.storageStations.withCapacity + '; owners: ' + out.storageStations.owners.slice(0, 25).join(' | '));
  for (const name of ['Wivenhoe*', 'Warragamba*', 'Thomson*']) {
    const ts = table(await kiwis('series at ' + name, 'getTimeseriesList&station_name=' + encodeURIComponent(name) +
      '&returnfields=' + encodeURIComponent('station_name,station_no,ts_id,ts_name,parametertype_name,ts_unitname,coverage'), 8000));
    const vol = ts.filter((r) => /Storage Volume|Storage Level|Percent/i.test(r.parametertype_name));
    out['series_' + name] = vol;
    console.log('  ' + name + ': ' + vol.map((r) => r.parametertype_name + ' / ' + r.ts_name + ' (' + r.ts_id + ') to ' + r.to).slice(0, 30).join('\n      '));
    const ids = vol.filter((r) => /Storage Volume/.test(r.parametertype_name) && /AsStored|DailyMean/.test(r.ts_name)).map((r) => r.ts_id).slice(0, 4);
    if (ids.length) {
      const v = await kiwis('values ' + name, 'getTimeseriesValues&ts_id=' + ids.join(',') + '&period=P5D&returnfields=Timestamp,Value,Quality%20Code', 5000);
      console.log('    values: ' + JSON.stringify((v || []).map((x) => ({ id: x.ts_id, rows: x.rows, last: (x.data || []).slice(-2) }))).slice(0, 900));
    }
  }
  writeFileSync('data/bom-storages-probe.json', JSON.stringify(out, null, 1) + '\n');
  console.log('wrote data/bom-storages-probe.json');
  process.exit(0);
}
const info = await kiwis('request info', 'getRequestInfo', 100000);
const infoText = JSON.stringify(info || '');
out.terms = [...new Set(infoText.match(/[^"]{0,200}(licen[cs]e|copyright|creative commons|attribution)[^"]{0,200}/gi) || [])].slice(0, 10);
console.log('terms in request info: ' + JSON.stringify(out.terms).slice(0, 600));

const ptypes = table(await kiwis('parameter types', 'getParameterTypeList', 8000));
out.parameterTypes = ptypes.map((p) => p.parametertype_name).filter(Boolean);
console.log('parameter types: ' + out.parameterTypes.join(', '));
const storageTypes = out.parameterTypes.filter((n) => /stor|reserv|capac|full|dam/i.test(n));
console.log('storage-like: ' + storageTypes.join(', '));

out.series = {};
for (const pt of storageTypes.slice(0, 6)) {
  const rows = table(await kiwis('series: ' + pt, 'getTimeseriesList&parametertype_name=' + encodeURIComponent(pt) +
    '&returnfields=' + encodeURIComponent('station_name,station_no,station_id,ts_id,ts_name,ts_shortname,ts_unitname,coverage,station_latitude,station_longitude'), 6000));
  const names = [...new Set(rows.map((r) => r.ts_name))];
  out.series[pt] = { count: rows.length, stations: new Set(rows.map((r) => r.station_no)).size, tsNames: names.slice(0, 30),
    sample: rows.slice(0, 8), latestCoverage: rows.map((r) => r.to || r.coverage).filter(Boolean).slice(0, 5) };
  console.log('  ' + pt + ': ' + rows.length + ' series at ' + out.series[pt].stations + ' stations; ts names: ' + names.slice(0, 12).join(' | '));
}

/* Station attributes: is there a capacity field? */
const st = await kiwis('station list sample (all fields)', 'getStationList&returnfields=' + encodeURIComponent('station_name,station_no,station_id,station_latitude,station_longitude,catchment_name,river_name,object_type,station_carteasting,custom_attributes') + '&station_name=Wivenhoe*', 4000);
console.log('station sample: ' + JSON.stringify(st).slice(0, 600));

/* Latest values for a known storage, every storage series it has. */
const pick = Object.values(out.series).flatMap((s) => s.sample).filter((r) => /wivenhoe|warragamba|thomson/i.test(r.station_name || '')).slice(0, 6);
const anyIds = (pick.length ? pick : Object.values(out.series).flatMap((s) => s.sample).slice(0, 4)).map((r) => r.ts_id);
if (anyIds.length) {
  const v = await kiwis('values: ' + anyIds.join(','), 'getTimeseriesValues&ts_id=' + anyIds.join(',') + '&period=P3D&returnfields=Timestamp,Value,Quality%20Code', 6000);
  out.valuesSample = JSON.stringify(v).slice(0, 4000);
  console.log('values sample: ' + out.valuesSample.slice(0, 800));
}

mkdirSync('data', { recursive: true });
writeFileSync('data/bom-storages-probe.json', JSON.stringify(out, null, 1) + '\n');
console.log('wrote data/bom-storages-probe.json');
