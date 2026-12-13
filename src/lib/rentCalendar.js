/* Net rent for the Payment Calendar: the rent you pay less the rent you
   receive (a roommate's or tenant's share), as one figure a month.

   Rent paid is an outflow filed under Rent (category or subcategory); rent
   received is what the Cash Flow page already calls "Rent received". Both are
   counted toward the month whose 1st they land closest to, so rent paid on
   Dec 30 for January, or a roommate paying on the 31st, belongs to January.

   A month with rent already paid shows what actually went out and came in;
   months still to come are projected at the usual amounts on the usual day.

   Pure: no React, no DOM. */

import { isRentReceived } from './cashflowExport.js';
import { parseTxnDate } from './monthFor.js';

const DAY = 86400000;
const round2 = n => Math.round(n * 100) / 100;
const startOfDay = d => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const keyOf = (y, m) => `${y}-${String(m + 1).padStart(2, '0')}`;

function median(xs) {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** The month whose 1st a date is closest to: { y, m } (m 0-based). */
function nearestMonth(d) {
  const days = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  return days - d.getDate() + 1 < d.getDate() - 1
    ? { y: d.getMonth() === 11 ? d.getFullYear() + 1 : d.getFullYear(), m: (d.getMonth() + 1) % 12 }
    : { y: d.getFullYear(), m: d.getMonth() };
}

export const isRentPaid = t => Number(t?.amount) < 0
  && [t.category, t.subcategory].some(c => String(c || '').trim().toLowerCase() === 'rent');

/**
 * @returns null when no rent is paid, else
 *   { months: Map(YYYY-MM -> { paid, received, lastPaid }), offset, paid, received }
 *   offset: the usual day rent goes out, in days from the 1st of its month
 *   (−1 = the last day of the month before); paid / received: usual amounts.
 */
export function detectRent({ transactions, today = new Date() }) {
  const months = new Map();
  const at = key => {
    if (!months.has(key)) months.set(key, { paid: 0, received: 0, lastPaid: null, paidRows: [], receivedRows: [] });
    return months.get(key);
  };
  for (const t of transactions || []) {
    const paid = isRentPaid(t);
    const received = !paid && isRentReceived(t);
    if (!paid && !received) continue;
    const raw = parseTxnDate(t.date);
    if (!raw) continue;
    const date = startOfDay(raw);
    if (date > today) continue;
    const { y, m } = nearestMonth(date);
    const mo = at(keyOf(y, m));
    const amount = Math.abs(Number(t.amount));
    if (paid) {
      mo.paid += amount;
      mo.paidRows.push({ date, amount, offset: Math.round((date - new Date(y, m, 1)) / DAY), txn: t });
      if (!mo.lastPaid || date > mo.lastPaid) mo.lastPaid = date;
    } else {
      mo.received += amount;
      mo.receivedRows.push({ date, amount, txn: t });
    }
  }
  const paidMonths = [...months.entries()].filter(([, v]) => v.paid > 0).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  if (!paidMonths.length) return null;
  const recent = paidMonths.slice(-3);
  // Stopped paying rent (moved, bought): nothing to project.
  if ((startOfDay(today) - recent[recent.length - 1][1].lastPaid) / DAY > 75) return null;
  const offsets = recent.flatMap(([, v]) => v.paidRows.map(r => r.offset));
  const counts = new Map();
  for (const o of offsets) counts.set(o, (counts.get(o) || 0) + 1);
  const offset = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0][0];
  // Rent received counts while it's still coming: in one of the last three paid months.
  const receivedRecent = recent.map(([, v]) => v.received).filter(x => x > 0);
  return {
    months,
    offset,
    paid: round2(median(recent.map(([, v]) => v.paid))),
    received: receivedRecent.length ? round2(median(receivedRecent)) : 0,
  };
}

/**
 * One net-rent event a month from `from` through `until`.
 * @returns [{ date, key, paid, received, net, actual, receivedExpected }]
 *   actual: the rent for that month has gone out (amounts are what happened,
 *   except received, which is the usual figure while it hasn't arrived yet —
 *   receivedExpected says so).
 */
export function projectRent(rent, from, until, today = new Date()) {
  if (!rent) return [];
  const out = [];
  const t0 = startOfDay(today);
  // From the month before, since rent for a month can go out in the one before.
  for (let y = from.getFullYear(), m = from.getMonth() - 1; new Date(y, m, 1) <= addMonth(until); m++) {
    if (m < 0) { m = 11; y--; }
    if (m > 11) { m = 0; y++; }
    const key = keyOf(y, m);
    const mo = rent.months.get(key);
    let ev;
    if (mo && mo.paid > 0) {
      const receivedExpected = mo.received === 0 && rent.received > 0 && new Date(y, m + 1, 0) >= t0;
      const received = mo.received || (receivedExpected ? rent.received : 0);
      ev = { date: mo.lastPaid, key, paid: round2(mo.paid), received: round2(received), actual: true, receivedExpected };
    } else {
      const date = new Date(y, m, 1 + rent.offset);
      // A month gone by without rent going out isn't projected after the fact.
      if (date < t0) continue;
      ev = { date, key, paid: rent.paid, received: rent.received, actual: false, receivedExpected: rent.received > 0 };
    }
    if (ev.date < from || ev.date > until) continue;
    out.push({ ...ev, net: round2(ev.paid - ev.received) });
  }
  return out;
}

function addMonth(d) { return new Date(d.getFullYear(), d.getMonth() + 1, d.getDate()); }

/** "$5,350 paid − $2,200 received = $3,150 net" for a tooltip. */
export function rentDetail(ev, fmt) {
  const parts = [`${fmt(ev.paid)} rent ${ev.actual ? 'paid' : 'due'}`];
  if (ev.received) parts.push(`− ${fmt(ev.received)} received${ev.receivedExpected ? ' (expected)' : ''}`);
  return `${parts.join(' ')} = ${fmt(ev.net)} net`;
}
