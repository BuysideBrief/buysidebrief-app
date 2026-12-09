/**
 * Split adjustment tests (lib/splits.js) — pure functions, no mocks.
 */

const {
  applySplits,
  correctStoredPick,
  looksLikeSplitJump,
  mergeSplits,
  normalizeFinnhubSplits,
  normalizeAlphaVantageSplits,
  KNOWN_SPLITS,
} = require('../lib/splits');

function lab(overrides = {}) {
  // Shape of the real LAB row behind the Dec 5 weekly: picked 2026-11-24 at
  // $0.61 pre-split, quoted after the 1-for-35 reverse split at ~$23.12.
  return {
    ticker: 'LAB',
    entryDate: '2026-11-24',
    entryPrice: 0.61,
    currentPrice: 23.12,
    currentReturn: 3690.16,
    return30d: null,
    return60d: null,
    return90d: null,
    lastUpdated: '2026-12-08T11:05:00.000Z',
    ...overrides,
  };
}

describe('applySplits', () => {
  test('1-for-35 reverse split restates entry price and return', () => {
    const { pick, applied } = applySplits(lab(), [{ date: '2026-11-30', from: 35, to: 1 }], '2026-12-09');
    expect(applied).toHaveLength(1);
    expect(pick.entryPriceRaw).toBe(0.61);
    expect(pick.entryPrice).toBeCloseTo(21.35, 6);
    expect(pick.currentReturn).toBeCloseTo(8.29, 2);
    expect(pick.splitsApplied).toEqual([{ date: '2026-11-30', from: 35, to: 1 }]);
  });

  test('2-for-1 forward split halves the entry price', () => {
    const p = { ticker: 'X', entryDate: '2026-05-01', entryPrice: 100, currentPrice: 55, currentReturn: -45 };
    const { pick } = applySplits(p, [{ date: '2026-06-01', from: 1, to: 2 }], '2026-12-01');
    expect(pick.entryPrice).toBe(50);
    expect(pick.currentReturn).toBe(10);
  });

  test('is idempotent: a split already applied is not applied twice', () => {
    const splits = [{ date: '2026-11-30', from: 35, to: 1 }];
    const once = applySplits(lab(), splits, '2026-12-09').pick;
    const twice = applySplits(once, splits, '2026-12-10');
    expect(twice.applied).toHaveLength(0);
    expect(twice.pick.entryPrice).toBe(once.entryPrice);
    expect(twice.pick.entryPriceRaw).toBe(0.61);
  });

  test('ignores splits on or before the entry date and after asOfDate', () => {
    const p = lab();
    expect(applySplits(p, [{ date: '2026-11-24', from: 35, to: 1 }], '2026-12-09').applied).toHaveLength(0);
    expect(applySplits(p, [{ date: '2026-10-01', from: 35, to: 1 }], '2026-12-09').applied).toHaveLength(0);
    expect(applySplits(p, [{ date: '2026-12-15', from: 35, to: 1 }], '2026-12-09').applied).toHaveLength(0);
  });

  test('chains two splits after entry', () => {
    const p = { ticker: 'X', entryDate: '2026-01-02', entryPrice: 1, currentPrice: 40 };
    const { pick } = applySplits(p, [
      { date: '2026-03-01', from: 10, to: 1 },
      { date: '2026-06-01', from: 1, to: 2 },
    ], '2026-12-01');
    expect(pick.entryPrice).toBe(5);
    expect(pick.currentReturn).toBe(700);
  });

  test('corrects a milestone snapshotted after the split, keeps one taken before', () => {
    // Entry Apr 27, 1-for-8 reverse split Aug 24.
    // 30d (≈May 27) and 90d (≈Jul 26) were taken pre-split; a 120d-style
    // snapshot dated after the split must be restated.
    const p = {
      ticker: 'GAME', entryDate: '2026-04-27', entryPrice: 0.76, currentPrice: 1.65,
      return30d: -47.07, return60d: 20, return60dAt: '2026-09-01', return90d: -52.96,
    };
    const { pick } = applySplits(p, [{ date: '2026-08-24', from: 8, to: 1 }], '2026-12-09');
    expect(pick.return30d).toBe(-47.07);
    expect(pick.return90d).toBe(-52.96);
    expect(pick.return60d).toBe(-85); // (1.20 / 8) - 1
    expect(pick.currentReturn).toBeCloseTo(-72.86, 2);
  });

  test('legacy milestone without a date is restated when the split preceded entry+N', () => {
    const p = { ticker: 'X', entryDate: '2026-01-01', entryPrice: 1, currentPrice: 12, return90d: 1000 };
    const { pick } = applySplits(p, [{ date: '2026-02-01', from: 10, to: 1 }], '2026-12-01');
    expect(pick.return90d).toBe(10);
  });

  test('leaves picks without an entry price alone', () => {
    const p = lab({ entryPrice: null });
    expect(applySplits(p, KNOWN_SPLITS.LAB, '2026-12-09')).toEqual({ pick: p, applied: [] });
  });
});

describe('correctStoredPick', () => {
  test('applies the hand-confirmed LAB split up to the last price date', () => {
    const fixed = correctStoredPick(lab());
    expect(fixed.currentReturn).toBeCloseTo(8.29, 2);
  });

  test('does not apply the split to a price observed before it', () => {
    const before = lab({ currentPrice: 0.62, currentReturn: 1.64, lastUpdated: '2026-11-27T11:00:00Z' });
    expect(correctStoredPick(before)).toBe(before);
  });

  test('returns tickers with no known split unchanged', () => {
    const p = { ticker: 'AAPL', entryDate: '2026-01-01', entryPrice: 100, currentPrice: 110, currentReturn: 10 };
    expect(correctStoredPick(p)).toBe(p);
  });
});

describe('looksLikeSplitJump', () => {
  test('flags split-sized moves and ignores ordinary ones', () => {
    expect(looksLikeSplitJump(0.66, 23.12)).toBe(true);
    expect(looksLikeSplitJump(100, 50)).toBe(true);
    expect(looksLikeSplitJump(100, 112)).toBe(false);
    expect(looksLikeSplitJump(null, 10)).toBe(false);
  });
});

describe('provider normalizers', () => {
  test('Finnhub rows', () => {
    expect(normalizeFinnhubSplits([{ symbol: 'LAB', date: '2026-11-30', fromFactor: 35, toFactor: 1 }]))
      .toEqual([{ date: '2026-11-30', from: 35, to: 1 }]);
    expect(normalizeFinnhubSplits({ error: 'You don\'t have access to this resource.' })).toEqual([]);
  });

  test('Alpha Vantage rounds reverse factors back to a whole ratio', () => {
    expect(normalizeAlphaVantageSplits({ data: [
      { effective_date: '2026-11-30', split_factor: '0.0286' },
      { effective_date: '2024-06-10', split_factor: '10.0000' },
    ] })).toEqual([
      { date: '2024-06-10', from: 1, to: 10 },
      { date: '2026-11-30', from: 35, to: 1 },
    ]);
  });

  test('mergeSplits drops invalid rows and duplicates', () => {
    expect(mergeSplits(
      [{ date: '2026-11-30', from: 35, to: 1 }],
      [{ date: '2026-11-30', from: 35, to: 1 }, { date: 'bad', from: 1, to: 2 }, { date: '2026-01-01', from: 1, to: 1 }],
    )).toEqual([{ date: '2026-11-30', from: 35, to: 1 }]);
  });
});
