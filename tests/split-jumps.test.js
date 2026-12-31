/**
 * Tests for missed stock splits: BFRG's 1-for-10 (Nov 30) and the guard that
 * keeps an unexplained split-sized jump out of the scorecard's best/worst pick.
 */

// ── Mock Redis client ──

const mockKv = {
  get: jest.fn().mockResolvedValue(null),
  set: jest.fn().mockResolvedValue(null),
  mget: jest.fn().mockResolvedValue([]),
  zadd: jest.fn().mockResolvedValue(null),
  zrange: jest.fn().mockResolvedValue([]),
  sadd: jest.fn().mockResolvedValue(null),
  smembers: jest.fn().mockResolvedValue([]),
  pipeline: jest.fn(() => ({
    set: jest.fn(),
    zadd: jest.fn(),
    sadd: jest.fn(),
    exec: jest.fn().mockResolvedValue([]),
  })),
};

jest.mock('@upstash/redis', () => ({
  Redis: jest.fn().mockImplementation(() => mockKv),
}));
process.env.UPSTASH_REDIS_REST_URL = 'https://fake.upstash.io';
process.env.UPSTASH_REDIS_REST_TOKEN = 'fake-token';

jest.mock('../lib/price-helper', () => ({
  getQuote: jest.fn().mockResolvedValue(null),
  getSplits: jest.fn().mockResolvedValue({ splits: [], source: 'none' }),
  getPriceAtDate: jest.fn().mockResolvedValue(null),
}));

jest.mock('../lib/signal-scorer', () => ({
  formatValue: jest.fn(v => `${v}`),
}));


const { getQuote, getSplits } = require('../lib/price-helper');
const {
  updateAllReturns,
  generateScorecard,
  getReconciledCeoProfiles,
  tickersWithUnexplainedJumps,
} = require('../lib/performance-tracker');
const { hasUnexplainedJump, jumpDateOf, correctStoredPick, addDays } = require('../lib/splits');

function pipelineSetCalls() {
  return mockKv.pipeline.mock.results.flatMap(r => r.value.set.mock.calls);
}

const today = new Date().toISOString().slice(0, 10);

beforeEach(() => {
  jest.clearAllMocks();
  mockKv.get.mockResolvedValue(null);
  mockKv.zrange.mockResolvedValue([]);
  mockKv.mget.mockResolvedValue([]);
  mockKv.smembers.mockResolvedValue([]);
  getQuote.mockResolvedValue(null);
  getSplits.mockResolvedValue({ splits: [], source: 'none' });
});

// BFRG as stored on Dec 19: CFO bought at $0.5285 on Sep 23; 1-for-10
// reverse split Nov 30; quote $2.02 (scorecard showed +282.21%).
const bfrgId = 'pick:BFRG:2026-09-23:0001999';
const bfrgPick = () => ({
  id: bfrgId, ticker: 'BFRG', entryDate: '2026-09-23', entryPrice: 0.5285, ownerCik: '0001999',
  currentPrice: 2.02, currentReturn: 282.21, return30d: -10.09, return30dAt: '2026-10-23',
  return60d: null, return90d: null, priceDate: '2026-12-18', lastUpdated: '2026-12-18T11:05:00Z',
});

