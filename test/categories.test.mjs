/* The category set, its order, and the two second-level filters.

   The chips are asserted in order because the order was specified and a
   reordering is otherwise invisible until someone looks at the page. The
   rest covers the five new categories and the sub-filters, including the
   cases that were wrong when they were first built.

   Run: node test/categories.test.mjs */
import { readFileSync } from 'node:fs';

const page = readFileSync(new URL('../index_updated_abc_emergency_map.html', import.meta.url), 'utf8');
const grab = (re, what) => {
  const m = re.exec(page);
  if (!m) throw new Error('not found in the page: ' + what);
  return m[0];
};
const base = [
  grab(/const SUNCORP_GROUP=[\s\S]*?const insurerNamed=[^\n]*\n/, 'insurer names'),
  grab(/const CAT_KEYWORDS=\{[\s\S]*?\n  \};/, 'CAT_KEYWORDS'),
  grab(/const CRIME_VETO=[^\n]*\n/, 'CRIME_VETO'),
  grab(/const POLITICS_VETO=[^\n]*\n/, 'POLITICS_VETO'),
  grab(/const AMBIGUOUS_RE=[\s\S]*?const CLAIM_FATALITY_RE=[^\n]*\n/, 'ambiguous rules'),
  grab(/const FIRE_REGEX=[\s\S]*?;\n/, 'FIRE_REGEX'),
  grab(/const kwMatchers=\{\};/, 'kwMatchers'),
  grab(/function keywordHit\(text,kw\)\{[\s\S]*?\n  \}/, 'keywordHit'),
  grab(/const SOURCE_CATS=\[[\s\S]*?\n  \];/, 'SOURCE_CATS'),
  grab(/function hostOf\(v\)\{[\s\S]*?\n  \}/, 'hostOf'),
  grab(/function sourceCats\(domain,source\)\{[\s\S]*?\n  \}/, 'sourceCats'),
  grab(/const SUBCATS=\{[\s\S]*?\n  \};/, 'SUBCATS'),
  grab(/function subsFor\(title,summary\)\{[\s\S]*?\n  \}/, 'subsFor'),
  grab(/const SUMMARY_SAFE=\{[\s\S]*?\n  \};/, 'SUMMARY_SAFE'),
  grab(/const CAT_LABEL=\{[\s\S]*?\};/, 'CAT_LABEL'),
  grab(/function classify\(title,domain,source,summary\)\{[\s\S]*?\n  \}/, 'classify')
].join('\n');
const classify = new Function(base + '; return classify;')();
const subsFor = new Function(base + '; return subsFor;')();
const SUBCATS = new Function(base + '; return SUBCATS;')();
const CAT_LABEL = new Function(base + '; return CAT_LABEL;')();

let pass = 0, fail = 0;
const ck = (n, c, e) => {
  if (c) { pass++; console.log('  ok   ' + n); }
  else { fail++; console.log('  FAIL ' + n + (e !== undefined ? '  -> ' + JSON.stringify(e) : '')); }
};
const cat = (t, c) => classify(t, 'abc.net.au', 'ABC News').includes(c);
const sub = (t, s) => subsFor(t).includes(s);

console.log('== the chips, in the order they were asked for ==');
/* The home page's chip row only: the /suncorp view swaps in two chips of
   its own from the script. */
const chipRow = (/<div class="filters" id="filters">[\s\S]*?<\/div>/.exec(page) || [''])[0];
const order = [...chipRow.matchAll(/data-cat="([^"]+)"/g)].map((m) => m[1]);
const want = ['all', 'insurance', 'ica', 'fire', 'bushfire', 'flood', 'peril', 'environment', 'ai',
  'politics', 'economy', 'roads', 'crime', 'health', 'sport', 'world'];
ck('order matches', JSON.stringify(order) === JSON.stringify(want), { got: order, want });
/* A chip with no label renders as its raw key, which looks like a bug. */
ck('every chip has a label',
  order.filter((c) => c !== 'all').every((c) => !!CAT_LABEL[c]),
  order.filter((c) => c !== 'all' && !CAT_LABEL[c]));

console.log('\n== the five new categories ==');
[['Hailstorm smashes Toowoomba', 'peril'],
 ['Magnitude 5.2 earthquake near Broome', 'peril'],
 ['Coral bleaching worsens on Great Barrier Reef', 'environment'],
 ['Bird flu detected at Victorian egg farm', 'environment'],
 ['Net zero target under review', 'environment'],
 ['Nvidia unveils new GPU for AI training', 'ai'],
 ['Data centre approved for western Sydney', 'ai'],
 ['ChatGPT maker OpenAI raises funding', 'ai'],
 ['Road toll climbs after fatal crash on the Hume', 'roads'],
 ['Motorcyclist dies in collision near Dubbo', 'roads']
].forEach(([t, c]) => ck(c + ': ' + t.slice(0, 44), cat(t, c), classify(t, 'abc.net.au', '')));

console.log('\n== and what they must not swallow ==');
/* "ai" is two letters, so it has to be a whole word or it matches inside
   ordinary ones. "crash" is a market crash and a plane crash on this feed,
   which is why roads is almost entirely phrases. */
