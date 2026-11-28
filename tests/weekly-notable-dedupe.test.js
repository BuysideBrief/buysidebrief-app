/**
 * Regression: the Nov 28, 2026 weekly listed the same $COHR and $SKYD director
 * buys twice in "Also Worth Noting", repeated a $TEAM buy that was already a
 * featured pick, and its AI intro called a smaller $COHR buy "the week's
 * largest" because the model never saw the notable list.
 *
 * Cause: the daily EDGAR fetch looks back 3 days, so one filing is picked up
 * on several consecutive daily runs. Each run stores its notable records under
 * that run's date (notable:filing:{runDate}:{ticker}:{ownerCik}), so a 7-day
 * range read returns one copy per run that saw the filing.
 */

const mockStore = new Map();
const mockRedis = {
  zrange: jest.fn(async () => [...mockStore.keys()]),
  get: jest.fn(async (k) => mockStore.get(k) ?? null),
};

jest.mock('../lib/redis', () => ({
  getRedis: () => mockRedis,
  getRedisOrNoop: () => mockRedis,
}));

const {
  getNotableForRange,
  dedupeNotable,
  excludeFeaturedPicks,
} = require('../lib/notable');
const { formatWeeklyEmail } = require('../api/send-weekly');
const { buildWeeklyDeepDivePrompt, findLargestBuy } = require('../lib/ai-content');

function rec(overrides) {
  const r = {
    ticker: 'COHR',
    issuerName: 'COHERENT CORP.',
    ownerName: 'PAGLIUCA STEPHEN G',
    ownerCik: '0001000001',
    officerTitle: null,
    isDirector: true,
    buyValue: 34_700_000,
    buyShares: 150_000,
    accessionNumber: '0001000001-26-000123',
    date: '2026-11-26',
    ...overrides,
  };
  r.key = `notable:filing:${r.date}:${r.ticker}:${r.ownerCik}`;
  return r;
}

function seed(records) {
  mockStore.clear();
  for (const r of records) mockStore.set(r.key, JSON.stringify(r));
}

