/**
 * Tests for wrong buy-in (entry) price handling:
 *  - lib/entry-fixes.js: the table of stored picks with a wrong entry price
 *  - lib/performance-tracker.js: corrections on read, on the daily update,
 *    on CEO profiles, and the entry check for new picks
 *
 * Uses the real lib/pick-filters.js (performance-tracker.test.js mocks it).
 */

const { ENTRY_FIXES, applyEntryFix, entryFixFor } = require('../lib/entry-fixes');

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

const { getQuote, getPriceAtDate } = require('../lib/price-helper');
const {
  recordNewPicks,
  updateAllReturns,
  generateScorecard,
  getCeoProfile,
  getReconciledCeoProfiles,
  reconcileCeoProfile,
} = require('../lib/performance-tracker');

function pipelineSetCalls() {
  return mockKv.pipeline.mock.results.flatMap(r => r.value.set.mock.calls);
}

// AUGO as stored: insider price $19.11, market $56.58 the day before the pick
const augoId = 'pick:AUGO:2026-06-12:0001234';
const augoPick = () => ({
  id: augoId,
  ticker: 'AUGO',
  ownerCik: '0001234',
  entryDate: '2026-06-12',
  entryPrice: 19.11,
  currentPrice: 84.53,
  currentReturn: 342.33,
  return30d: 10,
  return60d: 200,
  return90d: 342.33,
  priceDate: '2026-12-10',
  lastUpdated: '2026-12-11T11:09:00Z',
});

let nowSpy;
beforeEach(() => {
  jest.clearAllMocks();
  mockKv.get.mockResolvedValue(null);
  mockKv.zrange.mockResolvedValue([]);
  mockKv.mget.mockResolvedValue([]);
  mockKv.smembers.mockResolvedValue([]);
  getQuote.mockResolvedValue(null);
  getPriceAtDate.mockResolvedValue(null);
  nowSpy = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-14T11:08:00Z'));
});
afterEach(() => nowSpy.mockRestore());

// ═══════════════════════════════════════
//  The table
// ═══════════════════════════════════════

describe('ENTRY_FIXES table', () => {
  test('every row has a positive price, a basis and a well-formed key', () => {
    for (const [key, fix] of Object.entries(ENTRY_FIXES)) {
      expect(key).toMatch(/^[A-Z.]+:\d{4}-\d{2}-\d{2}$/);
      expect(fix.price).toBeGreaterThan(0);
      expect(fix.basis).toMatch(/^\d{4}-\d{2}-\d{2} close$/);
      // The basis is the close before the pick date
      expect(fix.basis.slice(0, 10) < key.split(':')[1]).toBe(true);
    }
  });

  test('every corrected price is more than 25% away from the stored one', () => {
    for (const fix of Object.values(ENTRY_FIXES)) {
      if (fix.was === null) continue;
      const r = fix.was / fix.price;
      expect(r < 0.75 || r > 1 / 0.75).toBe(true);
    }
  });

  test('lookup is by ticker and entry date', () => {
    expect(entryFixFor('augo', '2026-06-12').price).toBe(56.58);
    expect(entryFixFor('AUGO', '2026-06-13')).toBe(null);
    expect(entryFixFor('OKTA', '2026-04-21')).toBe(null);
  });
});

// ═══════════════════════════════════════
//  applyEntryFix
// ═══════════════════════════════════════