describe('BFRG 1-for-10 reverse split', () => {
  test('is restated on read: entry $5.285, return about -61.8%', () => {
    const out = correctStoredPick(bfrgPick());
    expect(out.entryPrice).toBeCloseTo(5.285, 6);
    expect(out.entryPriceRaw).toBe(0.5285);
    expect(out.currentReturn).toBeCloseTo(((2.02 - 5.285) / 5.285) * 100, 2);
    expect(out.return30d).toBe(-10.09); // measured before the split
  });

  test('scorecard uses the restated return (best pick is OKTA, BFRG is worst)', async () => {
    const other = { ticker: 'OKTA', entryDate: '2026-04-21', entryPrice: 72.04, currentPrice: 196.28, currentReturn: 172.46, return30d: null, return60d: null, return90d: null };
    mockKv.zrange.mockResolvedValue([bfrgId, 'pick:OKTA:2026-04-21:1']);
    mockKv.mget.mockImplementation(async (...keys) =>
      keys[0].startsWith('meta:') ? keys.map(() => null) : [bfrgPick(), other]);
    const sc = await generateScorecard();
    expect(sc.bestPick.ticker).toBe('OKTA');
    expect(sc.worstPick.ticker).toBe('BFRG');
    expect(sc.worstPick.returnPct).toBeCloseTo(-61.78, 1);
  });

  test('CEO profile row is restated too', async () => {
    const profile = {
      ownerCik: '0001999', ownerName: 'Test CFO', totalPicks: 1,
      picks: [{ id: 'BFRG:2026-09-23', ticker: 'BFRG', entryDate: '2026-09-23', entryPrice: 0.5285, currentReturn: 282.21, return30d: -10.09, return90d: null }],
    };
    mockKv.smembers.mockResolvedValue(['0001999']);
    mockKv.zrange.mockResolvedValue([bfrgId]);
    mockKv.get.mockImplementation(async key => (key === 'ceo:0001999' ? profile : null));
    mockKv.mget.mockImplementation(async (...keys) =>
      keys[0].startsWith('ceo:') ? [profile] : [bfrgPick()]);
    const profiles = await getReconciledCeoProfiles();
    const row = profiles.flatMap(p => p.picks).find(p => p.ticker === 'BFRG');
    expect(row.entryPrice).toBeCloseTo(5.285, 6);
    expect(row.currentReturn).toBeLessThan(-60);
  });
});

describe('NXTC 1-for-3 reverse split (Avere merger)', () => {
  // As stored on Dec 23: insider bought at $4.93 on Aug 4; quote $28.00
  // (scorecard showed +467.95% and named NXTC best pick)
  const nxtc = () => ({
    ticker: 'NXTC', entryDate: '2026-08-04', entryPrice: 4.93, ownerCik: '0007777',
    currentPrice: 28, currentReturn: 467.95, return30d: 42.39, return30dAt: '2026-09-03',
    return60d: null, return90d: 42.39, return90dAt: '2026-11-02', priceDate: '2026-12-18', lastUpdated: '2026-12-21T11:05:00Z',
  });

  test('is restated on read: entry $14.79, return about +89%', () => {
    const out = correctStoredPick(nxtc());
    expect(out.entryPrice).toBeCloseTo(14.79, 6);
    expect(out.currentReturn).toBeCloseTo(((28 - 14.79) / 14.79) * 100, 2);
    expect(out.return30d).toBe(42.39); // measured before the split
    expect(out.return90d).toBe(42.39);
  });

  test('a quote from before the ex-date is left alone', () => {
    const out = correctStoredPick({ ...nxtc(), currentPrice: 7.02, currentReturn: 42.39, priceDate: '2026-12-11' });
    expect(out.entryPrice).toBe(4.93);
    expect(out.currentReturn).toBe(42.39);
  });
});

describe('FLD 1-for-25 reverse split', () => {
  // As stored on Dec 31: director bought at $0.55 on Sep 14; quote $14.95
  // (scorecard showed +2,618% and lifted the average from about -4.5% to +2.7%)
  const fld = () => ({
    ticker: 'FLD', entryDate: '2026-09-14', entryPrice: 0.55, ownerCik: '0008888',
    currentPrice: 14.95, currentReturn: 2618.18, return30d: null, return60d: null, return90d: null,
    priceDate: '2026-12-29', lastUpdated: '2026-12-30T11:05:00Z',
  });

  test('is restated on read: entry $13.75, return about +8.7%', () => {
    const out = correctStoredPick(fld());
    expect(out.entryPrice).toBeCloseTo(13.75, 6);
    expect(out.currentReturn).toBeCloseTo(((14.95 - 13.75) / 13.75) * 100, 2);
  });

  test('a quote from before the ex-date is left alone', () => {
    const out = correctStoredPick({ ...fld(), currentPrice: 0.265, currentReturn: -51.82, priceDate: '2026-12-18' });
    expect(out.entryPrice).toBe(0.55);
  });
});

