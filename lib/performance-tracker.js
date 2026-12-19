/**
 * Performance Tracker — Vercel KV Edition
 * 
 * Persistent storage for:
 * 1. Picks Scorecard — every featured pick, tracked at 30/60/90 days
 * 2. CEO Profiles — insider track records with win rates
 * 
 * KV Key Schema:
 *   pick:{ticker}:{date}:{ownerCik}  → pick object
 *   picks:index                       → sorted set of pick IDs by date
 *   ceo:{ownerCik}                   → CEO profile object
 *   ceo:index                         → set of all tracked CEO CIKs
 *   meta:scorecard                    → cached scorecard summary
 *   meta:sp500:{date}                → S&P 500 price on date (for comparison)
 */

const { Redis } = require('@upstash/redis');
const { getQuote, getSplits, getPriceAtDate } = require('./price-helper');
const {
  applySplits, correctStoredPick, knownSplitsFor, mergeSplits, looksLikeSplitJump, quoteTradingDate, addDays,
  hasUnexplainedJump,
} = require('./splits');
const { applyEntryFix } = require('./entry-fixes');

// A pick whose entry price couldn't be checked against the market when it was
// recorded (no quote) gets checked on the first daily updates within this many days.
const ENTRY_CHECK_DAYS = 5;
// Each check looks up the close before the pick; that shares the Alpha
// Vantage fallback's 25/day budget, so cap it per run.
const MAX_ENTRY_LOOKUPS_PER_RUN = 3;

// Split lookups share the Alpha Vantage fallback's 25/day budget, so cap them per run.
const MAX_SPLIT_LOOKUPS_PER_RUN = 3;
// After a split-sized move with no split found (lookup failed, capped, or the
// provider hasn't listed it yet), keep checking this many days.
const { SPLIT_RECHECK_DAYS } = require('./splits');
const { formatValue } = require('./signal-scorer');

// Auto-detect env var names (Vercel uses different names depending on setup)
const redisUrl = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || process.env.REDIS_URL;
const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || process.env.REDIS_TOKEN;

let kv;
if (redisUrl && redisToken) {
  kv = new Redis({ url: redisUrl, token: redisToken });
} else {
  // If REST vars aren't set, try fromEnv() which checks all common names
  try {
    kv = Redis.fromEnv();
  } catch (e) {
    console.error('Redis not configured. Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN.');
    // Create a no-op fallback so the app doesn't crash
    const noop = async () => null;
    kv = {
      get: noop,
      set: noop,
      mget: async () => [],
      zadd: noop,
      zrange: async () => [],
      sadd: noop,
      smembers: async () => [],
      pipeline: () => {
        const p = { set: () => p, zadd: () => p, sadd: () => p, exec: async () => [] };
        return p;
      },
    };
  }
}

// ═══════════════════════════════════════
//  PICKS SCORECARD
// ═══════════════════════════════════════

/**
 * Record new picks from today's digest.
 */
async function recordNewPicks(scoredFilings) {
  const { getBestEntryPrice, validateEntryPrice } = require('./pick-filters');
  const today = new Date().toISOString().split('T')[0];
  let recorded = 0;

  const toRecord = scoredFilings.filter(f =>
    (f.tier === 'strong_signal' || f.tier === 'top_pick' || f.tier === 'feature') && f.summary.buyCount > 0
  );

  const pickWrites = [];
  const ceoQueue = [];

  for (const f of toRecord) {
    const pickId = `pick:${f.ticker}:${today}:${f.ownerCik || 'unknown'}`;

    // Skip if already recorded
    const exists = await kv.get(pickId);
    if (exists) continue;

    // Use weighted average entry price instead of just first transaction
    const filingPrice = getBestEntryPrice(f);
    let entryPrice = filingPrice;
    // Unverified until checked against the market; the first daily updates
    // check it if the quote below isn't available.
    let entryPriceSource = filingPrice ? 'filing_unverified' : 'missing';

    // Check the entry price against the market quote (the previous close,
    // since this runs before the open). Far off → the market price is used.
    try {
      const quote = await getQuote(f.ticker);
      if (quote && quote.price) {
        const validation = validateEntryPrice(entryPrice, quote.price, f);
        if (validation.price !== null && validation.price !== undefined) {
          entryPrice = validation.price;
          if (validation.source) entryPriceSource = validation.source;
        }
        if (validation.suspicious) {
          console.log(`  ⚠️ Entry price for $${f.ticker}: ${validation.reason || validation.source}`);
        }
      }
    } catch (e) {
      // Price validation is optional — don't fail the pipeline
    }

    const pick = {
      id: pickId,
      ticker: f.ticker,
      companyName: f.issuerName,
      ownerName: f.ownerName,
      ownerCik: f.ownerCik || '',
      officerTitle: f.officerTitle || (f.isDirector ? 'Director' : 'Insider'),
      isCsuite: /CEO|CFO|COO|CHIEF|PRESIDENT/i.test(f.officerTitle || ''),
      score: f.score,
      tier: f.tier,
      signals: f.signals,
      buyValue: f.summary.totalBuyValue,
      buyShares: f.summary.totalBuyShares,
      entryDate: today,
      entryPrice,
      entryPriceSource,
      entryPriceFiling: filingPrice || null,
      currentPrice: null,
      currentReturn: null,
      return30d: null,
      return60d: null,
      return90d: null,
      lastUpdated: null,
    };

    pickWrites.push({ pickId, pick });
    recorded++;

    if (f.ownerCik) {
      ceoQueue.push({ filing: f, date: today, entryPrice });
    }
  }

  // Batch all pick writes via pipeline
  if (pickWrites.length > 0) {
    const pipe = kv.pipeline();
    const now = Date.now();
    for (const { pickId, pick } of pickWrites) {
      pipe.set(pickId, pick);
      pipe.zadd('picks:index', { score: now, member: pickId });
    }
    await pipe.exec();
  }

  // CEO profile updates are read-modify-write, run sequentially
  for (const { filing, date, entryPrice } of ceoQueue) {
    await recordCeoPick(filing, date, entryPrice);
  }

  // Record S&P 500 for comparison
  try {
    const sp = await getQuote('SPY');
    if (sp) {
      await kv.set(`meta:sp500:${today}`, { price: sp.price, date: today });
    }
  } catch (e) { /* optional */ }

  return recorded;
}