describe('applyEntryFix', () => {
  test('restates AUGO from its current price and keeps the filing price for audit', () => {
    const { pick, applied } = applyEntryFix(augoPick());
    expect(applied).toBe(true);
    expect(pick.entryPrice).toBe(56.58);
    expect(pick.entryPriceFiling).toBe(19.11);
    expect(pick.entryPriceSource).toBe('corrected_prior_close');
    expect(pick.entryPriceFix).toEqual({ was: 19.11, price: 56.58, basis: '2026-06-11 close' });
    expect(pick.currentReturn).toBeCloseTo(((84.53 - 56.58) / 56.58) * 100, 2);
  });

  test('restates milestones against the new entry', () => {
    const { pick } = applyEntryFix(augoPick());
    // 30-day price was 19.11 * 1.10 = 21.02 → about -62.8% from 56.58
    expect(pick.return30d).toBeCloseTo((19.11 * 1.1 / 56.58 - 1) * 100, 1);
    expect(pick.return90d).toBeCloseTo((19.11 * 4.4233 / 56.58 - 1) * 100, 1);
  });

  test('without a current price, the current return is rescaled', () => {
    const p = augoPick();
    delete p.currentPrice;
    const { pick } = applyEntryFix(p);
    expect(pick.currentReturn).toBeCloseTo(((19.11 * 4.4233) / 56.58 - 1) * 100, 1);
  });

  test('is applied once', () => {
    const once = applyEntryFix(augoPick()).pick;
    const twice = applyEntryFix(once);
    expect(twice.applied).toBe(false);
    expect(twice.pick).toBe(once);
  });

  test('leaves a pick alone when its stored price no longer matches', () => {
    const p = { ...augoPick(), entryPrice: 50 };
    const { pick, applied } = applyEntryFix(p);
    expect(applied).toBe(false);
    expect(pick).toBe(p);
  });

  test('keeps a split adjustment already on the pick', () => {
    // Hypothetical: AUGO had a 1-for-2 reverse split after entry
    const p = { ...augoPick(), entryPriceRaw: 19.11, entryPrice: 38.22, splitsApplied: [{ date: '2026-09-01', from: 2, to: 1 }] };
    const { pick } = applyEntryFix(p);
    expect(pick.entryPriceRaw).toBe(56.58);
    expect(pick.entryPrice).toBeCloseTo(113.16, 6);
    expect(pick.entryPriceFiling).toBe(19.11);
  });

  test('fills in a pick stored with no entry price (LIF)', () => {
    const p = { ticker: 'LIF', entryDate: '2026-12-11', entryPrice: null, currentReturn: null };
    const { pick, applied } = applyEntryFix(p);
    expect(applied).toBe(true);
    expect(pick.entryPrice).toBe(38.77);
    expect(pick.entryPriceFiling).toBe(null);
    expect(pick.currentReturn).toBe(null);
  });

  test('a no-price row does not touch a pick that has a price', () => {
    const p = { ticker: 'LIF', entryDate: '2026-12-11', entryPrice: 38.5 };
    expect(applyEntryFix(p).applied).toBe(false);
  });

  test('ignores picks not in the table and null input', () => {
    const p = { ticker: 'OKTA', entryDate: '2026-04-21', entryPrice: 72.04, currentReturn: 172.46 };
    expect(applyEntryFix(p).pick).toBe(p);
    expect(applyEntryFix(null).pick).toBe(null);
  });
});

// ═══════════════════════════════════════
//  Scorecard on read
// ═══════════════════════════════════════

describe('generateScorecard', () => {
  test('AUGO is corrected before the daily update re-saves it', async () => {
    const okta = { ticker: 'OKTA', entryDate: '2026-04-21', entryPrice: 72.04, currentPrice: 196.28, currentReturn: 172.46, return30d: null, return60d: null, return90d: null };
    mockKv.zrange.mockResolvedValue([augoId, 'pick:OKTA:2026-04-21:1']);
    mockKv.mget.mockResolvedValue([augoPick(), okta]);

    const sc = await generateScorecard();
    expect(sc.bestPick.ticker).toBe('OKTA');
    const augoReturn = ((84.53 - 56.58) / 56.58) * 100;
    expect(sc.avgReturn).toBeCloseTo((augoReturn + 172.46) / 2, 1);
  });
});

// ═══════════════════════════════════════
//  Daily update
// ═══════════════════════════════════════

