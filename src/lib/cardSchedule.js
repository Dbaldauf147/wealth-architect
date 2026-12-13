/* Per-card payment schedule — projects each card's next CC payment date and
   the charges that payment will actually cover.

   Those charges are NOT the ones since your last payment. A card bills on a
   lag: the statement closes, and you pay it weeks later. So the payment coming
   up settles a statement that closed around the time of your *previous*
   payment, and the spending you've done since then belongs to the statement
   after it. Summing "since the last payment" reports next month's bill as if
   it were this month's — a whole cycle early.

   Best is the card's closing day — set on the Transactions page's Statement
   column, or estimated from the payments by statementWindows.js. The next
   payment settles the cycle `cyclePaidBy` names for its date: the very
   function Payment History uses to say which statement a past payment paid,
   so the estimate and the audit of it measure the same window.

   Without a closing day the window is recovered rather than guessed.
   paymentReconcile finds, for each past payment, the run of charges that sums
   to it exactly, which yields the day each statement closed; one cycle on from
   the last recovered close is the statement the next payment settles. On a real
   ledger that rarely matches (one stray fee breaks the chain), which is why
   the closing day comes first.

   Where no window can be recovered, the gap between the two most recent
   payments stands in — still a cycle back, which is the part that was wrong.
   `windowSource` says which of the four applied, and `statementClosed` says
   whether the window is complete: once it is, the figure is the bill rather
   than an estimate of it. */

import { paymentsOf, chargesOf, reconcilePayments } from './paymentReconcile.js';
import { resolveCloseDay } from './statementWindows.js';
import { cyclePaidBy } from './closeDates.js';
import { score, statementTrials, medianTrials } from './forecastConfidence.js';

function addDays(d, n) {
  const out = new Date(d);
  out.setDate(out.getDate() + n);
  return out;
}

/* A bare "2026-09-12" is UTC midnight to `new Date`, which is the 11th in any
   US timezone — dates here were landing a day early throughout the schedule.
   It also has to agree with paymentReconcile, which parses local days: the
   statement window comes from there while the charges are filtered here, and a
   boundary that disagrees by a day puts a charge on the wrong statement. */
function parseDate(v) {
  if (!v) return null;
  if (v instanceof Date) return isNaN(v) ? null : v;
  const str = String(v);
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(str.slice(0, 10)) && str.length <= 10;
  const d = dateOnly ? new Date(`${str.slice(0, 10)}T00:00:00`) : new Date(str);
  return isNaN(d) ? null : d;
}