/**
 * Update returns for all tracked picks.
 * Call this daily to refresh performance data.
 */
async function updateAllReturns() {
  const pickIds = await kv.zrange('picks:index', 0, -1);
  if (!pickIds || pickIds.length === 0) return 0;

  const now = Date.now();

  // Phase 1: Load all picks from Redis, correcting any stored with a wrong
  // entry price (lib/entry-fixes.js)
  const picks = await Promise.all(pickIds.map(id => kv.get(id)));
  const validPicks = [];
  for (let i = 0; i < pickIds.length; i++) {
    let pick = picks[i];
    if (!pick || !pick.ticker) continue;
    let entryFixed = false;
    try {
      ({ pick, applied: entryFixed } = applyEntryFix(pick));
    } catch (e) {
      console.error(`Entry price fix failed for ${pick.ticker} (non-fatal):`, e.message);
    }
    if (entryFixed) {
      console.log(`  Corrected $${pick.ticker} pick ${pick.entryDate} entry: $${pick.entryPriceFiling} -> $${pick.entryPrice} (${pick.entryPriceFix.basis})`);
    }
    if (pick.entryPrice || needsEntryCheck(pick, now)) {
      validPicks.push({ id: pickIds[i], pick, entryFixed });
    }
  }

  // Phase 2: Collect unique tickers and fetch prices in parallel chunks.
  // The quote provider's free tier only answers part of the list each run,
  // so ask for the stalest tickers first; every ticker then gets a fresh
  // price every few runs instead of the same ones going stale for months.
  const uniqueTickers = tickersStalestFirst(validPicks.map(p => p.pick), now);
  const priceMap = await chunkedPriceFetch(uniqueTickers);
  const missing = uniqueTickers.filter(t => !priceMap[t] || !priceMap[t].price).length;
  if (missing > 0) console.log(`  No quote for ${missing} of ${uniqueTickers.length} tickers this run`);

  // Phase 2b: Work out which splits apply to each ticker
  const today = new Date().toISOString().split('T')[0];
  let splitMap = {};
  try {
    splitMap = await resolveSplits(validPicks, priceMap, today);
  } catch (e) {
    // Never let split handling stop the daily run; hand-confirmed splits still apply.
    console.error('Split resolution failed (non-fatal):', e.message);
    for (const { pick } of validPicks) splitMap[pick.ticker] = knownSplitsFor(pick.ticker);
  }

  // Phase 3: Calculate returns and write updates
  let updated = 0;
  const entryLookups = { left: MAX_ENTRY_LOOKUPS_PER_RUN };
  const pickWrites = [];
  const ceoUpdates = [];

  for (const entry of validPicks) {
    const { id } = entry;
    const quote = priceMap[entry.pick.ticker];
    if (!quote || !quote.price) {
      // No price today, but a corrected entry price is still worth saving
      if (entry.entryFixed) {
        pickWrites.push({ key: id, value: entry.pick });
        if (entry.pick.ownerCik) {
          ceoUpdates.push({
            ownerCik: entry.pick.ownerCik,
            pickId: id,
            rounded: entry.pick.currentReturn,
            daysSince: null,
            entrySync: entrySyncFor(entry.pick),
          });
        }
      }
      continue;
    }

    const priceDate = quoteTradingDate(quote);
    let pick = entry.pick;

    // A recent pick whose entry price was never checked against the market
    // (or has none): check it against the close before the pick.
    if (needsEntryCheck(pick, now)) {
      try {
        pick = await checkUnverifiedEntry(pick, quote.price, priceDate, entryLookups);
      } catch (e) {
        console.error(`Entry check failed for ${pick.ticker} (non-fatal):`, e.message);
      }
      if (!pick.entryPrice) continue;
    }

    // Restate the entry price (and any post-split milestone) in post-split dollars,
    // for splits in effect on the trading date this quote is from.
    let applied = [];
    try {
      ({ pick, applied } = applySplits(pick, splitMap[pick.ticker] || [], priceDate));
    } catch (e) {
      console.error(`Split adjustment failed for ${entry.pick.ticker} (non-fatal):`, e.message);
    }
    if (applied.length > 0) {
      console.log(`  Split-adjusted $${pick.ticker} pick ${pick.entryDate}: entry $${pick.entryPriceRaw} -> $${pick.entryPrice.toFixed(4)} (${applied.map(s => `${s.from}:${s.to} on ${s.date}`).join(', ')})`);
    }

    const daysSince = Math.floor((now - new Date(pick.entryDate).getTime()) / (1000 * 60 * 60 * 24));
    const returnPct = ((quote.price - pick.entryPrice) / pick.entryPrice) * 100;
    const rounded = Math.round(returnPct * 100) / 100;

    pick.currentPrice = quote.price;
    pick.currentReturn = rounded;
    pick.priceDate = priceDate;
    pick.lastUpdated = new Date().toISOString();

    // Snapshot at milestones (only set once). The price's trading date lets a
    // later split correction tell whether it was before or after the split.
    if (daysSince >= 30 && pick.return30d === null) { pick.return30d = rounded; pick.return30dAt = priceDate; }
    if (daysSince >= 60 && pick.return60d === null) { pick.return60d = rounded; pick.return60dAt = priceDate; }
    if (daysSince >= 90 && pick.return90d === null) { pick.return90d = rounded; pick.return90dAt = priceDate; }

    pickWrites.push({ key: id, value: pick });
    updated++;

    if (pick.ownerCik) {
      ceoUpdates.push({
        ownerCik: pick.ownerCik,
        pickId: id,
        rounded,
        daysSince,
        // Sent every run, so the profile always carries the pick's entry price
        // (split-adjusted or corrected) and a failed CEO update heals next run
        entrySync: entrySyncFor(pick),
      });
    }
  }

  // Batch Redis writes via pipeline if available, otherwise sequential
  if (typeof kv.pipeline === 'function' && pickWrites.length > 0) {
    const pipe = kv.pipeline();
    for (const { key, value } of pickWrites) {
      pipe.set(key, value);
    }
    await pipe.exec();
  } else {
    await Promise.all(pickWrites.map(({ key, value }) => kv.set(key, value)));
  }

  // CEO profile updates (these read-modify-write, so run sequentially)
  for (const { ownerCik, pickId, rounded, daysSince, entrySync } of ceoUpdates) {
    try {
      await updateCeoPickReturn(ownerCik, pickId, rounded, daysSince, entrySync);
    } catch (e) {
      // Skip failures, don't block the loop
    }
  }

  return updated;
}