describe('updateAllReturns', () => {
  test('saves the corrected entry and return, and syncs the CEO profile', async () => {
    mockKv.zrange.mockResolvedValue([augoId]);
    const profile = {
      ownerCik: '0001234',
      picks: [{ id: 'AUGO:2026-06-12', ticker: 'AUGO', entryDate: '2026-06-12', entryPrice: 19.11, currentReturn: 342.33, return30d: 10, return90d: 342.33 }],
    };
    mockKv.get.mockImplementation(async key => {
      if (key === augoId) return augoPick();
      if (key === 'ceo:0001234') return JSON.parse(JSON.stringify(profile));
      return null;
    });
    getQuote.mockResolvedValue({ price: 69.12 });

    expect(await updateAllReturns()).toBe(1);
    const saved = pipelineSetCalls().find(c => c[0] === augoId)[1];
    expect(saved.entryPrice).toBe(56.58);
    expect(saved.entryPriceFiling).toBe(19.11);
    expect(saved.currentReturn).toBeCloseTo(((69.12 - 56.58) / 56.58) * 100, 2);

    const ceoWrite = mockKv.set.mock.calls.find(c => c[0] === 'ceo:0001234');
    expect(ceoWrite).toBeDefined();
    const ceoPick = ceoWrite[1].picks[0];
    expect(ceoPick.entryPrice).toBe(56.58);
    expect(ceoPick.currentReturn).toBeCloseTo(saved.currentReturn, 2);
    expect(ceoPick.return90d).toBeCloseTo(saved.return90d, 2);
  });

  test('saves the correction even when the quote fails that day', async () => {
    mockKv.zrange.mockResolvedValue([augoId]);
    mockKv.get.mockImplementation(async key => (key === augoId ? augoPick() : null));
    getQuote.mockResolvedValue(null);

    await updateAllReturns();
    const saved = pipelineSetCalls().find(c => c[0] === augoId)[1];
    expect(saved.entryPrice).toBe(56.58);
    expect(saved.currentPrice).toBe(84.53); // no fresh price, so left as it was
  });

  test('LIF, stored with no entry price, starts scoring', async () => {
    const lifId = 'pick:LIF:2026-12-11:0005555';
    mockKv.zrange.mockResolvedValue([lifId]);
    mockKv.get.mockImplementation(async key => (key === lifId ? {
      ticker: 'LIF', entryDate: '2026-12-11', entryPrice: null, currentPrice: null, currentReturn: null,
      return30d: null, return60d: null, return90d: null, lastUpdated: null,
    } : null));
    getQuote.mockResolvedValue({ price: 37.01 });

    expect(await updateAllReturns()).toBe(1);
    const saved = pipelineSetCalls().find(c => c[0] === lifId)[1];
    expect(saved.entryPrice).toBe(38.77);
    expect(saved.currentReturn).toBeCloseTo(((37.01 - 38.77) / 38.77) * 100, 2);
  });

  const unverified = (ticker, entryPrice, extra = {}) => ({
    ticker, entryDate: '2026-12-11', entryPrice, entryPriceSource: entryPrice ? 'filing_unverified' : 'missing',
    currentPrice: null, currentReturn: null, return30d: null, return60d: null, return90d: null, ...extra,
  });

  test('a recent unverified entry far from the close before the pick is replaced by that close', async () => {
    const id = 'pick:NEWX:2026-12-11:1';
    mockKv.zrange.mockResolvedValue([id]);
    mockKv.get.mockImplementation(async key => (key === id ? unverified('NEWX', 2.5) : null));
    getPriceAtDate.mockResolvedValue({ date: '2026-12-10', close: 9 });
    getQuote.mockResolvedValue({ price: 10 });

    await updateAllReturns();
    expect(getPriceAtDate).toHaveBeenCalledWith('NEWX', '2026-12-10');
    const saved = pipelineSetCalls().find(c => c[0] === id)[1];
    expect(saved.entryPrice).toBe(9);
    expect(saved.entryPriceFiling).toBe(2.5);
    expect(saved.entryPriceSource).toBe('market_prior_close');
    expect(saved.entryPriceAsOf).toBeUndefined();
    expect(saved.currentReturn).toBeCloseTo(11.11, 2);
  });

  test('a filing price near the close before the pick is kept even if the stock moved since', async () => {
    const id = 'pick:NEWY:2026-12-11:1';
    mockKv.zrange.mockResolvedValue([id]);
    mockKv.get.mockImplementation(async key => (key === id ? unverified('NEWY', 9.5) : null));
    getPriceAtDate.mockResolvedValue({ date: '2026-12-10', close: 10 });
    getQuote.mockResolvedValue({ price: 16 }); // +60% after the issue: a real move

    await updateAllReturns();
    const saved = pipelineSetCalls().find(c => c[0] === id)[1];
    expect(saved.entryPrice).toBe(9.5);
    expect(saved.entryPriceSource).toBe('filing_verified');
  });

  test('without the close before the pick, an unverified filing price is left for the next run', async () => {
    const id = 'pick:NEWW:2026-12-11:1';
    mockKv.zrange.mockResolvedValue([id]);
    mockKv.get.mockImplementation(async key => (key === id ? unverified('NEWW', 2.5) : null));
    getQuote.mockResolvedValue({ price: 10 });

    await updateAllReturns();
    const saved = pipelineSetCalls().find(c => c[0] === id)[1];
    expect(saved.entryPrice).toBe(2.5);
    expect(saved.entryPriceSource).toBe('filing_unverified');
  });

  test('a pick with no entry and no close falls back to today\'s quote, and a split before it is not applied again', async () => {
    const id = 'pick:LAB:2026-11-26:1';
    mockKv.zrange.mockResolvedValue([id]);
    mockKv.get.mockImplementation(async key => (key === id ? { ...unverified('LAB', null), entryDate: '2026-11-26' } : null));
    // Dec 1 run: quote is Nov 30's close, after LAB's 1-for-35 split on Nov 30
    nowSpy.mockReturnValue(Date.parse('2026-12-01T11:08:00Z'));
    getQuote.mockResolvedValue({ price: 3.5, timestamp: Date.parse('2026-11-30T20:00:00Z') / 1000 });

    await updateAllReturns();
    const saved = pipelineSetCalls().find(c => c[0] === id)[1];
    expect(saved.entryPrice).toBe(3.5);
    expect(saved.entryPriceSource).toBe('market_first_update');
    expect(saved.entryPriceAsOf).toBe('2026-11-30');
    expect(saved.splitsApplied).toBeUndefined();

    // Read time: the known split must not be applied on top
    mockKv.zrange.mockResolvedValue([id]);
    mockKv.mget.mockResolvedValue([{ ...saved, currentPrice: 3.6, currentReturn: 2.86, priceDate: '2026-12-01' }]);
    const sc = await generateScorecard();
    expect(sc.bestPick.returnPct).toBeCloseTo(2.86, 2);
  });

  test('an old pick without a source is not re-checked against today\'s price', async () => {
    const id = 'pick:OLDZ:2026-06-01:1';
    mockKv.zrange.mockResolvedValue([id]);
    mockKv.get.mockImplementation(async key => (key === id ? {
      ticker: 'OLDZ', entryDate: '2026-06-01', entryPrice: 5, currentPrice: 12, currentReturn: 140,
      return30d: 10, return60d: 20, return90d: 30,
    } : null));
    getQuote.mockResolvedValue({ price: 15 });

    await updateAllReturns();
    const saved = pipelineSetCalls().find(c => c[0] === id)[1];
    expect(saved.entryPrice).toBe(5);
    expect(saved.currentReturn).toBe(200);
  });

  test('asks for the stalest tickers first', async () => {
    const ids = ['pick:AAA:2026-10-01:1', 'pick:BBB:2026-10-02:1', 'pick:CCC:2026-10-03:1'];
    const rows = {
      [ids[0]]: { ticker: 'AAA', entryDate: '2026-10-01', entryPrice: 10, lastUpdated: '2026-12-11T11:09:00Z' },
      [ids[1]]: { ticker: 'BBB', entryDate: '2026-10-02', entryPrice: 10, lastUpdated: '2026-08-20T11:09:00Z' },
      [ids[2]]: { ticker: 'CCC', entryDate: '2026-10-03', entryPrice: 10, lastUpdated: null },
    };
    mockKv.zrange.mockResolvedValue(ids);
    mockKv.get.mockImplementation(async key => rows[key] || null);
    getQuote.mockResolvedValue({ price: 11 });

    await updateAllReturns();
    // CCC has never had a price two months on (likely delisted), so it goes last
    expect(getQuote.mock.calls.map(c => c[0])).toEqual(['BBB', 'AAA', 'CCC']);
  });

  test('a new pick waiting for its first price goes first', async () => {
    const ids = ['pick:AAA:2026-10-01:1', 'pick:DDD:2026-12-11:1'];
    const rows = {
      [ids[0]]: { ticker: 'AAA', entryDate: '2026-10-01', entryPrice: 10, lastUpdated: '2026-08-20T11:09:00Z' },
      [ids[1]]: { ticker: 'DDD', entryDate: '2026-12-11', entryPrice: 10, entryPriceSource: 'filing_verified', lastUpdated: null },
    };
    mockKv.zrange.mockResolvedValue(ids);
    mockKv.get.mockImplementation(async key => rows[key] || null);
    getQuote.mockResolvedValue({ price: 11 });

    await updateAllReturns();
    expect(getQuote.mock.calls.map(c => c[0])).toEqual(['DDD', 'AAA']);
  });
});