function isCreditCardPayment(t) {
  const cat = (t.category || '').toLowerCase();
  return cat === 'credit card payment' || cat === 'credit card payments';
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function ordinalLabel(n) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

function recurrenceLabel(pattern) {
  if (pattern.type === 'dom') {
    return `${pattern.exact ? 'the' : 'around the'} ${ordinalLabel(pattern.dom)} of the month`;
  }
  const ord = pattern.isLast ? 'last' : ordinalLabel(pattern.ordinal);
  return `${ord} ${WEEKDAYS[pattern.weekday]} of the month`;
}

/** Detect the monthly recurrence pattern of a card's payment dates. Returns
 *  `{ pattern, label }` or null when there's too little history or no
 *  consistent pattern, in which case the day-based cadence is the best we can
 *  say. The `label` is plain English ("2nd Monday of the month", "the 15th of
 *  the month"); the `pattern` drives the exact next-date projection.
 *
 *  Two candidate patterns are scored against the recent payments:
 *   • weekday-ordinal — same weekday in the same position (autopay on the
 *     "2nd Monday" lands on a different day-of-month each month but a fixed
 *     weekday position);
 *   • day-of-month — same calendar day, tolerating ±2 days of weekend/holiday
 *     drift (a "15th" autopay may post on the 16th or 17th).
 *  Whichever fits a clear majority of payments wins. */
function detectRecurrence(payments) {
  if (!payments || payments.length < 3) return null;

  // Look at the most recent payments so a changed schedule wins over old history.
  const recent = payments.slice(-6).map((p) => {
    const d = p.date;
    const dom = d.getDate();
    const daysInMonth = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    return {
      dom,
      weekday: d.getDay(),
      ordinal: Math.floor((dom - 1) / 7) + 1,
      isLast: dom + 7 > daysInMonth,
    };
  });
  const n = recent.length;

  // ── Weekday-ordinal pattern (e.g. "2nd Monday", "last Friday") ──
  const owCounts = new Map();
  for (const r of recent) {
    const key = `${r.weekday}|${r.isLast ? 'last' : r.ordinal}`;
    owCounts.set(key, (owCounts.get(key) || 0) + 1);
  }
  let owBest = null;
  let owBestCount = 0;
  for (const [key, count] of owCounts) {
    if (count > owBestCount) {
      owBestCount = count;
      owBest = key;
    }
  }
  const owScore = owBestCount / n;

  // ── Day-of-month pattern (e.g. "the 15th"), ±2 days of drift around the median ──
  const sortedDoms = recent.map((r) => r.dom).sort((a, b) => a - b);
  const medianDom = sortedDoms[Math.floor(n / 2)];
  const domMatches = recent.filter((r) => Math.abs(r.dom - medianDom) <= 2).length;
  const domScore = domMatches / n;

  const MIN_SCORE = 0.6; // a clear majority of payments must agree
  let pattern = null;
  if (owScore >= domScore && owScore >= MIN_SCORE) {
    const [weekday, pos] = owBest.split('|');
    pattern = {
      type: 'wday',
      weekday: Number(weekday),
      isLast: pos === 'last',
      ordinal: pos === 'last' ? null : Number(pos),
    };
  } else if (domScore >= MIN_SCORE) {
    // "the 15th" only when every recent payment is exactly that day; otherwise
    // "around the 15th" to signal the weekend/holiday drift we're tolerating.
    const exact = recent.every((r) => r.dom === medianDom);
    pattern = { type: 'dom', dom: medianDom, exact };
  }
  return pattern ? { pattern, label: recurrenceLabel(pattern) } : null;
}

/** The calendar date a recurrence pattern resolves to within a given month, or
 *  null when that month has no such occurrence (e.g. no 5th Monday). */
function occurrenceInMonth(pattern, year, month) {
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  if (pattern.type === 'dom') {
    // Clamp to the month's length so a "31st" pattern still lands in February.
    return new Date(year, month, Math.min(pattern.dom, daysInMonth));
  }
  if (pattern.isLast) {
    const lastDow = new Date(year, month, daysInMonth).getDay();
    const back = (lastDow - pattern.weekday + 7) % 7;
    return new Date(year, month, daysInMonth - back);
  }
  const firstDow = new Date(year, month, 1).getDay();
  const offset = (pattern.weekday - firstDow + 7) % 7;
  const day = 1 + offset + (pattern.ordinal - 1) * 7;
  return day > daysInMonth ? null : new Date(year, month, day);
}

/** Project the next payment date from a recurrence pattern: the earliest
 *  occurrence that falls strictly after the last payment and on or after
 *  `asOf`. Walks forward month by month (capped at 15 months as a safety net
 *  for patterns like a 5th-weekday that some months skip). */
function projectNextFromPattern(pattern, after, asOf) {
  const lowerBoundMs = Math.max(after.getTime(), asOf.getTime());
  const lb = new Date(lowerBoundMs);
  let year = lb.getFullYear();
  let month = lb.getMonth();
  for (let i = 0; i < 15; i++) {
    const d = occurrenceInMonth(pattern, year, month);
    if (d && d.getTime() > after.getTime() && d.getTime() >= asOf.getTime()) return d;
    month += 1;
    if (month > 11) {
      month = 0;
      year += 1;
    }
  }
  return null;
}

/** The payment after `d`: the card's recurrence (or cadence) one step on. */
function paymentAfter(entry, d) {
  const after = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1);
  return (entry.recurrencePattern && projectNextFromPattern(entry.recurrencePattern, d, after))
    || new Date(d.getFullYear(), d.getMonth(), d.getDate() + (entry.cadenceDays || 30));
}

const DAY_MS = 86400000;
const round2 = n => Math.round(n * 100) / 100;
// How far back the daily spending pace looks.
const PACE_DAYS = 90;

/* The bill after the next one. Its statement is the one open now (the next
   payment settles the one that just closed), so part of it is already known:
   the charges on it so far, plus the rest of the cycle at the card's recent
   daily pace. Null when that statement hasn't opened yet, or there's no window
   to place it in — the usual bill stands in then. */