describe('notable dedupe across daily runs', () => {
  test('same filing stored on two run dates comes back once, at its first date', async () => {
    seed([
      rec({ date: '2026-11-26' }),
      rec({ date: '2026-11-27' }),
      rec({ ticker: 'SKYD', issuerName: 'Skydance Corp', ownerName: 'Cardinale Gerald J.', ownerCik: '0001000002', buyValue: 701_000, buyShares: 110_000, accessionNumber: '0001000002-26-000045', date: '2026-11-25' }),
      rec({ ticker: 'SKYD', issuerName: 'Skydance Corp', ownerName: 'Cardinale Gerald J.', ownerCik: '0001000002', buyValue: 701_000, buyShares: 110_000, accessionNumber: '0001000002-26-000045', date: '2026-11-26' }),
    ]);

    const out = await getNotableForRange('2026-11-21', '2026-11-28');

    expect(out.map(n => `${n.ticker}@${n.date}`).sort()).toEqual(['COHR@2026-11-26', 'SKYD@2026-11-25']);
  });

  test('a different buy by the same insider is kept', async () => {
    seed([
      rec({ ticker: 'TEAM', ownerCik: '0001000003', buyValue: 1_800_000, buyShares: 9_000, accessionNumber: 'acc-team-1', date: '2026-11-24' }),
      rec({ ticker: 'TEAM', ownerCik: '0001000003', buyValue: 1_900_000, buyShares: 9_500, accessionNumber: 'acc-team-2', date: '2026-11-27' }),
    ]);

    const out = await getNotableForRange('2026-11-21', '2026-11-28');

    expect(out).toHaveLength(2);
  });

  test('records without an accession number fall back to the buy itself', () => {
    const out = dedupeNotable([
      rec({ accessionNumber: null, date: '2026-11-27' }),
      rec({ accessionNumber: null, date: '2026-11-26' }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].date).toBe('2026-11-26');
  });

  test('an amended filing with the same buy is not listed twice', () => {
    const out = dedupeNotable([
      rec({ accessionNumber: 'acc-original', date: '2026-11-26' }),
      rec({ accessionNumber: 'acc-amendment', date: '2026-11-27' }),
    ]);
    expect(out).toHaveLength(1);
  });
});

describe('weekly email', () => {
  const teamPick = {
    ticker: 'TEAM',
    companyName: 'Atlassian Corp',
    ownerName: 'Cannon-Brookes Michael',
    ownerCik: '0001000003',
    officerTitle: 'CEO, Co-Founder',
    score: 110,
    signals: ['C-suite purchase'],
    buyValue: 1_800_000,
    buyShares: 9_000,
    entryDate: '2026-11-23',
  };
  const cohrPick = {
    ticker: 'COHR',
    companyName: 'COHERENT CORP.',
    ownerName: 'PAGLIUCA STEPHEN G',
    ownerCik: '0001000001',
    officerTitle: 'Director',
    score: 105,
    signals: ['Director purchase'],
    buyValue: 15_200_000,
    buyShares: 70_000,
    entryDate: '2026-11-23',
  };

  // The TEAM overlap comes from the 3-day lookback re-fetching a filing that was
  // picked the day before: dampenRepeatInsiders zeroes its score, so it
  // qualifies as notable with the same summary (value and shares) as the pick.
  test('a notable buy that is already a featured pick this week is dropped', () => {
    const notable = [
      rec({ ticker: 'TEAM', ownerName: 'Cannon-Brookes Michael', ownerCik: '0001000003', buyValue: 1_800_000, buyShares: 9_000, accessionNumber: 'acc-team-1', date: '2026-11-24' }),
      rec({ ticker: 'TEAM', ownerName: 'Cannon-Brookes Michael', ownerCik: '0001000003', buyValue: 1_900_000, buyShares: 9_500, accessionNumber: 'acc-team-2', date: '2026-11-27' }),
    ];

    const out = excludeFeaturedPicks(notable, [teamPick]);

    expect(out.map(n => n.buyValue)).toEqual([1_900_000]);
  });

  test('each notable buy renders once in Also Worth Noting', () => {
    const notable = dedupeNotable([
      rec({ date: '2026-11-27' }),
      rec({ date: '2026-11-26' }),
    ]);
    const { html } = formatWeeklyEmail([cohrPick], null, null, notable);
    const section = html.split('Also Worth Noting This Week')[1];
    expect(section.match(/\$34\.7M/g)).toHaveLength(1);
  });
});

describe('weekly AI intro', () => {
  const picks = [
    { ticker: 'GLXY', ownerName: 'Novogratz Michael', officerTitle: 'CEO', buyValue: 4_900_000, score: 125 },
    { ticker: 'COHR', ownerName: 'PAGLIUCA STEPHEN G', officerTitle: 'Director', buyValue: 15_200_000, score: 105 },
  ];
  const notable = [rec({ date: '2026-11-26' })];

  test('largest buy is taken across featured picks and notable buys', () => {
    expect(findLargestBuy(picks, notable)).toMatchObject({ ticker: 'COHR', buyValue: 34_700_000 });
  });

  test('prompt names the true largest buy and lists notable buys', () => {
    const prompt = buildWeeklyDeepDivePrompt(picks, null, notable);
    expect(prompt).toContain('$COHR (PAGLIUCA STEPHEN G, $34.7M)');
    expect(prompt).toMatch(/largest/i);
    expect(prompt).toContain('Also notable');
  });

  test('largest buy is found even when it is past the 8 notable buys listed', () => {
    const many = Array.from({ length: 8 }, (_, i) =>
      rec({ ticker: `T${i}`, ownerCik: `c${i}`, buyValue: 200_000, accessionNumber: `a${i}`, date: '2026-11-27' })
    );
    many.push(rec({ ticker: 'BIG', ownerName: 'Big Buyer', ownerCik: 'cbig', buyValue: 50_000_000, accessionNumber: 'abig', date: '2026-11-21' }));
    const prompt = buildWeeklyDeepDivePrompt(picks, null, many);
    expect(prompt).toContain('$BIG (Big Buyer, $50.0M)');
  });

  test('string buy values compare as numbers', () => {
    expect(findLargestBuy([{ ticker: 'A', buyValue: '900000' }, { ticker: 'B', buyValue: '1500000' }], []).ticker).toBe('B');
  });

  test('prompt still works with no notable buys', () => {
    const prompt = buildWeeklyDeepDivePrompt(picks, null, []);
    expect(prompt).toContain('$COHR (PAGLIUCA STEPHEN G, $15.2M)');
    expect(prompt).not.toContain('Also notable');
  });
});