/** Entry price and milestones to copy onto the CEO profile's copy of a pick. */
function entrySyncFor(pick) {
  return { entryPrice: pick.entryPrice, return30d: pick.return30d, return90d: pick.return90d };
}

function daysSinceEntry(pick, now) {
  return Math.floor((now - new Date(pick.entryDate).getTime()) / 86400000);
}

/**
 * True for a recent pick whose entry price hasn't been checked against the
 * market: the quote failed when it was recorded, or it has no entry price.
 * Older picks without a source field were recorded before this check existed
 * and are covered by lib/entry-fixes.js instead.
 */
function needsEntryCheck(pick, now) {
  if (!pick || !pick.entryDate) return false;
  const unchecked = !pick.entryPrice
    || pick.entryPriceSource === 'filing_unverified'
    || pick.entryPriceSource === 'missing';
  if (!unchecked) return false;
  const days = daysSinceEntry(pick, now);
  return days >= 0 && days <= ENTRY_CHECK_DAYS;
}

/**
 * Check an unverified (or missing) entry price for a recent pick. Returns a
 * new pick, or the same one when it can't be checked yet (tried again on the
 * next run within ENTRY_CHECK_DAYS).
 *
 * The reference is the close on the trading day before the pick, the price a
 * reader could have paid when the issue went out. Today's quote is not used
 * to judge a filing price, since the stock may have moved since the pick.
 * Only a pick with no entry price at all falls back to today's quote, so that
 * it scores from somewhere; entryPriceAsOf records that date so splits before
 * it aren't applied on top.
 */
async function checkUnverifiedEntry(pick, quotePrice, priceDate, lookups) {
  const { validateEntryPrice } = require('./pick-filters');

  let ref = null;
  if (lookups.left > 0 && typeof getPriceAtDate === 'function') {
    lookups.left--;
    try {
      const bar = await getPriceAtDate(pick.ticker, addDays(pick.entryDate, -1));
      if (bar && bar.close > 0 && bar.date && String(bar.date).slice(0, 10) < pick.entryDate) {
        ref = { price: bar.close, asOf: String(bar.date).slice(0, 10) };
      }
    } catch (e) {
      console.error(`Prior close lookup failed for ${pick.ticker} (non-fatal):`, e.message);
    }
  }
  if (!ref && !pick.entryPrice) ref = { price: quotePrice, asOf: priceDate };
  if (!ref) return pick;

  // Compare like with like: the filing price before any split adjustment.
  const filing = pick.entryPriceRaw || pick.entryPrice || null;
  const v = validateEntryPrice(filing, ref.price, null) || {};
  const price = v.price !== null && v.price !== undefined ? v.price : ref.price;

  const out = { ...pick };
  if (price === filing) {
    out.entryPriceSource = 'filing_verified';
    return out;
  }

  out.entryPriceFiling = pick.entryPriceFiling || filing;
  out.entryPrice = price;
  out.entryPriceSource = ref.asOf < pick.entryDate ? 'market_prior_close' : 'market_first_update';
  // The new price is in the terms of its own date: drop any split adjustment
  // made to the old one so the splits are worked out again from here.
  delete out.entryPriceRaw;
  delete out.splitsApplied;
  if (ref.asOf >= pick.entryDate) out.entryPriceAsOf = ref.asOf;
  else delete out.entryPriceAsOf;
  console.log(`  Entry for $${pick.ticker} pick ${pick.entryDate} set from market (${ref.asOf}): $${filing || 'none'} -> $${price}`);
  return out;
}

/**
 * Unique tickers in the order to ask for quotes: tickers with a pick that
 * still needs its entry checked or its first price, then the one whose price
 * was refreshed longest ago. Tickers that have never had a price after two
 * weeks (likely delisted) go last, so they don't use up the quote budget.
 */
const NEVER_PRICED_DAYS = 14;

function tickersStalestFirst(picks, now = Date.now()) {
  const pickKey = p => {
    if (needsEntryCheck(p, now)) return '0';
    if (!p.lastUpdated) return daysSinceEntry(p, now) > NEVER_PRICED_DAYS ? '9' : '0';
    return `1${p.lastUpdated}`;
  };
  const keyByTicker = new Map();
  for (const p of picks) {
    // A ticker is as urgent as its most urgent pick (one quote serves them all)
    const k = pickKey(p);
    const prev = keyByTicker.get(p.ticker);
    if (prev === undefined || k < prev) keyByTicker.set(p.ticker, k);
  }
  return [...keyByTicker.entries()]
    .sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([t]) => t);
}

/**
 * Build ticker -> splits for this run: hand-confirmed splits, splits cached in
 * Redis by earlier runs (meta:splits:{TICKER}), and fresh lookups for tickers
 * whose quote jumped like a split since the last stored price.
 */
