/**
 * Wiring check for api/send-weekly.js: the handler must dedupe notable buys,
 * drop ones that are already featured picks, and hand the cleaned list to the
 * AI intro. See tests/weekly-notable-dedupe.test.js for the Nov 28 incident.
 */

const today = new Date().toISOString().slice(0, 10);
const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);

const mockData = new Map();
const mockIndexes = { 'picks:index': [], 'notable:index': [] };
const mockRedis = {
  zrange: jest.fn(async (key) => mockIndexes[key] || []),
  get: jest.fn(async (k) => mockData.get(k) ?? null),
};
const mockDeepDive = jest.fn(async () => 'intro');

jest.mock('../lib/redis', () => ({
  getRedis: () => mockRedis,
  getRedisOrNoop: () => mockRedis,
}));
jest.mock('../lib/performance-tracker', () => ({
  generateScorecard: async () => null,
  formatScorecardForWeekly: () => '',
}));
jest.mock('../lib/ai-content', () => ({
  generateWeeklyDeepDive: (...args) => mockDeepDive(...args),
}));

const handler = require('../api/send-weekly');

function notable(date, overrides = {}) {
  const r = {
    ticker: 'COHR', issuerName: 'COHERENT CORP.', ownerName: 'PAGLIUCA STEPHEN G',
    ownerCik: '0001000001', isDirector: true, buyValue: 34_700_000, buyShares: 150_000,
    accessionNumber: 'acc-cohr', date, ...overrides,
  };
  r.key = `notable:filing:${date}:${r.ticker}:${r.ownerCik}`;
  return r;
}

test('weekly handler sends each notable buy once and passes them to the intro', async () => {
  const pick = {
    id: 'pick:TEAM', ticker: 'TEAM', companyName: 'Atlassian Corp', ownerName: 'Cannon-Brookes Michael',
    ownerCik: '0001000003', officerTitle: 'CEO', score: 110, signals: [], buyValue: 1_800_000,
    buyShares: 9_000, entryDate: today,
  };
  mockData.set(pick.id, pick);
  mockIndexes['picks:index'] = [pick.id];

  const rows = [
    notable(yesterday),
    notable(today),
    notable(yesterday, { ticker: 'TEAM', ownerName: 'Cannon-Brookes Michael', ownerCik: '0001000003', buyValue: 1_800_000, buyShares: 9_000, accessionNumber: 'acc-team' }),
  ];
  for (const r of rows) mockData.set(r.key, JSON.stringify(r));
  mockIndexes['notable:index'] = rows.map(r => r.key);

  let body;
  const res = { status: () => ({ json: (b) => { body = b; } }) };
  await handler({ query: { dry: 'true' } }, res);

  const passed = mockDeepDive.mock.calls[0][2];
  expect(passed.map(n => n.ticker)).toEqual(['COHR']);
  const section = body.html.split('Also Worth Noting This Week')[1];
  expect(section.match(/\$34\.7M/g)).toHaveLength(1);
  expect(section).not.toContain('$TEAM');
});