ck('"rain" is not AI', !cat('Rain expected across the state', 'ai'));
ck('"said" is not AI', !cat('He said it would rain', 'ai'));
ck('a market crash is not a road accident', !cat('Market crash wipes billions', 'roads'));
ck('a plane crash is not a road accident', !cat('Three killed in light plane crash', 'roads'));

console.log('\n== floods and perils are now separate ==');
ck('a flood is a flood', cat('Flood warning upgraded for the Macquarie', 'flood'));
ck('and not a peril', !cat('Flood warning upgraded for the Macquarie', 'peril'));
ck('a hailstorm is a peril', cat('Hailstorm smashes Toowoomba', 'peril'));
ck('and not a flood', !cat('Hailstorm smashes Toowoomba', 'flood'));

console.log('\n== the peril sub-filter ==');
[['Hailstorm smashes Toowoomba', 'peril:hail'],
 ['Magnitude 5.2 earthquake near Broome', 'peril:earthquake'],
 ['Cyclone Alfred crosses the coast', 'peril:cyclone'],
 ['Mudslide closes Great Ocean Road', 'peril:landslide'],
 ['Heatwave grips Adelaide', 'peril:heatwave'],
 ['Severe thunderstorm warning issued', 'peril:storm'],
 ['Tsunami warning cancelled', 'peril:tsunami'],
 ['Drought declared across the Riverina', 'peril:drought']
].forEach(([t, k]) => ck(k + ': ' + t.slice(0, 40), sub(t, k), subsFor(t)));
ck('every peril option has a label', SUBCATS.peril.options.every((o) => o[0] && o[1] && o[2].length));

console.log('\n== the politics sub-filter ==');
[['Albanese dips toe back into comedy', 'politics:au'],
 ['Dutton announces nuclear policy', 'politics:au'],
 ['Greens push for rent freeze', 'politics:au']
].forEach(([t, k]) => ck(k + ': ' + t.slice(0, 40), sub(t, k) && cat(t, 'politics'), subsFor(t)));
/* These reached neither the category nor the filter when it was first
   built: the politics list was Australia-only, so "Starmer faces Commons
   revolt" and "Putin meets Xi Jinping" matched nothing at all and the
   Global option had nothing to show. */
[['Trump signs executive order at the White House', 'politics:global'],
 ['Starmer faces Commons revolt', 'politics:global'],
 ['Putin meets Xi Jinping in Beijing', 'politics:global'],
 ['NATO summit agrees new target', 'politics:global']
].forEach(([t, k]) => ck(k + ': ' + t.slice(0, 40), sub(t, k) && cat(t, 'politics'), {
  cats: classify(t, 'abc.net.au', ''), subs: subsFor(t) }));

console.log('\n== sport, which was missing most of the back page ==');
[
  'Matildas qualify for World Cup', 'Wallabies name squad for spring tour',
  'Melbourne Cup favourite scratched', 'Bowler takes five wickets at the MCG',
  'AFLW grand final sells out', 'Socceroos draw with Japan',
  'Opals win bronze at the Olympics', 'State of Origin decider in Brisbane',
  'Jockey suspended after protest', 'Supercars round moves to Adelaide'
].forEach((t) => ck('sport: ' + t.slice(0, 44), cat(t, 'sport'), classify(t, 'abc.net.au', '')));

console.log('\n== sport words that are something else elsewhere ==');
/* Left out of the list on purpose: a medical test, the ashes a bushfire
   leaves, a policy goal, a bus coach, a nightclub, an election victory. */
ck('a medical test is not sport', !cat('Blood test shortage hits clinics', 'sport'));
ck('bushfire ashes are not sport', !cat('Residents return to ashes after bushfire', 'sport'));
ck('a policy goal is not sport', !cat('Government sets emissions goal', 'sport'));
ck('an election victory is not sport', !cat('Labor claims victory in Werriwa', 'sport'));

console.log('== headlines written to intrigue, where the subject is in the summary ==');
/* classify read the title only, deliberately, because matching the broad
   keywords against two sentences of context would tag half the feed. That
   costs real articles when the headline withholds the subject, which is
   most feature writing. All four of these were filed as General. */
const withSummary = (t, sum, c) => {
  const got = classify(t, 'smh.com.au', 'SMH', sum);
  ck(c + ': ' + t.slice(0, 46), got.includes(c), got);
};
withSummary("'I never gave consent': The Australians being replaced with copies of themselves",
  'High-flying executives jetted in to the AI inquiry but the most startling revelations came from ordinary Australians.',
  'ai');
withSummary("'Fingers crossed': Walker hopes to secure new Roosters deal before November 1",
  'The Roosters halfback is in the Australian squad for the World Cup after a stellar season in which he made his State of Origin debut and won a maiden NRL title.',
  'sport');
withSummary('Deal or no deal? How the major parties are tackling the minority government risk',
  'Victorians reckon the two-party system is a thing of the past. Ahead of the state election, Jess Wilson and Ben Carroll are trying to come to terms with what the future may hold.',
  'politics');
