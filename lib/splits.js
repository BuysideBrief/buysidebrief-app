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
};

// Day-over-day quote moves beyond these bounds trigger a split lookup.
const JUMP_UP = 1.6;
const JUMP_DOWN = 0.65;

const MILESTONES = [30, 60, 90];

function isValidSplit(s) {
  return s && /^\d{4}-\d{2}-\d{2}$/.test(s.date)
    && Number(s.from) > 0 && Number(s.to) > 0 && Number(s.from) !== Number(s.to);
}

/** Price multiplier for one split: post-split price = pre-split price * factor. */
function splitPriceFactor(s) {
  return Number(s.from) / Number(s.to);
}

/** Merge split lists, dropping invalid entries and duplicates by date. */
function mergeSplits(...lists) {
  const byDate = new Map();
  for (const list of lists) {
    for (const s of (list || [])) {
      if (isValidSplit(s) && !byDate.has(s.date)) {
        byDate.set(s.date, { date: s.date, from: Number(s.from), to: Number(s.to) });
      }
    }
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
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
 * Was the N-day milestone snapshot taken on or after the split?
 * New picks record `return{N}dAt`. Older picks don't, so we use the earliest
 * day the snapshot could have been taken (entryDate + N): if the split had
 * already happened by then, the snapshot is certainly post-split.
 */
function milestoneTakenAfter(pick, n, splitDate) {
  const at = pick[`return${n}dAt`];
  const snapDate = at ? String(at).slice(0, 10) : addDays(pick.entryDate, n);
  return splitDate <= snapDate;
}

/**
 * Apply any splits that took effect after the pick's entry date and on or
 * before `asOfDate`, and that haven't been applied to this pick yet.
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

  const done = new Set((pick.splitsApplied || []).map(s => s.date));
  const pending = mergeSplits(splits).filter(s =>
    s.date > pick.entryDate && s.date <= asOfDate && !done.has(s.date)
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

  out.splitsApplied = mergeSplits(pick.splitsApplied, pending);
  return { pick: out, applied: pending };
}

/**
 * Read-side correction for a stored pick: applies the hand-confirmed splits
 * (plus any extra list) up to the date the stored price was observed. Keeps
 * reports right even before the daily update has persisted the adjustment.
 */
function correctStoredPick(pick, extraSplits = []) {
  if (!pick || !pick.ticker) return pick;
  const splits = mergeSplits(knownSplitsFor(pick.ticker), extraSplits);
  if (splits.length === 0) return pick;
  const asOf = pick.lastUpdated
    ? String(pick.lastUpdated).slice(0, 10)
    : new Date().toISOString().slice(0, 10);
  return applySplits(pick, splits, asOf).pick;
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

module.exports = {
  KNOWN_SPLITS,
  knownSplitsFor,
  mergeSplits,
  splitPriceFactor,
  applySplits,
  correctStoredPick,
  looksLikeSplitJump,
  normalizeFinnhubSplits,
  normalizeAlphaVantageSplits,
};