async function resolveSplits(validPicks, priceMap, today) {
  const byTicker = {};
  for (const { pick } of validPicks) {
    const t = pick.ticker;
    const b = byTicker[t] || (byTicker[t] = { earliestEntry: pick.entryDate, lastPrice: null, lastAt: '' });
    if (pick.entryDate < b.earliestEntry) b.earliestEntry = pick.entryDate;
    const at = pick.lastUpdated || '';
    if (pick.currentPrice && at >= b.lastAt) { b.lastPrice = pick.currentPrice; b.lastAt = at; }
  }
  const tickers = Object.keys(byTicker);

  let cached = [];
  try {
    if (tickers.length > 0) cached = await kv.mget(...tickers.map(t => `meta:splits:${t}`));
  } catch (e) {
    console.error('Split cache read failed (non-fatal):', e.message);
  }
  if (!Array.isArray(cached)) cached = [];

  const splitMap = {};
  let lookups = 0;
  for (let i = 0; i < tickers.length; i++) {
    const t = tickers[i];
    const entry = cached[i] && typeof cached[i] === 'object' ? cached[i] : {};
    const cachedSplits = Array.isArray(entry.splits) ? entry.splits : [];
    let fetched = [];

    const quote = priceMap[t];
    const jumped = !!quote && looksLikeSplitJump(byTicker[t].lastPrice, quote.price);
    const recheck = typeof entry.recheckUntil === 'string' && today <= entry.recheckUntil;

    if (jumped || recheck) {
      let found = false;
      if (typeof getSplits === 'function' && lookups < MAX_SPLIT_LOOKUPS_PER_RUN) {
        lookups++;
        try {
          const res = await getSplits(t, byTicker[t].earliestEntry, today);
          if (res && res.source !== 'none') {
            fetched = Array.isArray(res.splits) ? res.splits : [];
            found = fetched.length > 0;
          } else {
            console.log(`  Warning: $${t} moved like a split but no split source answered`);
          }
        } catch (e) {
          console.error(`Split lookup failed for ${t}:`, e.message);
        }
      }

      // Found: cache it. Not found: keep checking for a few days after the jump.
      // jumpAt stays so the scorecard can hold the pick out of its headline
      // until a split (found here or added to KNOWN_SPLITS) explains it.
      const next = { splits: mergeSplits(cachedSplits, fetched), checkedAt: today };
      if (jumped) {
        next.jumpAt = today;
        next.jumpRatio = Math.round((quote.price / byTicker[t].lastPrice) * 1000) / 1000;
      } else if (entry.jumpAt) {
        next.jumpAt = entry.jumpAt;
        if (entry.jumpRatio) next.jumpRatio = entry.jumpRatio;
      }
      if (!found) {
        next.recheckUntil = jumped ? addDays(today, SPLIT_RECHECK_DAYS) : entry.recheckUntil;
        if (jumped) console.log(`  Warning: $${t} moved like a split (${byTicker[t].lastPrice} -> ${quote.price}) and no split was found; check it by hand`);
      }
      try {
        await kv.set(`meta:splits:${t}`, next);
      } catch (e) {
        console.error(`Split cache write failed for ${t} (non-fatal):`, e.message);
      }
    }

    splitMap[t] = mergeSplits(knownSplitsFor(t), cachedSplits, fetched);
  }
  return splitMap;
}

/**
 * Fetch prices for multiple tickers in parallel, chunked to respect rate limits.
 * @param {string[]} tickers - Unique ticker symbols
 * @param {number} chunkSize - Max concurrent requests per chunk (default 10)
 * @returns {Object} Map of ticker → quote (or null on failure)
 */
async function chunkedPriceFetch(tickers, chunkSize = 10) {
  const results = {};
  for (let i = 0; i < tickers.length; i += chunkSize) {
    const chunk = tickers.slice(i, i + chunkSize);
    const prices = await Promise.all(
      chunk.map(ticker => getQuote(ticker).catch(err => {
        console.error(`Price fetch failed for ${ticker}:`, err.message);
        return null;
      }))
    );
    chunk.forEach((ticker, idx) => { results[ticker] = prices[idx]; });
    if (i + chunkSize < tickers.length) {
      await new Promise(r => setTimeout(r, 1100)); // rate limit buffer
    }
  }
  return results;
}

/**
 * Generate the scorecard summary.
 */
