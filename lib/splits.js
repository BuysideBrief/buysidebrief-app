/**
 * Stock split handling for the picks scorecard.
 *
 * A pick stores the nominal price the insider paid on its entry date. When the
 * stock later splits, the live quote is in post-split dollars, so comparing it
 * to the pre-split entry price produces nonsense (a 1-for-35 reverse split
 * shows as roughly +3,400%). Everything here converts the entry price (and any
 * milestone return snapshotted after the split) into post-split terms.
 *
 * Split record shape used throughout:
 *   { date: 'YYYY-MM-DD', from: <old shares>, to: <new shares> }
 *   2-for-1 forward split  → { from: 1,  to: 2 }   price multiplier 1/2
 *   1-for-35 reverse split → { from: 35, to: 1 }   price multiplier 35
 * `date` is the first trading day on a split-adjusted basis (ex-date).
 */

// Splits confirmed by hand. These are applied even if the split API is down or
// the split landed before automatic detection existed. Add to this list when a
// split slips through; detection should catch new ones on its own.
const KNOWN_SPLITS = {
  // Standard BioTools: 1-for-35 reverse split, split-adjusted trading from 2026-11-30 (8-K Ex. 99.1)
  LAB: [{ date: '2026-11-30', from: 35, to: 1 }],
  // GameSquare Holdings: 1-for-8 reverse split, ex-date 2026-08-24 (IBKR corporate actions)
  GAME: [{ date: '2026-08-24', from: 8, to: 1 }],
  // BullFrog AI: 1-for-10 reverse split, ex-date 2026-11-30 (IBKR corporate actions)
  BFRG: [{ date: '2026-11-30', from: 10, to: 1 }],
  // NextCure (now Avere Therapeutics, AVRX): 1-for-3 reverse split with the
  // Avere merger, ex-date 2026-12-14 (IBKR bars jump about 3x that day)
  NXTC: [{ date: '2026-12-14', from: 3, to: 1 }],
  // Fold Holdings: 1-for-25 reverse split, ex-date 2026-12-23 (IBKR corporate actions)
  FLD: [{ date: '2026-12-23', from: 25, to: 1 }],
};

// Day-over-day quote moves beyond these bounds trigger a split lookup.
// 0.78 catches 3-for-2 (x0.667) and 4-for-3 (x0.75) forward splits.
const JUMP_UP = 1.45;
const JUMP_DOWN = 0.78;

// Two sources can date the same split a day or two apart (ex-date vs
// effective date). Same ratio within this many days = same split.
const SAME_SPLIT_DAYS = 5;

const MILESTONES = [30, 60, 90];

// After a split-sized move with no split found (lookup failed, capped, or the
// provider hasn't listed it yet), the daily update keeps checking this many days.
const SPLIT_RECHECK_DAYS = 5;

// A jump this large (either way) is held out of the headline below; smaller
// split-sized moves (a 3-for-2, or a 25% crash) still trigger a lookup but are
// more likely real moves, so they stay in. Matches 2-for-1 and up, 1-for-2 and up.
const HEADLINE_JUMP_UP = 1.9;
const HEADLINE_JUMP_DOWN = 0.55;

// A split-sized jump that no split explains is held out of the scorecard's
// headline best/worst pick for this many days, so a missed split can't be
// announced as a record gain or loss before someone checks it.
const UNEXPLAINED_JUMP_DAYS = 30;
// A split dated this many days before the jump can explain it (the stored
// price the jump is measured from can be weeks old).
const JUMP_EXPLAIN_LOOKBACK_DAYS = 90;

function isValidSplit(s) {
  return s && /^\d{4}-\d{2}-\d{2}$/.test(s.date)
    && Number(s.from) > 0 && Number(s.to) > 0 && Number(s.from) !== Number(s.to);
}

/** Price multiplier for one split: post-split price = pre-split price * factor. */
function splitPriceFactor(s) {
  return Number(s.from) / Number(s.to);
}

function daysBetween(a, b) {
  return Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86400000;
}

/** Same split reported twice: same ratio, dates within a few days. */
function isSameSplit(a, b) {
  const fa = splitPriceFactor(a);
  const fb = splitPriceFactor(b);
  return Math.abs(fa - fb) / Math.max(fa, fb) < 0.01 && daysBetween(a.date, b.date) <= SAME_SPLIT_DAYS;
}