function projectFollowingBill({ entry, spend, asOf, closeDay }) {
  if (!entry.nextPaymentDate) return null;
  const date = paymentAfter(entry, entry.nextPaymentDate);
  let open = null; // exclusive
  let close = null; // inclusive
  if (closeDay) {
    const cycle = cyclePaidBy(date, closeDay);
    open = addDays(cycle.openDate, -1);
    close = cycle.closeDate;
  } else if (entry.statementClose) {
    const len = entry.statementOpen
      ? Math.max(1, Math.round((entry.statementClose - entry.statementOpen) / DAY_MS))
      : entry.cadenceDays || 30;
    open = entry.statementClose;
    close = addDays(entry.statementClose, len);
  }
  if (!open || !close || asOf <= open) return null;

  const asOfMid = new Date(asOf.getFullYear(), asOf.getMonth(), asOf.getDate());
  const charges = spend
    .filter(t => t._date > open && t._date <= close && t._date <= asOf)
    .sort((a, b) => b._date - a._date);
  const soFar = round2(charges.reduce((s, t) => s - t.amount, 0));

  // Net spending a day over the last PACE_DAYS before this statement opened
  // (less if the card's history is shorter); the usual bill over the cycle
  // when there's too little to go on.
  const first = spend.reduce((m, t) => (t._date < m ? t._date : m), open);
  const span = Math.min(PACE_DAYS, Math.round((open - first) / DAY_MS));
  const from = addDays(open, -span);
  let pace;
  let paceFrom;
  if (span >= 20) {
    pace = spend.filter(t => t._date > from && t._date <= open).reduce((s, t) => s - t.amount, 0) / span;
    paceFrom = `the ${span} days before this statement opened`;
  } else {
    const recent = entry.payments.slice(-3).map(p => p.amount).sort((a, b) => a - b);
    const typical = recent.length ? recent[recent.length >> 1] : 0;
    pace = typical / (entry.cadenceDays || 30);
    paceFrom = 'its usual bill';
  }
  pace = Math.max(0, pace);
  const daysLeft = Math.max(0, Math.round((close - asOfMid) / DAY_MS));
  const rest = round2(pace * daysLeft);
  return {
    date, statementFrom: addDays(open, 1), statementClose: close, closed: daysLeft === 0,
    charges, soFar, rest, amount: round2(soFar + rest), pace: round2(pace), daysLeft, paceFrom,
  };
}

/** Each past payment with the statement it paid: by the closing day when
 *  there is one, else the gap between the two payments before it (the same
 *  stand-in the schedule uses). */
function pastStatements(payments, closeDay) {
  const out = [];
  payments.forEach((p, k) => {
    if (closeDay) {
      const c = cyclePaidBy(p.date, closeDay);
      out.push({ open: addDays(c.openDate, -1), close: c.closeDate, amount: p.amount });
    } else if (k >= 2) {
      out.push({ open: payments[k - 2].date, close: payments[k - 1].date, amount: p.amount });
    }
  });
  return out;
}

/** The payments after the next one, through `until`: the same recurrence
 *  (or cadence) rolled forward. The first of them, whose statement is open
 *  now, is its charges so far plus the rest at the recent pace (`following`)
 *  when the schedule worked one out; the rest are at the card's typical bill
 *  — the median of its last three payments — since those statements haven't
 *  opened.
 *  @returns [{ date, amount, following? }] */
export function projectLaterPayments(entry, until) {
  if (!entry?.nextPaymentDate || !entry.payments?.length) return [];
  const recent = entry.payments.slice(-3).map(p => p.amount).sort((a, b) => a - b);
  const amount = recent.length % 2 ? recent[recent.length >> 1] : (recent[recent.length / 2 - 1] + recent[recent.length / 2]) / 2;
  const out = [];
  let d = entry.nextPaymentDate;
  for (let i = 0; i < 24; i++) {
    const next = paymentAfter(entry, d);
    if (next > until) break;
    if (i === 0 && entry.following && entry.following.date.getTime() === next.getTime()) {
      out.push({ date: next, amount: entry.following.amount, following: true });
    } else {
      out.push({ date: next, amount: round2(amount) });
    }
    d = next;
  }
  return out;
}

/** Build per-card schedule entries.
 *
 *  cards: [{ name, color? }]
 *  transactions: full transaction list (the same shape produced by sheets.js)
 *  asOf: defaults to now
 *  closeDays: { [card name]: day } — closing days the user set, keyed by the
 *    same names as `cards`. A card without one gets the estimate from its
 *    payments, when there's a confident one.
 *
 *  Returns one entry per card with the next projected payment, the charges
 *  feeding into it, and supporting metadata for the UI. */