async function generateScorecard() {
  const pickIds = await kv.zrange('picks:index', 0, -1);
  if (!pickIds || pickIds.length === 0) {
    return { totalPicks: 0, message: 'No picks tracked yet. Check back after our first week!' };
  }

  // Batched read — fetches all picks in a single Redis call instead of N+1
  const results = await kv.mget(...pickIds);
  const picks = results
    // Restate any pick with a known wrong entry price, or whose stock split
    // after entry, that the daily update hasn't re-saved yet
    .map(correctPickForRead)
    .filter(pick =>
      pick && pick.entryPrice && pick.currentReturn !== null && pick.currentReturn !== undefined
    );

  if (picks.length === 0) {
    return { totalPicks: 0, message: 'Picks recorded but no price data yet. Check back tomorrow!' };
  }

  const winners = picks.filter(p => p.currentReturn > 0);
  const avgReturn = picks.reduce((s, p) => s + p.currentReturn, 0) / picks.length;

  // 30-day returns
  const with30d = picks.filter(p => p.return30d !== null);
  const avg30d = with30d.length > 0
    ? with30d.reduce((s, p) => s + p.return30d, 0) / with30d.length : null;

  // 60-day returns
  const with60d = picks.filter(p => p.return60d !== null);
  const avg60d = with60d.length > 0
    ? with60d.reduce((s, p) => s + p.return60d, 0) / with60d.length : null;

  // 90-day returns
  const with90d = picks.filter(p => p.return90d !== null);
  const avg90d = with90d.length > 0
    ? with90d.reduce((s, p) => s + p.return90d, 0) / with90d.length : null;

  // YTD: picks from this calendar year
  const thisYear = new Date().getFullYear().toString();
  const ytdPicks = picks.filter(p => p.entryDate?.startsWith(thisYear) && p.currentReturn !== null);
  const avgYtd = ytdPicks.length > 0
    ? ytdPicks.reduce((s, p) => s + p.currentReturn, 0) / ytdPicks.length : null;

  // Sort for best/worst. A pick whose stock jumped like a split that no
  // known split explains may be off by the split ratio, so it can't headline.
  const suspect = await tickersWithUnexplainedJumps(picks);
  const sorted = [...picks]
    .filter(p => !suspect.has(p.ticker))
    .sort((a, b) => b.currentReturn - a.currentReturn);
  const recent = [...picks].sort((a, b) => new Date(b.entryDate) - new Date(a.entryDate)).slice(0, 10);

  // Get S&P 500 comparison
  let sp500Return = null;
  if (picks.length > 0) {
    const earliest = picks.reduce((min, p) =>
      p.entryDate < min ? p.entryDate : min, picks[0].entryDate);
    const sp500Entry = await kv.get(`meta:sp500:${earliest}`);
    const sp500Now = await getQuote('SPY').catch(() => null);
    if (sp500Entry && sp500Now) {
      sp500Return = Math.round(((sp500Now.price - sp500Entry.price) / sp500Entry.price) * 10000) / 100;
    }
  }

  const scorecard = {
    totalPicks: picks.length,
    winRate: Math.round((winners.length / picks.length) * 100),
    avgReturn: Math.round(avgReturn * 100) / 100,
    avg30dReturn: avg30d !== null ? Math.round(avg30d * 100) / 100 : null,
    avg60dReturn: avg60d !== null ? Math.round(avg60d * 100) / 100 : null,
    avg90dReturn: avg90d !== null ? Math.round(avg90d * 100) / 100 : null,
    avgYtdReturn: avgYtd !== null ? Math.round(avgYtd * 100) / 100 : null,
    sp500Return,
    winners: winners.length,
    losers: picks.length - winners.length,
    bestPick: sorted[0] ? { ticker: sorted[0].ticker, returnPct: sorted[0].currentReturn, entryDate: sorted[0].entryDate, score: sorted[0].score } : null,
    worstPick: sorted[sorted.length - 1] ? { ticker: sorted[sorted.length - 1].ticker, returnPct: sorted[sorted.length - 1].currentReturn, entryDate: sorted[sorted.length - 1].entryDate } : null,
    recentPicks: recent.map(p => ({
      ticker: p.ticker,
      companyName: p.companyName,
      entryDate: p.entryDate,
      entryPrice: p.entryPrice,
      currentPrice: p.currentPrice,
      currentReturn: p.currentReturn,
      return30d: p.return30d,
      return60d: p.return60d,
      return90d: p.return90d,
      score: p.score,
      ownerName: p.ownerName,
      officerTitle: p.officerTitle,
    })),
  };

  // Cache it
  await kv.set('meta:scorecard', scorecard);
  return scorecard;
}

// ═══════════════════════════════════════
//  CEO PROFILES
// ═══════════════════════════════════════

/**
 * Record a pick in a CEO's profile.
 */
async function recordCeoPick(filing, date, entryPrice) {
  const ceoKey = `ceo:${filing.ownerCik}`;
  let profile = await kv.get(ceoKey);

  if (!profile) {
    profile = {
      ownerCik: filing.ownerCik,
      ownerName: filing.ownerName,
      officerTitle: filing.officerTitle || (filing.isDirector ? 'Director' : 'Insider'),
      isCsuite: /CEO|CFO|COO|CHIEF|PRESIDENT/i.test(filing.officerTitle || ''),
      picks: [],
      totalPicks: 0,
      wins: 0,
      losses: 0,
      winRate: null,
      avgReturn: null,
      totalBuyValue: 0,
    };
  }

  // Check if this pick already exists
  const pickId = `${filing.ticker}:${date}`;
  if (profile.picks.find(p => p.id === pickId)) return;

  profile.picks.push({
    id: pickId,
    ticker: filing.ticker,
    companyName: filing.issuerName,
    entryDate: date,
    entryPrice,
    currentPrice: null,
    currentReturn: null,
    return30d: null,
    return90d: null,
    buyValue: filing.summary?.totalBuyValue || 0,
    score: filing.score,
  });

  profile.totalPicks = profile.picks.length;
  profile.totalBuyValue += filing.summary?.totalBuyValue || 0;

  // Update name/title in case it changed
  if (filing.ownerName) profile.ownerName = filing.ownerName;
  if (filing.officerTitle) profile.officerTitle = filing.officerTitle;

  const pipe = kv.pipeline();
  pipe.set(ceoKey, profile);
  pipe.sadd('ceo:index', filing.ownerCik);
  await pipe.exec();
}

/**
 * Update a specific pick's return in a CEO profile.
 */
async function updateCeoPickReturn(ownerCik, pickId, returnPct, daysSince, entrySync = null) {
  const ceoKey = `ceo:${ownerCik}`;
  const profile = await kv.get(ceoKey);
  if (!profile) return;

  // Find the pick by matching the pickId components
  // pickId format: "pick:TICKER:DATE:CIK"
  const parts = pickId.split(':');
  const ticker = parts[1];
  const date = parts[2];
  const matchId = `${ticker}:${date}`;

  const pick = profile.picks.find(p => p.id === matchId);
  if (!pick) return;

  if (returnPct !== null && returnPct !== undefined) pick.currentReturn = returnPct;
  // Carry the pick record's entry price (split-adjusted or corrected) and milestones over
  if (entrySync) {
    if (entrySync.entryPrice) pick.entryPrice = entrySync.entryPrice;
    if (entrySync.return30d !== null && entrySync.return30d !== undefined) pick.return30d = entrySync.return30d;
    if (entrySync.return90d !== null && entrySync.return90d !== undefined) pick.return90d = entrySync.return90d;
  }
  if (daysSince >= 30 && pick.return30d === null) pick.return30d = returnPct;
  if (daysSince >= 90 && pick.return90d === null) pick.return90d = returnPct;

  recalcCeoStats(profile);

  await kv.set(ceoKey, profile);
}