describe('unexplained split-sized jumps', () => {
  test('jumpDateOf reads jumpAt, or recheckUntil - 5 for older entries', () => {
    expect(jumpDateOf({ jumpAt: '2026-12-15' })).toBe('2026-12-15');
    expect(jumpDateOf({ recheckUntil: '2026-12-20' })).toBe('2026-12-15');
    expect(jumpDateOf({ splits: [] })).toBeNull();
    expect(jumpDateOf(null)).toBeNull();
  });

  test('a jump with no split behind it is unexplained for 30 days', () => {
    const e = { splits: [], jumpAt: '2026-12-15' };
    expect(hasUnexplainedJump('QQQX', e, '2026-12-19')).toBe(true);
    expect(hasUnexplainedJump('QQQX', e, '2027-01-14')).toBe(true);
    expect(hasUnexplainedJump('QQQX', e, '2027-01-15')).toBe(false);
  });

  test('a cached or known split before the jump explains it', () => {
    expect(hasUnexplainedJump('QQQX', { splits: [{ date: '2026-11-30', from: 10, to: 1 }], jumpAt: '2026-12-15' }, '2026-12-19')).toBe(false);
    // BFRG is in KNOWN_SPLITS
    expect(hasUnexplainedJump('BFRG', { splits: [], recheckUntil: '2026-12-20' }, '2026-12-19')).toBe(false);
    // A split long before the jump doesn't explain it
    expect(hasUnexplainedJump('QQQX', { splits: [{ date: '2026-05-01', from: 10, to: 1 }], jumpAt: '2026-12-15' }, '2026-12-19')).toBe(true);
  });

  test('scorecard keeps a suspect pick in the stats but out of best/worst', async () => {
    const zz = { ticker: 'ZZZ', entryDate: '2026-09-01', entryPrice: 1, currentPrice: 9, currentReturn: 800, return30d: null, return60d: null, return90d: null };
    const ok = { ticker: 'OKTA', entryDate: '2026-04-21', entryPrice: 72.04, currentPrice: 196.28, currentReturn: 172.46, return30d: null, return60d: null, return90d: null };
    const low = { ticker: 'LOW', entryDate: '2026-04-21', entryPrice: 10, currentPrice: 5, currentReturn: -50, return30d: null, return60d: null, return90d: null };
    mockKv.zrange.mockResolvedValue(['a', 'b', 'c']);
    mockKv.mget.mockImplementation(async (...keys) => {
      if (keys[0].startsWith('meta:splits:')) {
        return keys.map(k => (k === 'meta:splits:ZZZ' ? { splits: [], jumpAt: addDays(today, -2), recheckUntil: addDays(today, 3) } : null));
      }
      return [zz, ok, low];
    });
    const sc = await generateScorecard();
    expect(sc.totalPicks).toBe(3);
    expect(sc.bestPick.ticker).toBe('OKTA');
    expect(sc.worstPick.ticker).toBe('LOW');
  });

  test('a failed meta read never breaks the scorecard', async () => {
    const ok = { ticker: 'OKTA', entryDate: '2026-04-21', entryPrice: 72.04, currentPrice: 196.28, currentReturn: 172.46, return30d: null, return60d: null, return90d: null };
    mockKv.zrange.mockResolvedValue(['b']);
    mockKv.mget.mockImplementation(async (...keys) => {
      if (keys[0].startsWith('meta:splits:')) throw new Error('redis down');
      return [ok];
    });
    const sc = await generateScorecard();
    expect(sc.bestPick.ticker).toBe('OKTA');
    expect(await tickersWithUnexplainedJumps([], today)).toEqual(new Set());
  });

  test('the daily update records jumpAt and keeps it on rechecks', async () => {
    const id = 'pick:YYY:2026-10-01:000124';
    const base = {
      ticker: 'YYY', entryPrice: 5, entryDate: '2026-10-01', currentPrice: 5,
      currentReturn: 0, return30d: null, return60d: null, return90d: null, lastUpdated: '2026-12-08T11:00:00Z',
    };
    mockKv.zrange.mockResolvedValue([id]);
    mockKv.get.mockImplementation(async key => (key === id ? base : null));
    getQuote.mockResolvedValue({ price: 50 });
    getSplits.mockResolvedValueOnce({ splits: [], source: 'alphavantage' }); // answered, nothing listed

    await updateAllReturns();
    const first = mockKv.set.mock.calls.find(c => c[0] === 'meta:splits:YYY')[1];
    expect(first.jumpAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(first.recheckUntil).toBeDefined();

    jest.clearAllMocks();
    mockKv.zrange.mockResolvedValue([id]);
    mockKv.get.mockImplementation(async key => (key === id ? { ...base, currentPrice: 50 } : null));
    const earlier = addDays(first.jumpAt, -3);
    mockKv.mget.mockResolvedValue([{ ...first, jumpAt: earlier }]);
    getQuote.mockResolvedValue({ price: 50 });
    getSplits.mockResolvedValueOnce({ splits: [], source: 'alphavantage' });

    await updateAllReturns();
    const second = mockKv.set.mock.calls.find(c => c[0] === 'meta:splits:YYY')[1];
    expect(second.jumpAt).toBe(earlier); // kept, not reset to today
    expect(second.jumpRatio).toBe(10);
  });

  test('a split found on the jump day is stored with the jump and explains it', async () => {
    const id = 'pick:XXX:2026-10-01:000125';
    mockKv.zrange.mockResolvedValue([id]);
    mockKv.get.mockImplementation(async key => (key === id ? {
      ticker: 'XXX', entryPrice: 1, entryDate: '2026-10-01', currentPrice: 1,
      currentReturn: 0, return30d: null, return60d: null, return90d: null, lastUpdated: '2026-12-08T11:00:00Z',
    } : null));
    getQuote.mockResolvedValue({ price: 10 });
    getSplits.mockResolvedValueOnce({ splits: [{ date: addDays(today, -1), from: 10, to: 1 }], source: 'finnhub' });

    await updateAllReturns();
    const meta = mockKv.set.mock.calls.find(c => c[0] === 'meta:splits:XXX')[1];
    expect(meta.jumpAt).toBe(today);
    expect(meta.recheckUntil).toBeUndefined();
    expect(hasUnexplainedJump('XXX', meta, today)).toBe(false);
  });

  test('a real move smaller than 1.9x stays in the headline', () => {
    expect(hasUnexplainedJump('QQQX', { splits: [], jumpAt: '2026-12-15', jumpRatio: 1.6 }, '2026-12-19')).toBe(false);
    expect(hasUnexplainedJump('QQQX', { splits: [], jumpAt: '2026-12-15', jumpRatio: 0.7 }, '2026-12-19')).toBe(false);
    expect(hasUnexplainedJump('QQQX', { splits: [], jumpAt: '2026-12-15', jumpRatio: 4.2 }, '2026-12-19')).toBe(true);
    expect(hasUnexplainedJump('QQQX', { splits: [], jumpAt: '2026-12-15', jumpRatio: 0.3 }, '2026-12-19')).toBe(true);
  });

  test('a malformed cached date is ignored, and other tickers are still checked', async () => {
    expect(jumpDateOf({ recheckUntil: '2026-13-45' })).toBeNull();
    mockKv.mget.mockResolvedValue([
      { splits: [], recheckUntil: '2026-13-45' },
      { splits: [], jumpAt: addDays(today, -1) },
    ]);
    const s = await tickersWithUnexplainedJumps([{ ticker: 'BAD' }, { ticker: 'SUS' }], today);
    expect([...s]).toEqual(['SUS']);
  });
});