/** Merge split lists, dropping invalid entries and duplicates (earlier lists win). */
function mergeSplits(...lists) {
  const out = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const s of list) {
      if (!isValidSplit(s)) continue;
      const split = { date: s.date, from: Number(s.from), to: Number(s.to) };
      if (!out.some(o => isSameSplit(o, split))) out.push(split);
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

function knownSplitsFor(ticker) {
  return KNOWN_SPLITS[String(ticker || '').toUpperCase()] || [];
}

function addDays(dateStr, n) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function round2(x) {
  return Math.round(x * 100) / 100;
}

/**
 * Was the N-day milestone measured on a post-split price?
 * New picks record `return{N}dAt` = the trading date of the quote used. Older
 * picks don't. Their snapshot ran on or after entryDate + N, before the
 * market opened, so the quote was at least the prior trading day's close
 * (up to 3 calendar days back over a weekend). Only when the split was in
 * effect by then is the snapshot certainly post-split.
 */
function milestoneTakenAfter(pick, n, splitDate) {
  const at = pick[`return${n}dAt`];
  const priceDate = at ? String(at).slice(0, 10) : addDays(pick.entryDate, n - 3);
  return splitDate <= priceDate;
}

/**
 * Apply any splits that took effect after the pick's entry date and on or
 * before `asOfDate` (the trading date the current price is from), and that
 * haven't been applied to this pick yet.
 *
 * Returns { pick, applied } where `pick` is a new object with:
 *   entryPriceRaw   — original nominal entry price (kept for audit)
 *   entryPrice      — entry price in post-split dollars
 *   splitsApplied   — splits folded into entryPrice so far
 *   return30d/60d/90d corrected if they were snapshotted after a split
 *   currentReturn   — recomputed from currentPrice when both are present
 * `applied` lists the splits newly applied in this call (empty = unchanged).
 */
function applySplits(pick, splits, asOfDate) {
  if (!pick || !pick.entryDate || !pick.entryPrice) return { pick, applied: [] };

  const done = mergeSplits(pick.splitsApplied);
  // An entry price taken from a later quote (entryPriceAsOf) is already in
  // the terms of that day, so only splits after it apply.
  const after = pick.entryPriceAsOf && String(pick.entryPriceAsOf).slice(0, 10) > pick.entryDate
    ? String(pick.entryPriceAsOf).slice(0, 10)
    : pick.entryDate;
  const pending = mergeSplits(splits).filter(s =>
    s.date > after && s.date <= asOfDate && !done.some(d => isSameSplit(d, s))
  );
  if (pending.length === 0) return { pick, applied: [] };

  const out = { ...pick };
  if (out.entryPriceRaw === undefined || out.entryPriceRaw === null) {
    out.entryPriceRaw = pick.entryPrice;
  }

  let factor = 1;
  for (const s of pending) factor *= splitPriceFactor(s);
  out.entryPrice = pick.entryPrice * factor;

  // A milestone return snapshotted after a split was measured against the
  // unadjusted entry price. Undo the factor for each split it straddled.
  for (const n of MILESTONES) {
    const key = `return${n}d`;
    if (out[key] === null || out[key] === undefined) continue;
    let mFactor = 1;
    for (const s of pending) {
      if (milestoneTakenAfter(pick, n, s.date)) mFactor *= splitPriceFactor(s);
    }
    if (mFactor !== 1) out[key] = round2(((1 + out[key] / 100) / mFactor - 1) * 100);
  }

  if (out.currentPrice) {
    out.currentReturn = round2(((out.currentPrice - out.entryPrice) / out.entryPrice) * 100);
  }

  out.splitsApplied = mergeSplits(done, pending);
  return { pick: out, applied: pending };
}

/**
 * Read-side correction for a stored pick: applies the hand-confirmed splits
 * (plus any extra list) up to the trading date of the stored price. Keeps
 * reports right even before the daily update has persisted the adjustment.
 */
function correctStoredPick(pick, extraSplits = []) {
  if (!pick || !pick.ticker || !pick.currentPrice) return pick;
  const splits = mergeSplits(knownSplitsFor(pick.ticker), extraSplits);
  if (splits.length === 0) return pick;
  // `priceDate` is stored by newer updates. Older rows only have lastUpdated,
  // written by the pre-market run, so the price is from the day before at latest.
  const asOf = pick.priceDate
    ? String(pick.priceDate).slice(0, 10)
    : pick.lastUpdated ? addDays(String(pick.lastUpdated).slice(0, 10), -1) : null;
  if (!asOf) return pick;
  try {
    return applySplits(pick, splits, asOf).pick;
  } catch (e) {
    return pick;
  }
}

/**
 * Trading date (New York) a quote's price is from. Finnhub gives the last
 * trade time; without one, assume the previous day's close, which is what
 * the pre-market daily run sees.
 */
function quoteTradingDate(quote, now = new Date()) {
  const ts = quote && Number(quote.timestamp);
  const d = ts > 0 ? new Date(ts * 1000) : new Date(now.getTime() - 86400000);
  return d.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
}

/** True when the move from the last stored price to today's quote looks like a split. */
function looksLikeSplitJump(prevPrice, newPrice) {
  if (!prevPrice || !newPrice || prevPrice <= 0 || newPrice <= 0) return false;
  const r = newPrice / prevPrice;
  return r >= JUMP_UP || r <= JUMP_DOWN;
}

/**
 * Normalize split rows from the price APIs into { date, from, to }.
 * Finnhub /stock/split: [{ date, fromFactor, toFactor }]
 * Alpha Vantage SPLITS:  { data: [{ effective_date, split_factor }] } where
 *   split_factor = new shares per old share (10 for 10-for-1, 0.0286 for 1-for-35).
 */
function normalizeFinnhubSplits(rows) {
  if (!Array.isArray(rows)) return [];
  return mergeSplits(rows.map(r => ({
    date: String(r.date || '').slice(0, 10),
    from: Number(r.fromFactor),
    to: Number(r.toFactor),
  })));
}

function normalizeAlphaVantageSplits(body) {
  const rows = body && Array.isArray(body.data) ? body.data : [];
  return mergeSplits(rows.map(r => {
    const f = Number(r.split_factor);
    if (!(f > 0)) return null;
    // AV rounds the factor (1/35 → 0.0286), so snap reverse splits to a whole ratio.
    return f < 1
      ? { date: String(r.effective_date || '').slice(0, 10), from: Math.round(1 / f), to: 1 }
      : { date: String(r.effective_date || '').slice(0, 10), from: 1, to: f };
  }).filter(Boolean));
}

/**
 * Trading date of the last split-sized jump recorded in a meta:splits entry.
 * Newer entries carry `jumpAt`; older ones only `recheckUntil`, which the
 * daily update set to the jump date + 5 when no split was found.
 */
function validDate(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(v)) return null;
  const d = v.slice(0, 10);
  const t = Date.parse(`${d}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === d ? d : null;
}

function jumpDateOf(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const jumpAt = validDate(entry.jumpAt);
  if (jumpAt) return jumpAt;
  const recheck = validDate(entry.recheckUntil);
  return recheck ? addDays(recheck, -SPLIT_RECHECK_DAYS) : null;
}

/**
 * True when a ticker's quote jumped by at least 1.9x (or fell below 0.55x) within the last
 * UNEXPLAINED_JUMP_DAYS and no known or cached split dated shortly before
 * the jump explains it. Such a ticker's return may be off by the split ratio.
 */
function hasUnexplainedJump(ticker, entry, today) {
  const jumpAt = jumpDateOf(entry);
  if (!jumpAt || !today) return false;
  // Newer entries record the size of the jump; only a large one is held out.
  const ratio = Number(entry.jumpRatio);
  if (ratio > 0 && ratio < HEADLINE_JUMP_UP && ratio > HEADLINE_JUMP_DOWN) return false;
  if (daysBetween(jumpAt, today) > UNEXPLAINED_JUMP_DAYS || jumpAt > today) return false;
  const splits = mergeSplits(knownSplitsFor(ticker), entry && entry.splits);
  const from = addDays(jumpAt, -JUMP_EXPLAIN_LOOKBACK_DAYS);
  return !splits.some(s => s.date > from && s.date <= addDays(jumpAt, 1));
}

module.exports = {
  KNOWN_SPLITS,
  hasUnexplainedJump,
  jumpDateOf,
  SPLIT_RECHECK_DAYS,
  knownSplitsFor,
  mergeSplits,
  splitPriceFactor,
  applySplits,
  correctStoredPick,
  quoteTradingDate,
  isSameSplit,
  addDays,
  looksLikeSplitJump,
  normalizeFinnhubSplits,
  normalizeAlphaVantageSplits,
};
