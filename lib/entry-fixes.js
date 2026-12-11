/**
 * Corrections for picks recorded with the wrong buy-in (entry) price.
 *
 * A pick's entry price comes from the Form 4: the price the insider paid.
 * That is often not a price a reader could have bought at. IPO and private
 * placement shares, warrant or other-class prices, and foreign listings all
 * show up as "open market buys". Until Dec 2026 the only check at record time
 * let anything between 30% and 270% of the market price through, so picks like
 * AUGO (insider $19.11, market $56.58) showed returns of several hundred
 * percent.
 *
 * The rule for the scorecard: a pick's entry price is the price the insider
 * reported, unless it is more than 25% away from the market. Then the entry is
 * the stock's close on the trading day before the pick (the issue goes out
 * before the open, so that was the price a reader saw).
 *
 * New picks are guarded at record time (lib/pick-filters.js). The table below
 * fixes picks already stored: every pick through 2026-12-11 was checked
 * against daily closes (IBKR). Keys are `TICKER:entryDate`. `was` is the price
 * stored at record time; a fix applies only while the stored filing price
 * still matches it, so a pick corrected some other way is left alone.
 * `was: null` fixes a pick that was stored with no entry price at all.
 */

const ENTRY_FIXES = {
  'ALZN:2026-08-31': { was: 1.01, price: 1.66, basis: '2026-08-28 close' },
  'APMD:2026-08-04': { was: 16, price: 25.0, basis: '2026-08-03 close' },
  'ARXS:2026-04-21': { was: 28, price: 37.65, basis: '2026-04-20 close' },
  'AUGO:2026-06-12': { was: 19.11, price: 56.58, basis: '2026-06-11 close' },
  'AVLN:2026-05-04': { was: 18, price: 29.84, basis: '2026-05-01 close' },
  'CRESY:2026-11-23': { was: 2.72, price: 7.79, basis: '2026-11-20 close' },
  'DPC:2026-06-29': { was: 33, price: 47.15, basis: '2026-06-26 close' },
  'ELTK:2026-11-20': { was: 8.66, price: 5.08, basis: '2026-11-19 close' },
  'GDTC:2026-07-27': { was: 1.5, price: 0.99, basis: '2026-07-24 close' },
  'GLND:2026-05-05': { was: 1.64, price: 2.85, basis: '2026-05-04 close' },
  'HRGN:2026-09-28': { was: 1.07, price: 1.97, basis: '2026-09-25 close' },
  'KLRA:2026-04-21': { was: 16, price: 24.61, basis: '2026-04-20 close' },
  'NXGL:2026-11-16': { was: 5.5, price: 3.88, basis: '2026-11-13 close' },
  'OTLK:2026-06-02': { was: 0.5855, price: 0.843, basis: '2026-06-01 close' },
  'PS:2026-05-05': { was: 23.77, price: 34.21, basis: '2026-05-04 close' },
  'STCB:2026-04-22': { was: 0.03, price: 0.0494, basis: '2026-04-21 close' },
  'STIM:2026-11-16': { was: 1.99, price: 1.39, basis: '2026-11-13 close' },
  'STLN:2026-11-11': { was: 2.41, price: 4.34, basis: '2026-11-10 close' },
  'TDIC:2026-08-17': { was: 3.75, price: 2.79, basis: '2026-08-14 close' },
  'WKHS:2026-12-01': { was: 1.99, price: 2.93, basis: '2026-11-30 close' },
  // Recorded with no entry price: the insider's $2.53 was rejected against a
  // $38.77 quote and the pick was saved without one, so it never scored.
  'LIF:2026-12-11': { was: null, price: 38.77, basis: '2026-12-10 close' },
};

// Stored prices are rounded copies of the filing price; 0.5% covers that.
const MATCH_TOLERANCE = 0.005;
const MILESTONES = [30, 60, 90];

function round2(x) {
  return Math.round(x * 100) / 100;
}

function entryFixFor(ticker, entryDate) {
  if (!ticker || !entryDate) return null;
  return ENTRY_FIXES[`${String(ticker).toUpperCase()}:${String(entryDate).slice(0, 10)}`] || null;
}

function hasPrice(x) {
  return typeof x === 'number' && Number.isFinite(x) && x > 0;
}

/**
 * Apply the table's correction to one pick (a pick record or a CEO-profile
 * pick, which has the same price fields minus currentPrice).
 *
 * Returns { pick, applied }. When applied, `pick` is a new object with:
 *   entryPriceFiling  — the price that was stored before (null if none)
 *   entryPrice        — corrected, in the same split terms as before
 *   entryPriceRaw     — corrected too, when splits had been applied
 *   entryPriceSource  — 'corrected_prior_close'
 *   entryPriceFix     — { was, price, basis } for audit
 *   currentReturn and return30d/60d/90d restated against the new entry
 */
function applyEntryFix(pick) {
  if (!pick || pick.entryPriceFix) return { pick, applied: false };
  const fix = entryFixFor(pick.ticker, pick.entryDate);
  if (!fix) return { pick, applied: false };

  // The filing price before any split adjustment.
  const raw = hasPrice(pick.entryPriceRaw) ? pick.entryPriceRaw : pick.entryPrice;

  if (fix.was === null) {
    if (hasPrice(pick.entryPrice)) return { pick, applied: false };
  } else if (!hasPrice(raw) || Math.abs(raw - fix.was) / fix.was > MATCH_TOLERANCE) {
    return { pick, applied: false };
  }

  const out = { ...pick };
  out.entryPriceFiling = hasPrice(raw) ? raw : null;
  out.entryPriceSource = 'corrected_prior_close';
  out.entryPriceFix = { was: fix.was, price: fix.price, basis: fix.basis };

  if (fix.was === null) {
    // Nothing was ever measured against a missing entry, so there is no
    // return to restate. The next daily update fills them in.
    out.entryPrice = fix.price;
    return { pick: out, applied: true };
  }

  // Keep any split adjustment already folded into entryPrice.
  const splitFactor = hasPrice(pick.entryPrice) ? pick.entryPrice / raw : 1;
  out.entryPrice = fix.price * splitFactor;
  if (hasPrice(pick.entryPriceRaw)) out.entryPriceRaw = fix.price;

  // Every stored return was measured against the old entry; restate each.
  const scale = raw / fix.price;
  const restate = r => round2(((1 + r / 100) * scale - 1) * 100);
  for (const n of MILESTONES) {
    const key = `return${n}d`;
    if (typeof out[key] === 'number') out[key] = restate(out[key]);
  }
  if (hasPrice(out.currentPrice)) {
    out.currentReturn = round2(((out.currentPrice - out.entryPrice) / out.entryPrice) * 100);
  } else if (typeof out.currentReturn === 'number') {
    out.currentReturn = restate(out.currentReturn);
  }

  return { pick: out, applied: true };
}

module.exports = {
  ENTRY_FIXES,
  entryFixFor,
  applyEntryFix,
};