withSummary("'An inspiration since I was a kid': Butters' childhood dream comes true with Bulldogs move",
  'Zak Butters has opened up on his trade to the Western Bulldogs, and his favourite memory of the club growing up in Victoria.',
  'sport');

console.log('\n== the summary can only ADD, and only through vetted terms ==');
/* The broad words stay title-only. A summary mentions market, health,
   police, fire, court and claim in passing constantly, and trusting them
   there is what would tag half the feed. */
ck('a market in the summary does not tag economy',
  !classify('Council debates parking changes',
    'abc.net.au', 'ABC', 'The market for new housing remains weak and health services are stretched.')
    .includes('economy'));
ck('police and fire in the summary do not tag',
  classify('Local business reopens', 'abc.net.au', 'ABC',
    'Police said the fire was not suspicious and the court will hear more.').length === 0);
ck('a title match still works with no summary at all',
  classify('Market expected to open lower', 'abc.net.au', 'ABC').includes('economy'));
ck('and the summary never removes a title match',
  classify('Bushfire warning for the Blue Mountains', 'abc.net.au', 'ABC',
    'Residents are urged to leave.').includes('bushfire'));

console.log('\n== club names, and the ones left out on purpose ==');
ck('Bulldogs is sport', cat('Bulldogs sign Butters in trade period', 'sport'));
ck('Roosters is sport', cat('Roosters re-sign halfback', 'sport'));
/* Each of these is a club nickname that means something else here, and
   each would cost more than it caught. */
ck('Storm is a peril, not the club', cat('Storm lashes the Gold Coast', 'peril')
  && !cat('Storm lashes the Gold Coast', 'sport'));
ck('Sharks is a shark attack', !cat('Shark attack closes Perth beach', 'sport'));
ck('Magpies are birds in swooping season', !cat('Magpie swooping season begins', 'sport'));
ck('Power is electricity', !cat('Power restored to 4,000 homes', 'sport'));
ck('Blues is music', !cat('Blues festival returns to Byron', 'sport'));

console.log('\n== insurers by name, and Suncorp Group ==');
{
  /* Reported: ABC's story about Suncorp never reached the list, and a
     headline naming only the company was not an insurance story at all. */
  const abc = "Suncorp accused of 'making a mockery' of people's pain as profit culture exposed";
  ck('a headline naming Suncorp is insurance', classify(abc, 'abc.net.au', 'ABC News').includes('insurance'), classify(abc, 'abc.net.au', 'ABC News'));
  ck('and insurance is its first tag', classify(abc + ' in parliament inquiry', 'abc.net.au', '')[0] === 'insurance',
    classify(abc + ' in parliament inquiry', 'abc.net.au', ''));
  ck('and it is Suncorp Group', subsFor(abc, '').includes('insurance:suncorp'), subsFor(abc, ''));
  ck('AAMI and GIO are Suncorp Group', subsFor('AAMI raises premiums for Queensland drivers', '').includes('insurance:suncorp')
    && subsFor('GIO pays out storm claims', '').includes('insurance:suncorp'));
  ck('a Suncorp brand named only in the summary still counts',
    classify('Whistleblower speaks out on claims culture', 'abc.net.au', '', 'The former AAMI assessor says targets were set.').includes('insurance'));
  ck('a peer insurer is insurance, but not Suncorp Group',
    classify('QBE lifts guidance after mild storm season', 'afr.com', '').includes('insurance')
    && subsFor('QBE lifts guidance after mild storm season', '').includes('insurance:peers')
    && !subsFor('QBE lifts guidance after mild storm season', '').includes('insurance:suncorp'));
  ck('a regulator story is filed under regulators', subsFor('AFCA rulings rise as complaints surge', '').includes('insurance:regulators'));
  /* Venues named after insurers are not insurance news. */
  for (const h of ['Broncos thrash Titans at Suncorp Stadium', 'Victory win at AAMI Park', 'Raiders fall at GIO Stadium',
    'Swifts top the Suncorp Super Netball ladder', 'Roosters return to Allianz Stadium']) {
    const c = classify(h, 'abc.net.au', '');
    ck(JSON.stringify(h) + ' is not insurance or Suncorp Group', !c.includes('insurance') && !subsFor(h, '').includes('insurance:suncorp'), [c, subsFor(h, '')]);
  }
  ck('but a story about the company at its stadium still is',
    subsFor('Suncorp profit falls as Suncorp Stadium deal ends', '').includes('insurance:suncorp'));
  /* Words that only look like insurer names. */
  ck('"Apia" alone is Samoa, not Apia insurance', !classify('Cyclone threat for Apia as Samoa braces', 'abc.net.au', '').includes('insurance'));
  ck('"bingle" alone is a car crash', !classify('Two-car bingle snarls traffic on M1', 'abc.net.au', '').includes('insurance'));
  ck('the sub-filter lists Suncorp Group first', SUBCATS.insurance.options[0][0] === 'suncorp');
}

console.log('\n----------------------------------------');
console.log('passed: ' + pass + '   failed: ' + fail);
process.exit(fail ? 1 : 0);
