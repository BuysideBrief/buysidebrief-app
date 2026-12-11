/**
 * Pick Filters
 * 
 * Two data quality filters applied before picks are recorded/displayed:
 * 
 * 1. Entry Price Validation — sanity-checks the filing's entry price
 *    against the current market price. Catches cases like $PSA where
 *    a fractional lot or derivative price gets used instead of the
 *    actual stock price.
 * 
 * 2. Repeat Insider Dampening — reduces scores for the same insider+ticker
 *    combo that's been featured recently. Prevents Murray Stahl filing
 *    $3K buys on RCG every week from filling the newsletter.
 */

const PRICE_DRIFT_THRESHOLD = 0.25; // Entry price must be within 25% of the market price

// The band the filing price must fall in, as a ratio to the market quote.
// 0.75 to 1/0.75 is symmetric in log terms: 25% below or 33% above.
const ENTRY_BAND_MIN = 1 - PRICE_DRIFT_THRESHOLD;
const ENTRY_BAND_MAX = 1 / (1 - PRICE_DRIFT_THRESHOLD);

function inBand(price, marketPrice) {
  const r = price / marketPrice;
  return r >= ENTRY_BAND_MIN && r <= ENTRY_BAND_MAX;
}

function pctOff(price, marketPrice) {
  return Math.round(Math.abs(1 - price / marketPrice) * 100);
}

/**
 * Validate an entry price against the market quote taken when the pick is
 * recorded (before the open, so it is the previous close).
 *
 * The filing price is kept when it is within 25% of the market. Otherwise
 * another buy in the same filing is used if one is within 25%, and failing
 * that the market price itself: the price a reader could have bought at when
 * the issue went out. A pick is never left without an entry price when there
 * is a quote, because a pick with no price silently drops off the scorecard.
 *
 * Why this matters:
 * - Form 4s list IPO and private placement prices, other share classes,
 *   warrant prices and foreign listings as "open market" buys
 * - $AUGO: insider $19.11 vs market $56.58 showed as +342%
 * - $PSA: $44.54 entry when the stock traded at ~$280
 * - The trade is at most a few trading days old when the pick is recorded,
 *   so a real gap of more than 25% is rare, and the market price is the
 *   honest entry when it happens.
 *
 * @param {number} entryPrice - Price from the Form 4 XML
 * @param {number} currentPrice - Market quote at record time
 * @param {object} filing - Full filing object for fallback logic
 * @returns {{ price: number|null, source: string, suspicious: boolean, originalPrice?: number|null, reason?: string }}
 */
function validateEntryPrice(entryPrice, currentPrice, filing) {
  const hasEntry = typeof entryPrice === 'number' && entryPrice > 0;
  const hasMarket = typeof currentPrice === 'number' && currentPrice > 0;

  if (!hasMarket) {
    // Can't check it now; the first daily update checks it instead.
    return hasEntry
      ? { price: entryPrice, source: 'filing_unverified', suspicious: false }
      : { price: null, source: 'missing', suspicious: true };
  }

  if (hasEntry && inBand(entryPrice, currentPrice)) {
    return { price: entryPrice, source: 'filing_verified', suspicious: false };
  }

  // Look through the filing's other buys for one at a market price.
  // The largest transaction is the most likely to be the real one.
  if (filing && Array.isArray(filing.transactions)) {
    const sorted = filing.transactions
      .filter(t => t.isOpenMarketBuy && t.pricePerShare > 0)
      .sort((a, b) => (b.totalValue || 0) - (a.totalValue || 0));
    for (const txn of sorted) {
      if (inBand(txn.pricePerShare, currentPrice)) {
        return {
          price: txn.pricePerShare,
          source: 'filing_corrected',
          suspicious: true,
          originalPrice: hasEntry ? entryPrice : null,
          reason: hasEntry
            ? `Filing $${entryPrice} was ${pctOff(entryPrice, currentPrice)}% off market $${currentPrice}; used $${txn.pricePerShare} from the largest buy at a market price`
            : `No filing price; used $${txn.pricePerShare} from the largest buy at a market price`,
        };
      }
    }
  }

  return {
    price: currentPrice,
    source: 'market_at_pick',
    suspicious: true,
    originalPrice: hasEntry ? entryPrice : null,
    reason: hasEntry
      ? `Filing $${entryPrice} is ${pctOff(entryPrice, currentPrice)}% away from market $${currentPrice}; used the market price`
      : `No filing price; used the market price $${currentPrice}`,
  };
}

/**
 * Get the best entry price from a filing's transactions.
 * Uses weighted average of open market buy prices (weighted by shares).
 * 
 * Better than just grabbing the first transaction's price, which is
 * what the current code does.
 * 
 * @param {object} filing - Scored filing with transactions array
 * @returns {number|null} - Weighted average buy price, or null
 */
