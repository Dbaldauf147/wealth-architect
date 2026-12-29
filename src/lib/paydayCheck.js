/* Did each paycheck arrive on the day it should have?

   Paydays are the ones the Payment Calendar draws: the usual mid-month day and
   the last day of the month, each moved back to a business day. A deposit is
   checked by the day the bank posted it, against the payday nearest to it, so
   a month-end paycheck that lands on the 2nd is two days late rather than two
   weeks early. Three things are worth a warning:
     • off      — it arrived on another day;
     • missing  — its payday has gone by and it isn't in the ledger;
     • moved    — it arrived fine, but its date was changed on Transactions,
                  so the other pages count it on a different day.

   Pure: no React, no DOM. */

import { businessDayOnOrBefore } from './upcomingCash.js';
import { payerKey, payerName } from './income.js';
import { parseTxnDate } from './categorize.js';

const DAY = 86400000;
// The ledger can run a day behind the bank.
const GRACE_DAYS = 1;
const startOfDay = d => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const daysBetween = (a, b) => Math.round((startOfDay(a) - startOfDay(b)) / DAY);

/** The two paydays of a month (0-based), mid-month day given. */
function paydaysOf(y, m, midDay) {
  const last = new Date(y, m + 1, 0).getDate();
  return [Math.min(midDay, last), last].map(day => businessDayOnOrBefore(new Date(y, m, day)));
}

/**
 * @param paychecks  computeIncome().paychecks (dated by the day they posted)
 * @param base       baseSalary() output, or null
 * @param since      the first day to check
 * @returns [{ kind: 'off'|'missing'|'moved', payer, expected, arrived (null when missing),
 *             days (arrived − expected), counted ('moved': the day other pages use), amount, t }], newest first
 */
export function paydayWarnings({ paychecks, base, since, today = new Date() }) {
  if (!base || !paychecks?.length) return [];
  const sorted = [...paychecks].sort((a, b) => a.date - b.date);
  const latest = sorted[sorted.length - 1];
  // One employer's schedule: a second payroll source has its own days.
  const mine = sorted.filter(p => payerKey(p.t.description) === payerKey(latest.t.description));
  const payer = payerName(latest.t.description);
  const t0 = startOfDay(today);
  const from = startOfDay(since);

  const landed = new Set();
  const out = [];
  for (const p of mine) {
    const arrived = startOfDay(p.date);
    const near = [-1, 0, 1].flatMap(n => {
      const d = new Date(arrived.getFullYear(), arrived.getMonth() + n, 1);
      return paydaysOf(d.getFullYear(), d.getMonth(), base.day);
    });
    const expected = near.reduce((best, d) => (Math.abs(d - arrived) < Math.abs(best - arrived) ? d : best));
    landed.add(expected.getTime());
    if (arrived < from) continue;
    const row = { payer, expected, arrived, days: daysBetween(arrived, expected), amount: p.amount, t: p.t };
    if (row.days !== 0) out.push({ kind: 'off', ...row });
    const counted = parseTxnDate(p.t.date);
    if (counted && daysBetween(counted, arrived) !== 0) out.push({ kind: 'moved', ...row, counted: startOfDay(counted) });
  }
  // Two missed months means the job ended, not that every payday is late.
  if (!base.stale) {
    const first = startOfDay(mine[0].date);
    for (let y = from.getFullYear(), m = from.getMonth(); new Date(y, m, 1) <= t0; m++) {
      for (const expected of paydaysOf(y, m, base.day)) {
        if (expected < from || expected < first || landed.has(expected.getTime())) continue;
        if (daysBetween(t0, expected) > GRACE_DAYS) out.push({ kind: 'missing', payer, expected, arrived: null, days: null, amount: null, t: null });
      }
    }
  }
  return out.sort((a, b) => (b.arrived || b.expected) - (a.arrived || a.expected));
}

const long = d => d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });

/** One warning as a sentence; `money` formats an amount. */
export function describePayday(w, money) {
  if (w.kind === 'missing') return `${w.payer} paycheck expected ${long(w.expected)} isn’t in your transactions.`;
  const what = `${w.payer} paycheck of ${money(w.amount)}`;
  if (w.kind === 'moved') return `${what} arrived ${long(w.arrived)}, but its date on Transactions is ${long(w.counted)}, so other pages count it then.`;
  const n = Math.abs(w.days);
  return `${what} arrived ${long(w.arrived)}, ${n} day${n === 1 ? '' : 's'} ${w.days > 0 ? 'late' : 'early'} (expected ${long(w.expected)}).`;
}