// ═══════════════════════════════════════
//  New picks
// ═══════════════════════════════════════

describe('recordNewPicks', () => {
  const filing = (price) => ({
    ticker: 'NEWZ', issuerName: 'New Z', ownerName: 'A B', ownerCik: '42', officerTitle: 'CEO',
    score: 70, tier: 'top_pick', signals: [],
    summary: { buyCount: 1, totalBuyValue: 100000, totalBuyShares: 1000 },
    transactions: [{ isOpenMarketBuy: true, shares: 1000, pricePerShare: price, totalValue: 1000 * price }],
  });

  function savedPick() {
    const call = pipelineSetCalls().find(c => String(c[0]).startsWith('pick:NEWZ:'));
    return call && call[1];
  }

  test('a price far from the market is replaced by the market price, not dropped', async () => {
    getQuote.mockResolvedValue({ price: 38.77 });
    await recordNewPicks([filing(2.53)]);
    const p = savedPick();
    expect(p.entryPrice).toBe(38.77);
    expect(p.entryPriceSource).toBe('market_at_pick');
    expect(p.entryPriceFiling).toBe(2.53);
  });

  test('a price near the market is kept', async () => {
    getQuote.mockResolvedValue({ price: 40 });
    await recordNewPicks([filing(38)]);
    const p = savedPick();
    expect(p.entryPrice).toBe(38);
    expect(p.entryPriceSource).toBe('filing_verified');
  });

  test('without a quote the filing price is stored as unverified', async () => {
    getQuote.mockResolvedValue(null);
    await recordNewPicks([filing(38)]);
    const p = savedPick();
    expect(p.entryPrice).toBe(38);
    expect(p.entryPriceSource).toBe('filing_unverified');
  });
});