/** Recalculate a CEO profile's wins, losses, win rate and average return. */
function recalcCeoStats(profile) {
  const withReturns = (profile.picks || []).filter(p => typeof p.currentReturn === 'number');
  if (withReturns.length > 0) {
    profile.wins = withReturns.filter(p => p.currentReturn > 0).length;
    profile.losses = withReturns.length - profile.wins;
    profile.winRate = Math.round((profile.wins / withReturns.length) * 100);
    profile.avgReturn = Math.round(
      withReturns.reduce((s, p) => s + p.currentReturn, 0) / withReturns.length * 100
    ) / 100;
  }
  return profile;
}

/** Tickers among `picks` whose meta:splits entry shows an unexplained split-sized jump. */
async function tickersWithUnexplainedJumps(picks, today = new Date().toISOString().slice(0, 10)) {
  const out = new Set();
  const tickers = [...new Set(picks.map(p => p.ticker).filter(Boolean))];
  if (tickers.length === 0) return out;
  try {
    const entries = await kv.mget(...tickers.map(t => `meta:splits:${t}`));
    if (!Array.isArray(entries)) return out;
    tickers.forEach((t, i) => {
      try {
        if (hasUnexplainedJump(t, entries[i], today)) out.add(t);
      } catch (e) {
        console.error(`Split check failed for ${t} (non-fatal):`, e.message);
      }
    });
  } catch (e) {
    console.error('Split check for best/worst pick failed (non-fatal):', e.message);
  }
  if (out.size > 0) console.log(`  Held out of best/worst pick (unexplained split-sized jump): ${[...out].join(', ')}`);
  return out;
}

/**
 * Read-side correction for a stored pick record: known wrong entry prices
 * (lib/entry-fixes.js), then known splits (lib/splits.js).
 */
function correctPickForRead(pick) {
  if (!pick) return pick;
  let out = pick;
  try {
    out = applyEntryFix(pick).pick;
  } catch (e) {
    out = pick;
  }
  return correctStoredPick(out);
}

/**
 * Bring a CEO profile in line with the pick records, which are the source of
 * truth: the profile's copy of a pick can lag (its update failed, or the pick
 * had no quote that day) and miss a split or an entry price correction.
 * `recordsById` maps `pick:TICKER:DATE:CIK` to a corrected pick record.
 * Returns a new profile; the stored one is not changed.
 */
function reconcileCeoProfile(profile, recordsById = new Map()) {
  if (!profile || !Array.isArray(profile.picks)) return profile;
  const picks = profile.picks.map(pk => {
    const rec = recordsById.get(`pick:${pk.ticker}:${pk.entryDate}:${profile.ownerCik}`);
    if (rec && rec.entryPrice && typeof rec.currentReturn === 'number') {
      return {
        ...pk,
        entryPrice: rec.entryPrice,
        currentReturn: rec.currentReturn,
        return30d: rec.return30d !== null && rec.return30d !== undefined ? rec.return30d : pk.return30d,
        return90d: rec.return90d !== null && rec.return90d !== undefined ? rec.return90d : pk.return90d,
      };
    }
    try {
      return applyEntryFix(pk).pick;
    } catch (e) {
      return pk;
    }
  });
  return recalcCeoStats({ ...profile, picks });
}

/**
 * All CEO profiles, each reconciled with the corrected pick records.
 * For display (the scorecard page); reads every pick once.
 */
async function getReconciledCeoProfiles() {
  const [profiles, pickIds] = await Promise.all([getAllCeoProfiles(), kv.zrange('picks:index', 0, -1)]);
  const recordsById = new Map();
  if (Array.isArray(pickIds) && pickIds.length > 0) {
    const records = await kv.mget(...pickIds);
    (records || []).forEach((rec, i) => {
      if (rec) recordsById.set(pickIds[i], correctPickForRead(rec));
    });
  }
  return profiles.map(p => reconcileCeoProfile(p, recordsById));
}

/**
 * Get a CEO's full profile.
 */
async function getCeoProfile(ownerCik) {
  const profile = await kv.get(`ceo:${ownerCik}`);
  // Known wrong entry prices are corrected on read, so a spotlight never
  // shows a return measured from a bad price
  return profile ? reconcileCeoProfile(profile) : profile;
}

/**
 * Get all tracked CEO profiles, sorted by pick count.
 */
async function getAllCeoProfiles() {
  const ciks = await kv.smembers('ceo:index');
  if (!ciks || ciks.length === 0) return [];

  // Batched read — single mget instead of N sequential gets
  const keys = ciks.map(cik => `ceo:${cik}`);
  const results = await kv.mget(...keys);
  const profiles = results.filter(p => p && p.totalPicks > 0);

  // Sort by total picks descending
  profiles.sort((a, b) => b.totalPicks - a.totalPicks);
  return profiles;
}

// ═══════════════════════════════════════
//  EMAIL FORMATTING
// ═══════════════════════════════════════

/**
 * Format scorecard for the daily email.
 */
