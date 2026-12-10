/**
 * Tests for the second-chance digest-prepare cron in api/digest-prepare.js.
 *
 * /api/digest-prepare runs twice each weekday (11:00 and 11:25 UTC). A cron
 * run must skip when today's :complete marker exists, and must do the work
 * when the first run came back empty (Dec 10 2026: EDGAR returned nothing at
 * 11:00 and no issue went out).
 */

const store = new Map();
const mockRedis = {
  get: jest.fn(async (k) => (store.has(k) ? store.get(k) : null)),
  set: jest.fn(async (k, v) => { store.set(k, v); return 'OK'; }),
};

jest.mock('../lib/redis', () => ({
  getRedisOrNoop: () => mockRedis,
  getRedis: () => mockRedis,
}));

jest.mock('../lib/digest-pipeline', () => ({
  preparedKeys: (d) => ({ complete: `digest:prepared:${d}:complete` }),
  prepare: jest.fn(async (opts) => ({ ok: true, date: opts.date, empty: false })),
}));

const handler = require('../api/digest-prepare');
const { prepare } = require('../lib/digest-pipeline');

function makeRes() {
  const res = { statusCode: null, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}

const cronReq = () => ({ headers: { 'user-agent': 'vercel-cron/1.0' }, query: {} });
const today = () => new Date().toISOString().split('T')[0];

beforeEach(() => {
  store.clear();
  prepare.mockClear();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

test('cron run prepares when no :complete marker exists (first run was empty)', async () => {
  const res = makeRes();
  await handler(cronReq(), res);
  expect(res.statusCode).toBe(200);
  expect(prepare).toHaveBeenCalledTimes(1);
});

test('cron run skips when today is already prepared', async () => {
  store.set(`digest:prepared:${today()}:complete`, '1');
  const res = makeRes();
  await handler(cronReq(), res);
  expect(res.body.alreadyPrepared).toBe(true);
  expect(prepare).not.toHaveBeenCalled();
});

test('manual ?send=true still forces a run even when prepared', async () => {
  store.set(`digest:prepared:${today()}:complete`, '1');
  const res = makeRes();
  await handler({ headers: {}, query: { send: 'true' } }, res);
  expect(prepare).toHaveBeenCalledTimes(1);
});

test('empty prepare result logs a warning', async () => {
  prepare.mockResolvedValueOnce({ ok: true, empty: true });
  const res = makeRes();
  await handler(cronReq(), res);
  expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('EDGAR returned no filings'));
});
