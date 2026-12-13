/* How far to trust a Payment Calendar projection: the same method replayed
   on your own past bills, paychecks and rent, and the share of those it got
   close on.

   "Close" is within BAND of what actually happened, or FLOOR dollars when
   that's wider (10% of a $40 bill is $4, which nobody would call a miss).
   A projection with fewer than MIN_TRIALS past cases to replay has no
   figure: a percentage off two cases would claim more than it knows. Only
   the latest MAX_TRIALS count, so a card whose habits changed is judged on
   how it's used now.

   Something that already happened is 100%: it isn't a projection.

   Pure: no React, no DOM. */

export const BAND = 0.1;
export const FLOOR = 25;
export const MIN_TRIALS = 3;
export const MAX_TRIALS = 12;
// How far back a statement's daily spending pace looks (as cardSchedule).
const PACE_DAYS = 90;
const DAY = 86400000;

const median = xs => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);

/** Whether a projection came close enough to what happened. */
export function isHit(projected, actual) {
  return Math.abs(projected - actual) <= Math.max(BAND * Math.abs(actual), FLOOR);
}

/**
 * @param trials [{ projected, actual }], oldest first
 * @returns null with too few, else { pct, hits, n }
 */
export function score(trials) {
  const recent = (trials || []).slice(-MAX_TRIALS);
  if (recent.length < MIN_TRIALS) return null;
  const hits = recent.filter(t => isHit(t.projected, t.actual)).length;
  return { pct: Math.round((hits / recent.length) * 100), hits, n: recent.length };
}

export const ACTUAL = Object.freeze({ pct: 100, actual: true });

/** "The middle of the last three" replayed: each amount against the median of the three before it. */
export function medianTrials(amounts) {
  const out = [];
  for (let i = 3; i < (amounts || []).length; i++) {
    out.push({ projected: median(amounts.slice(i - 3, i)), actual: amounts[i] });
  }
  return out;
}

/**
 * A card bill projected part-way through its statement, replayed on past
 * statements: the charges on each by the same point in its cycle (plus, with
 * usePace, the rest of the cycle at the pace before it opened) against what
 * was actually paid for it.
 * @param statements [{ open (exclusive), close (inclusive), amount }], oldest first
 * @param spend      the card's charges and refunds, { _date, amount } (charges negative)
 * @param elapsed    days into the statement the projection is made; Infinity once it has closed
 */
export function statementTrials({ statements, spend, elapsed, usePace }) {
  const first = (spend || []).reduce((m, t) => (!m || t._date < m ? t._date : m), null);
  const out = [];
  for (const s of statements || []) {
    if (!s.open || !s.close || !(s.amount > 0)) continue;
    const cut = Number.isFinite(elapsed) ? addDays(s.open, elapsed) : s.close;
    const upTo = cut < s.close ? cut : s.close;
    const soFar = spend.filter(t => t._date > s.open && t._date <= upTo).reduce((x, t) => x - t.amount, 0);
    let projected = soFar;
    if (usePace) {
      const span = first ? Math.min(PACE_DAYS, Math.round((s.open - first) / DAY)) : 0;
      // Too little before this statement to have a pace: not a fair replay.
      if (span < 20) continue;
      const from = addDays(s.open, -span);
      const pace = Math.max(0, spend.filter(t => t._date > from && t._date <= s.open).reduce((x, t) => x - t.amount, 0) / span);
      projected += pace * Math.max(0, Math.round((s.close - upTo) / DAY));
    }
    out.push({ projected, actual: s.amount });
  }
  return out;
}

/**
 * Net rent projected as the usual paid less the usual received, replayed:
 * each paid month against the medians of the three paid months before it.
 * @param months detectRent's months Map (YYYY-MM -> { paid, received })
 */
export function rentTrials(months) {
  const paid = [...(months || new Map()).entries()].filter(([, v]) => v.paid > 0).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([, v]) => v);
  const out = [];
  for (let i = 3; i < paid.length; i++) {
    const prev = paid.slice(i - 3, i);
    const received = prev.map(v => v.received).filter(x => x > 0);
    out.push({
      projected: median(prev.map(v => v.paid)) - (received.length ? median(received) : 0),
      actual: paid[i].paid - paid[i].received,
    });
  }
  return out;
}

/** One line saying what the figure means, for the panel and the workbook. */
export function describeConfidence(c, noun) {
  if (!c) return `Not enough history to say: fewer than ${MIN_TRIALS} past ${noun} to check this method against.`;
  if (c.actual) return 'Already happened: this is the actual amount.';
  return `${c.hits} of the last ${c.n} ${noun} came within ${Math.round(BAND * 100)}% (or $${FLOOR}) of what this method would have projected.`;
}

/**
 * Several projections read as one figure: their confidences weighted by
 * amount. Items with no score (too little history) are left out of the
 * weighting and counted in `unscored`.
 * @param items [{ amount, confidence: { pct } | null }]
 * @returns null when none can be scored, else { pct, scoredAmount, unscored }
 */
export function blendConfidence(items) {
  let weight = 0;
  let sum = 0;
  let unscored = 0;
  for (const i of items || []) {
    const a = Math.abs(Number(i.amount) || 0);
    if (!i.confidence) { unscored++; continue; }
    weight += a;
    sum += a * i.confidence.pct;
  }
  if (!weight) return null;
  return { pct: Math.round(sum / weight), scoredAmount: Math.round(weight * 100) / 100, unscored };
}