function formatScorecardForEmail(scorecard) {
  // Only show scorecard when we have picks with actual return data
  if (!scorecard || scorecard.totalPicks === 0) return '';
  if (scorecard.winRate === undefined || scorecard.winRate === null) return '';
  if (!scorecard.recentPicks || scorecard.recentPicks.filter(p => p.currentReturn !== null && p.currentReturn !== undefined).length === 0) return '';

  const picksWithReturns = scorecard.recentPicks.filter(p => p.currentReturn !== null && p.currentReturn !== undefined);

  const rows = picksWithReturns.slice(0, 5).map(p => {
    const color = p.currentReturn > 0 ? '#1a7a4c' : '#c0392b';
    const arrow = p.currentReturn > 0 ? '↑' : '↓';
    return `
      <tr>
        <td style="padding:8px 0;border-bottom:1px solid #e0dbd3;font-family:-apple-system,Helvetica,Arial,sans-serif;font-size:14px;">
          <strong>$${p.ticker}</strong>
          <span style="color:#7a7a7a;"> — picked ${p.entryDate}</span>
          <span style="color:${color};font-weight:600;"> ${arrow} ${p.currentReturn > 0 ? '+' : ''}${p.currentReturn}%</span>
        </td>
      </tr>`;
  }).join('');

  if (!rows) return '';

  // Build the timeframe stats line — only include defined values
  const timeframes = [];
  if (scorecard.avg30dReturn !== null && scorecard.avg30dReturn !== undefined) timeframes.push(`30d: ${scorecard.avg30dReturn > 0 ? '+' : ''}${scorecard.avg30dReturn}%`);
  if (scorecard.avg60dReturn !== null && scorecard.avg60dReturn !== undefined) timeframes.push(`60d: ${scorecard.avg60dReturn > 0 ? '+' : ''}${scorecard.avg60dReturn}%`);
  if (scorecard.avg90dReturn !== null && scorecard.avg90dReturn !== undefined) timeframes.push(`90d: ${scorecard.avg90dReturn > 0 ? '+' : ''}${scorecard.avg90dReturn}%`);
  if (scorecard.avgYtdReturn !== null && scorecard.avgYtdReturn !== undefined) timeframes.push(`YTD: ${scorecard.avgYtdReturn > 0 ? '+' : ''}${scorecard.avgYtdReturn}%`);

  const sp500Line = (scorecard.sp500Return !== null && scorecard.sp500Return !== undefined)
    ? ` &middot; S&amp;P 500: ${scorecard.sp500Return > 0 ? '+' : ''}${scorecard.sp500Return}%`
    : '';

  return `
<tr><td style="padding:24px 20px;">
  <div style="background:#ffffff;border:1px solid #e0dbd3;border-radius:12px;padding:24px;">
    <p style="margin:0 0 4px;font-size:11px;color:#d4a853;text-transform:uppercase;letter-spacing:1.5px;font-family:-apple-system,Helvetica,Arial,sans-serif;">
      Scorecard
    </p>
    <h3 style="margin:0 0 16px;font-size:20px;color:#1a1a1a;font-family:Georgia,serif;font-weight:normal;">
      How our picks are doing
    </h3>
    <p style="margin:0 0 8px;font-size:14px;color:#3d3d3d;font-family:-apple-system,Helvetica,Arial,sans-serif;">
      <strong>${scorecard.winRate}%</strong> win rate across ${scorecard.totalPicks} picks
      &middot; Avg return: <strong style="color:${scorecard.avgReturn > 0 ? '#1a7a4c' : '#c0392b'};">${scorecard.avgReturn > 0 ? '+' : ''}${scorecard.avgReturn}%</strong>
      ${sp500Line}
    </p>
    ${timeframes.length > 0 ? `
    <p style="margin:0 0 16px;font-size:13px;color:#7a7a7a;font-family:-apple-system,Helvetica,Arial,sans-serif;">
      ${timeframes.join(' &middot; ')}
    </p>` : ''}
    <table width="100%" cellpadding="0" cellspacing="0">${rows}</table>
  </div>
</td></tr>`;
}

/**
 * Format CEO spotlight for the email.
 * Highlights the most interesting CEO profile from today's picks.
 */
function formatCeoSpotlight(ceoProfile) {
  if (!ceoProfile || ceoProfile.totalPicks < 2 || ceoProfile.winRate === null) return '';

  const color = ceoProfile.avgReturn > 0 ? '#1a7a4c' : '#c0392b';
  const recentPicks = ceoProfile.picks
    .filter(p => p.currentReturn !== null)
    .sort((a, b) => new Date(b.entryDate) - new Date(a.entryDate))
    .slice(0, 3);

  const pickRows = recentPicks.map(p => {
    const pColor = p.currentReturn > 0 ? '#1a7a4c' : '#c0392b';
    return `$${p.ticker} (${p.currentReturn > 0 ? '+' : ''}${p.currentReturn}%)`;
  }).join(' &middot; ');

  return `
<tr><td style="padding:0 20px 24px;">
  <div style="background:#ffffff;border:1px solid #e0dbd3;border-radius:12px;padding:20px;">
    <p style="margin:0 0 4px;font-size:11px;color:#d4a853;text-transform:uppercase;letter-spacing:1.5px;font-family:-apple-system,Helvetica,Arial,sans-serif;">
      Insider Spotlight
    </p>
    <p style="margin:0 0 8px;font-size:15px;color:#1a1a1a;font-family:Georgia,serif;">
      <strong>${ceoProfile.ownerName}</strong> (${ceoProfile.officerTitle})
    </p>
    <p style="margin:0 0 4px;font-size:14px;color:#3d3d3d;font-family:-apple-system,Helvetica,Arial,sans-serif;">
      <strong>${ceoProfile.winRate}%</strong> win rate across ${ceoProfile.totalPicks} picks
      &middot; Avg return: <strong style="color:${color};">${ceoProfile.avgReturn > 0 ? '+' : ''}${ceoProfile.avgReturn}%</strong>
      &middot; Total invested: $${formatValue(ceoProfile.totalBuyValue)}
    </p>
    ${pickRows ? `
    <p style="margin:4px 0 0;font-size:12px;color:#7a7a7a;font-family:-apple-system,Helvetica,Arial,sans-serif;">
      Recent: ${pickRows}
    </p>` : ''}
  </div>
</td></tr>`;
}