function getBestEntryPrice(filing) {
  if (!filing || !filing.transactions) return null;

  const buys = filing.transactions.filter(t => 
    t.isOpenMarketBuy && t.pricePerShare > 0 && t.shares > 0
  );

  if (buys.length === 0) return null;

  // Single buy — just return it
  if (buys.length === 1) return buys[0].pricePerShare;

  // Multiple buys — weighted average by shares
  let totalShares = 0;
  let totalValue = 0;
  for (const b of buys) {
    totalShares += b.shares;
    totalValue += b.shares * b.pricePerShare;
  }

  if (totalShares === 0) return null;
  const avg = totalValue / totalShares;
  // Cents are too coarse under $1 (a $0.049 stock would round to $0.05).
  return avg < 1 ? Math.round(avg * 10000) / 10000 : Math.round(avg * 100) / 100;
}


// ══════════════════════════════════════════
//  REPEAT INSIDER DAMPENING
// ══════════════════════════════════════════

/**
 * Check recent picks and reduce scores for repeat insider+ticker combos.
 * 
 * The problem: Murray Stahl buys $3K of RCG every single week.
 * Without dampening, he shows up 12 times in 90 days of data.
 * 
 * Rules:
 * - If same insider+ticker was a pick in the last 7 days: score = 0 (skip)
 * - If same insider+ticker was a pick in the last 14 days: score capped at 25 (mention only)
 * - If same insider+ticker was a pick in the last 30 days: score reduced by 20
 * - Beyond 30 days: no penalty
 * 
 * @param {Array} scoredFilings - Already-scored filings for today
 * @param {Array} recentPicks - Past picks from Redis (last 30 days)
 * @returns {Array} - Filings with adjusted scores
 */
function dampenRepeatInsiders(scoredFilings, recentPicks) {
  if (!recentPicks || recentPicks.length === 0) return scoredFilings;

  const now = Date.now();

  // Build a map of insider+ticker → most recent pick date
  const recentMap = new Map();
  for (const pick of recentPicks) {
    if (!pick.ticker || !pick.ownerCik) continue;
    const key = `${pick.ticker.toUpperCase()}:${pick.ownerCik}`;
    const pickDate = new Date(pick.entryDate || pick.date).getTime();
    
    const existing = recentMap.get(key);
    if (!existing || pickDate > existing) {
      recentMap.set(key, pickDate);
    }
  }

  return scoredFilings.map(f => {
    if (!f.ticker || !f.ownerCik) return f;
    
    const key = `${f.ticker.toUpperCase()}:${f.ownerCik}`;
    const lastPicked = recentMap.get(key);
    if (!lastPicked) return f; // Never featured — no dampening

    const daysSince = Math.floor((now - lastPicked) / (1000 * 60 * 60 * 24));

    if (daysSince <= 7) {
      // Featured in last week — skip entirely
      return {
        ...f,
        score: 0,
        tier: 'skip',
        warnings: [...(f.warnings || []), `Repeat insider: last featured ${daysSince}d ago — skipped`],
        dampened: true,
        dampenReason: `Same insider+ticker featured ${daysSince} days ago`,
      };
    }

    if (daysSince <= 14) {
      // Featured in last 2 weeks — cap at mention
      const cappedScore = Math.min(f.score, 25);
      let tier = 'skip';
      if (cappedScore >= 75) tier = 'top_pick';
      else if (cappedScore >= 45) tier = 'feature';
      else if (cappedScore >= 25) tier = 'mention';

      return {
        ...f,
        score: cappedScore,
        tier,
        warnings: [...(f.warnings || []), `Repeat insider: last featured ${daysSince}d ago — capped`],
        dampened: true,
        dampenReason: `Same insider+ticker featured ${daysSince} days ago`,
      };
    }

    if (daysSince <= 30) {
      // Featured in last month — reduce by 20
      const newScore = f.score - 20;
      let tier = 'skip';
      if (newScore >= 75) tier = 'top_pick';
      else if (newScore >= 45) tier = 'feature';
      else if (newScore >= 25) tier = 'mention';

      return {
        ...f,
        score: newScore,
        tier,
        warnings: [...(f.warnings || []), `Repeat insider: last featured ${daysSince}d ago — reduced`],
        dampened: true,
        dampenReason: `Same insider+ticker featured ${daysSince} days ago`,
      };
    }

    // Beyond 30 days — no penalty
    return f;
  });
}

module.exports = {
  validateEntryPrice,
  getBestEntryPrice,
  dampenRepeatInsiders,
  PRICE_DRIFT_THRESHOLD,
  ENTRY_BAND_MIN,
  ENTRY_BAND_MAX,
};