// ═══════════════════════════════════════
//  CEO profiles
// ═══════════════════════════════════════

describe('CEO profiles', () => {
  const profile = () => ({
    ownerCik: '0001234',
    ownerName: 'X',
    totalPicks: 2,
    wins: 2,
    losses: 0,
    winRate: 100,
    avgReturn: 0,
    picks: [
      { id: 'AUGO:2026-06-12', ticker: 'AUGO', entryDate: '2026-06-12', entryPrice: 19.11, currentReturn: 342.33, return30d: 10, return90d: 342.33 },
      { id: 'LAB:2026-11-24', ticker: 'LAB', entryDate: '2026-11-24', entryPrice: 0.61, currentReturn: 3690.16, return30d: null, return90d: null },
    ],
  });

  test('reconcileCeoProfile takes the pick records\' numbers and recomputes the stats', () => {
    const records = new Map([
      ['pick:LAB:2026-11-24:0001234', { ticker: 'LAB', entryPrice: 21.35, currentReturn: -5, return30d: null, return90d: null }],
    ]);
    const out = reconcileCeoProfile(profile(), records);
    const lab = out.picks.find(p => p.ticker === 'LAB');
    expect(lab.entryPrice).toBe(21.35);
    expect(lab.currentReturn).toBe(-5);
    // No AUGO record: the table's fix is applied to the profile's own copy
    const augo = out.picks.find(p => p.ticker === 'AUGO');
    expect(augo.entryPrice).toBe(56.58);
    expect(augo.currentReturn).toBeCloseTo((19.11 * 4.4233 / 56.58 - 1) * 100, 1);
    expect(out.wins).toBe(1);
    expect(out.losses).toBe(1);
    expect(out.winRate).toBe(50);
    expect(out.avgReturn).toBeCloseTo((augo.currentReturn - 5) / 2, 1);
  });

  test('getReconciledCeoProfiles reads the pick records and applies split and entry fixes', async () => {
    const labId = 'pick:LAB:2026-11-24:0001234';
    mockKv.smembers.mockResolvedValue(['0001234']);
    mockKv.zrange.mockResolvedValue([augoId, labId]);
    mockKv.mget.mockImplementation(async (...keys) => {
      if (keys[0] === 'ceo:0001234') return [profile()];
      return [
        augoPick(),
        // LAB as stored before the split was saved: 1-for-35 on Nov 30
        { ticker: 'LAB', entryDate: '2026-11-24', entryPrice: 0.61, currentPrice: 23.12, currentReturn: 3690.16, priceDate: '2026-12-10', return30d: null, return60d: null, return90d: null },
      ];
    });

    const [out] = await getReconciledCeoProfiles();
    const lab = out.picks.find(p => p.ticker === 'LAB');
    expect(lab.entryPrice).toBeCloseTo(21.35, 6);
    expect(lab.currentReturn).toBeCloseTo(8.29, 2);
    const augo = out.picks.find(p => p.ticker === 'AUGO');
    expect(augo.entryPrice).toBe(56.58);
    expect(augo.currentReturn).toBeCloseTo(((84.53 - 56.58) / 56.58) * 100, 2);
  });

  test('getCeoProfile applies the entry fixes on read', async () => {
    mockKv.get.mockImplementation(async key => (key === 'ceo:0001234' ? profile() : null));
    const out = await getCeoProfile('0001234');
    expect(out.picks.find(p => p.ticker === 'AUGO').entryPrice).toBe(56.58);
  });
});