/**
 * Format scorecard for the weekly email (more detailed).
 */
function formatScorecardForWeekly(scorecard) {
  if (!scorecard || scorecard.totalPicks === 0) return '';

  const rows = (scorecard.recentPicks || []).map(p => {
    const color = p.currentReturn > 0 ? '#1a7a4c' : '#c0392b';
    const arrow = p.currentReturn > 0 ? '↑' : '↓';
    return `
      <tr>
        <td style="padding:10px 0;border-bottom:1px solid #e0dbd3;font-family:-apple-system,Helvetica,Arial,sans-serif;">
          <strong style="font-size:15px;">$${p.ticker}</strong>
          <span style="color:#7a7a7a;font-size:13px;"> — ${p.companyName || ''}</span><br>
          <span style="font-size:13px;color:#7a7a7a;">
            ${p.ownerName} (${p.officerTitle || 'Insider'}) &middot;
            Picked ${p.entryDate} at $${p.entryPrice?.toFixed(2) || '?'} &middot;
            Score: ${p.score}
          </span><br>
          <span style="font-size:14px;color:${color};font-weight:600;">
            ${arrow} ${p.currentReturn > 0 ? '+' : ''}${p.currentReturn}%
            (now $${p.currentPrice?.toFixed(2) || '?'})
          </span>
          ${p.return30d !== null ? `<span style="font-size:12px;color:#7a7a7a;"> &middot; 30d: ${p.return30d > 0 ? '+' : ''}${p.return30d}%</span>` : ''}
          ${p.return90d !== null ? `<span style="font-size:12px;color:#7a7a7a;"> &middot; 90d: ${p.return90d > 0 ? '+' : ''}${p.return90d}%</span>` : ''}
        </td>
      </tr>`;
  }).join('');

  const timeframes = [];
  if (scorecard.avg30dReturn !== null) timeframes.push(`30d: ${scorecard.avg30dReturn > 0 ? '+' : ''}${scorecard.avg30dReturn}%`);
  if (scorecard.avg60dReturn !== null) timeframes.push(`60d: ${scorecard.avg60dReturn > 0 ? '+' : ''}${scorecard.avg60dReturn}%`);
  if (scorecard.avg90dReturn !== null) timeframes.push(`90d: ${scorecard.avg90dReturn > 0 ? '+' : ''}${scorecard.avg90dReturn}%`);
  if (scorecard.avgYtdReturn !== null) timeframes.push(`YTD: ${scorecard.avgYtdReturn > 0 ? '+' : ''}${scorecard.avgYtdReturn}%`);

  return `
<tr><td style="padding:24px 20px;">
  <div style="background:#ffffff;border:1px solid #e0dbd3;border-radius:12px;padding:24px;">
    <p style="margin:0 0 4px;font-size:11px;color:#d4a853;text-transform:uppercase;letter-spacing:1.5px;font-family:-apple-system,Helvetica,Arial,sans-serif;">
      Weekly Scorecard
    </p>
    <h3 style="margin:0 0 8px;font-size:22px;color:#1a1a1a;font-family:Georgia,serif;font-weight:normal;">
      How our picks are performing
    </h3>
    <p style="margin:0 0 20px;font-size:15px;color:#3d3d3d;font-family:-apple-system,Helvetica,Arial,sans-serif;line-height:1.5;">
      Across <strong>${scorecard.totalPicks} picks</strong>, our win rate is 
      <strong>${scorecard.winRate}%</strong> with an average return of 
      <strong style="color:${scorecard.avgReturn > 0 ? '#1a7a4c' : '#c0392b'};">
        ${scorecard.avgReturn > 0 ? '+' : ''}${scorecard.avgReturn}%
      </strong>.
      ${scorecard.sp500Return !== null ? `S&amp;P 500 over the same period: ${scorecard.sp500Return > 0 ? '+' : ''}${scorecard.sp500Return}%.` : ''}
      ${scorecard.bestPick ? `Best pick: $${scorecard.bestPick.ticker} (${scorecard.bestPick.returnPct > 0 ? '+' : ''}${scorecard.bestPick.returnPct}%).` : ''}
    </p>
    ${timeframes.length > 0 ? `
    <p style="margin:0 0 16px;font-size:13px;color:#7a7a7a;font-family:-apple-system,Helvetica,Arial,sans-serif;">
      ${timeframes.join(' &middot; ')}
    </p>` : ''}
    <table width="100%" cellpadding="0" cellspacing="0">${rows}</table>
  </div>
</td></tr>`;
}

/**
 * Load recent picks from Redis for repeat insider dampening.
 * Returns picks from the last N days.
 */
async function loadRecentPicks(daysBack = 30) {
  const pickIds = await kv.zrange('picks:index', 0, -1);
  if (!pickIds || pickIds.length === 0) return [];

  const cutoff = Date.now() - (daysBack * 24 * 60 * 60 * 1000);

  // Batched read — single mget instead of N sequential gets
  const results = await kv.mget(...pickIds);
  return results.filter(pick =>
    pick && pick.entryDate && new Date(pick.entryDate).getTime() >= cutoff
  );
}

// ═══════════════════════════════════════
//  EXPORTS
// ═══════════════════════════════════════

module.exports = {
  // Picks
  recordNewPicks,
  updateAllReturns,
  generateScorecard,
  loadRecentPicks,

  // CEO
  recordCeoPick,
  getCeoProfile,
  getAllCeoProfiles,
  getReconciledCeoProfiles,
  tickersWithUnexplainedJumps,
  reconcileCeoProfile,

  // Email formatting
  formatScorecardForEmail,
  formatScorecardForWeekly,
  formatCeoSpotlight,
};