export function buildCardSchedule({ cards, transactions, asOf = new Date(), closeDays = {} }) {
  // Midnight of `asOf` — recurrence occurrences are date-only (midnight), so
  // comparing against the start of today keeps a payment due today in play.
  const asOfMid = new Date(asOf.getFullYear(), asOf.getMonth(), asOf.getDate());

  const txByCard = new Map();
  for (const t of transactions || []) {
    const acct = (t.account || '').trim();
    if (!acct) continue;
    if (!txByCard.has(acct)) txByCard.set(acct, []);
    txByCard.get(acct).push(t);
  }

  return (cards || []).map((card) => {
    const txs = txByCard.get(card.name) || [];

    // Payment events for this card: positive-amount CC-payment transactions on
    // the card account (the inflow leg of the transfer that pays the card down).
    const payments = txs
      .filter(t => isCreditCardPayment(t) && t.amount > 0)
      .map(t => ({ date: parseDate(t.date), amount: t.amount }))
      .filter(p => p.date)
      .sort((a, b) => a.date - b.date);

    const lastPayment = payments.length ? payments[payments.length - 1] : null;

    // Cadence in days — average gap between historical payments, default 30.
    let cadenceDays = 30;
    if (payments.length >= 2) {
      const totalDays = (payments[payments.length - 1].date - payments[0].date) / 86400000;
      cadenceDays = Math.max(1, Math.round(totalDays / (payments.length - 1)));
    }

    // Detect the recurrence pattern (e.g. "2nd Monday of the month") from the
    // payment history. When found, it projects the next date exactly; otherwise
    // we fall back to rolling the day-based cadence forward to on/after asOf.
    const recurrence = detectRecurrence(payments);

    let nextPaymentDate = null;
    if (lastPayment) {
      if (recurrence) {
        nextPaymentDate = projectNextFromPattern(recurrence.pattern, lastPayment.date, asOfMid);
      }
      if (!nextPaymentDate) {
        const intervalMs = cadenceDays * 86400000;
        nextPaymentDate = new Date(lastPayment.date.getTime() + intervalMs);
        while (nextPaymentDate < asOf) {
          nextPaymentDate = new Date(nextPaymentDate.getTime() + intervalMs);
        }
      }
    }

    const daysUntilNext = nextPaymentDate
      ? Math.max(0, Math.round((nextPaymentDate - asOf) / 86400000))
      : null;

    /* The statement the NEXT payment settles.

       Best: the card's closing day. The cycle the next payment pays is the one
       ending on the close at least 20 days before it — exactly how Payment
       History reads a past payment, so the two can't disagree about the window.

       Then: a recovered close date, rolled forward one statement cycle (which
       is measured from the close dates themselves, not from the payment dates —
       a payment can slip a few days without the statement moving).

       Next best: the gap between the two most recent payments. That lands
       within a few days of the real window and, crucially, is a cycle back from
       "since the last payment".

       Last resort — a card with one payment and nothing reconciled — keeps the
       old behaviour, because there is nothing to shift by. */
    const reconPayments = paymentsOf(txs);
    const reconCharges = chargesOf(txs);
    const reconciliation = reconPayments.length
      ? reconcilePayments({ payments: reconPayments, charges: reconCharges })
      : [];
    const closes = reconciliation.filter(r => r.matched && r.closeDate).map(r => r.closeDate);
    const lastEntry = reconciliation[reconciliation.length - 1];

    let statementOpen = null;   // exclusive
    let statementClose = null;  // inclusive
    let windowSource = 'since-last-payment';

    const close = resolveCloseDay({ payments: reconPayments, charges: reconCharges, setDay: closeDays?.[card.name] });

    if (close.day && nextPaymentDate) {
      const cycle = cyclePaidBy(nextPaymentDate, close.day);
      // cyclePaidBy's openDate is inclusive; this window's open is exclusive,
      // so it's the previous close — the day before.
      statementOpen = addDays(cycle.openDate, -1);
      statementClose = cycle.closeDate;
      windowSource = 'closeDay';
    } else if (lastEntry && lastEntry.matched && lastEntry.closeDate) {
      let cycleDays = cadenceDays;
      if (closes.length >= 2) {
        const span = (closes[closes.length - 1] - closes[0]) / 86400000;
        cycleDays = Math.max(1, Math.round(span / (closes.length - 1)));
      }
      /* The recovered close date is the last charge that was ON the statement,
         not the day it closed — the real close is somewhere between that charge
         and the next one that wasn't. Rolling a cycle forward from the charge
         date undershoots by however long that gap is, so the midpoint stands in
         as the point estimate.

         Both ends use it, which is safe precisely because the midpoint sits
         between two consecutive charges: nothing is dated inside that gap, so
         moving the boundary there excludes exactly what the raw close date
         excluded, while the window reads like the statement period it is
         rather than starting at whatever day the last charge happened to be. */
      const firstAfter = reconCharges.find(c => c._date > lastEntry.closeDate);
      const refinedClose = firstAfter
        ? new Date(Math.floor((lastEntry.closeDate.getTime() + firstAfter._date.getTime()) / 2))
        : lastEntry.closeDate;
      const refinedDay = new Date(refinedClose.getFullYear(), refinedClose.getMonth(), refinedClose.getDate());
      statementOpen = refinedDay;
      statementClose = addDays(refinedDay, cycleDays);
      windowSource = 'reconciled';
    } else if (payments.length >= 2) {
      statementOpen = payments[payments.length - 2].date;
      statementClose = payments[payments.length - 1].date;
      windowSource = 'payment-gap';
    } else if (lastPayment) {
      statementOpen = lastPayment.date;
      statementClose = null; // open-ended: everything since
    }

    // Charges (and refunds) in that window, newest first. The payment rows
    // themselves are never part of a statement.
    const nextPaymentCharges = txs
      .filter(t => {
        if (isCreditCardPayment(t)) return false;
        const d = parseDate(t.date);
        if (!d) return false;
        if (statementOpen && d <= statementOpen) return false;
        if (statementClose && d > statementClose) return false;
        if (d > asOf) return false;
        return true;
      })
      .map(t => ({ ...t, _date: parseDate(t.date) }))
      .sort((a, b) => b._date - a._date);

    // Charges are negative; refunds positive. Flipping the sign gives what's
    // owed on them.
    const estimatedNextAmount = nextPaymentCharges.reduce((s, t) => s + -t.amount, 0);

    // A window that has already ended is a bill, not a projection — nothing
    // further can land in it.
    const statementClosed = !!(statementClose && statementClose <= asOf);

    const entry = {
      card: card.name,
      color: card.color || null,
      payments,
      lastPayment,
      cadenceDays,
      recurrence: recurrence ? recurrence.label : null,
      recurrencePattern: recurrence ? recurrence.pattern : null,
      nextPaymentDate,
      daysUntilNext,
      nextPaymentCharges,
      estimatedNextAmount,
      statementOpen,
      // The statement's first day, for display. statementOpen is exclusive (the
      // previous close), which reads as the wrong month's last day on a page.
      statementFrom: statementOpen ? addDays(statementOpen, 1) : null,
      statementClose,
      statementClosed,
      windowSource,
      close,
    };
    const closeDay = windowSource === 'closeDay' ? close.day : null;
    const spend = txs
      .filter(t => !isCreditCardPayment(t))
      .map(t => ({ ...t, _date: parseDate(t.date) }))
      .filter(t => t._date);
    entry.following = projectFollowingBill({ entry, spend, asOf, closeDay });

    /* How far to trust each projection: the same method replayed on this
       card's past statements (lib/forecastConfidence). The next bill is the
       charges on its statement so far — once that's closed, how often a
       statement's charges came to what was paid. */
    const past = pastStatements(payments, closeDay);
    const elapsedFrom = open => Math.max(0, Math.round((asOfMid - open) / DAY_MS));
    entry.nextConfidence = statementOpen
      ? score(statementTrials({ statements: past, spend, elapsed: statementClosed ? Infinity : elapsedFrom(statementOpen), usePace: false }))
      : null;
    if (entry.following) {
      entry.following.confidence = score(statementTrials({
        statements: past, spend, elapsed: elapsedFrom(addDays(entry.following.statementFrom, -1)), usePace: true,
      }));
    }
    entry.typicalConfidence = score(medianTrials(payments.map(p => p.amount)));
    return entry;
  });
}
