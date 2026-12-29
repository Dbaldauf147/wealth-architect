/* What a Payment Calendar chip is made of, for the panel that opens when one
   is clicked and the workbook it downloads.

   Every chip resolves to one shape:
     { kind: 'card' | 'paycheck' | 'rent', title, date, figure, status,
       basis: 'items' | 'history', note, lines: [{ date, description,
       category, account, amount }] }

   basis 'items': the lines add up to the figure (a paid bill's charges, a
   deposit, a month's rent in and out). basis 'history': the figure is an
   estimate and the lines are the past amounts it was worked out from — they
   don't sum to it, and the panel says how it was derived instead.

   A line's amount is signed by what it does to the figure: a card charge is
   positive (it's owed), a refund negative; rent paid positive, rent received
   negative.

   Pure: no React, no DOM. */

import { parseTxnDate } from './monthFor.js';
import { ACTUAL, score, rentTrials, describeConfidence } from './forecastConfidence.js';

const BILLS = 'bills on this card';
const withConfidence = (b, confidence, noun) => ({ ...b, confidence, confidenceText: describeConfidence(confidence, noun) });

const round2 = n => Math.round(n * 100) / 100;
const money = n => `$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pad = n => String(n).padStart(2, '0');
export const dayKey = d => (d ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` : '');
const dateOf = t => t?._date || parseTxnDate(t?.date);
const median = xs => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

const txnLine = (t, amount) => ({
  date: dateOf(t),
  description: t.description || '',
  category: t.category || '',
  account: t.account || '',
  amount: round2(amount),
});

const byDate = lines => [...lines].sort((a, b) => (a.date || 0) - (b.date || 0));

/** The line total, for basis 'items'. */
export function linesTotal(b) {
  return round2((b?.lines || []).reduce((s, l) => s + l.amount, 0));
}

/**
 * A paid card bill: the run of charges Payment History matched to it.
 * @param history  the Cards page's payment history rows ({ card, dateKey, actual: { amount, charges, matched, near, basis } })
 */
export function cardPaidBreakdown({ card, label, date, amount, history }) {
  const key = dayKey(date);
  const rows = (history || []).filter(h => h.card === card && h.dateKey === key);
  const h = rows.find(r => Math.abs((r.actual?.amount || 0) - amount) < 0.01) || rows[0];
  const charges = h?.actual?.charges || [];
  const lines = byDate(charges.map(t => txnLine(t, -Number(t.amount))));
  const b = { kind: 'card', title: label || card, date, figure: round2(amount), status: 'Paid', basis: 'items', lines };
  const total = linesTotal(b);
  b.note = !h
    ? 'No statement was matched to this payment.'
    : !lines.length
      ? 'No run of charges adds up to this payment.'
      : Math.abs(total - b.figure) <= 0.01
        ? 'These charges add up to the payment.'
        : `These charges come to ${money(total)}, ${money(b.figure - total)} ${total < b.figure ? 'under' : 'over'} the payment (interest, fees or a charge not in your transactions).`;
  return withConfidence(b, ACTUAL, BILLS);
}

/** The next bill: the charges on the statement feeding it, so far. */
export function cardNextBreakdown({ entry, label }) {
  const lines = byDate((entry.nextPaymentCharges || []).map(t => txnLine(t, -Number(t.amount))));
  const short = d => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  const window = entry.statementFrom && entry.statementClose
    ? ` (${short(entry.statementFrom)} – ${short(entry.statementClose)})`
    : '';
  return withConfidence({
    kind: 'card', title: label || entry.card, date: entry.nextPaymentDate, figure: round2(entry.estimatedNextAmount),
    status: 'Projected', basis: 'items', lines,
    note: entry.statementClosed
      ? `The charges on the statement this payment covers${window}. It has closed, so this is the bill.`
      : `The charges on the statement this payment covers${window}, so far. More can land before it closes.`,
  }, entry.nextConfidence, BILLS);
}

/**
 * The bill after the next one: the charges on its statement (open now) so far,
 * and one estimated line for the days left at the card's recent pace.
 * @param entry  a buildCardSchedule entry with `following`
 */
export function cardFollowingBreakdown({ entry, label }) {
  const f = entry.following;
  const short = d => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  const lines = byDate(f.charges.map(t => txnLine(t, -Number(t.amount))));
  if (f.rest > 0) {
    lines.push({
      date: null,
      description: `Estimate: ${f.daysLeft} day${f.daysLeft === 1 ? '' : 's'} left at ${money(f.pace)} a day`,
      category: 'Estimate', account: '', amount: f.rest,
    });
  }
  return withConfidence({
    kind: 'card', title: label || entry.card, date: f.date, figure: f.amount,
    status: f.rest > 0 ? 'Projected (so far + estimate)' : 'Projected', basis: 'items', lines,
    note: `${money(f.soFar)} charged so far on the statement it pays (${short(f.statementFrom)} – ${short(f.statementClose)}), plus ~${money(f.rest)} for the ${f.daysLeft} days left, at your pace on this card over ${f.paceFrom}.`,
  }, f.confidence, BILLS);
}

/** A later bill at the card's usual amount: the last three payments it's the median of. */
export function cardTypicalBreakdown({ entry, label, date, amount }) {
  const recent = (entry.payments || []).slice(-3);
  return withConfidence({
    kind: 'card', title: label || entry.card, date, figure: round2(amount), status: 'Projected (usual bill)', basis: 'history',
    lines: recent.map(p => ({ date: p.date, description: 'Payment', category: 'Credit card payment', account: entry.card, amount: round2(p.amount) })),
    note: `The middle of the last ${recent.length} payments. That statement hasn’t opened yet, so there are no charges to list.`,
  }, entry.typicalConfidence, BILLS);
}

/** A deposit that landed. */
export function paycheckPaidBreakdown({ payer, date, txns }) {
  const lines = byDate((txns || []).map(t => txnLine(t, Number(t.amount))));
  return withConfidence({ kind: 'paycheck', title: payer, date, figure: linesTotal({ lines }), status: 'Deposited', basis: 'items', lines, note: '' }, ACTUAL, 'paychecks');
}

/** A paycheck still to come: the recent deposits its amount comes from. */
export function paycheckProjectedBreakdown({ payer, date, amount, slot, detail }) {
  const lines = byDate((slot?.basis || []).map(r => ({
    date: r.date, description: r.description || payer, category: r.category || '', account: r.account || '', amount: round2(r.amount),
  })));
  return withConfidence(
    { kind: 'paycheck', title: payer, date, figure: round2(amount), status: 'Expected', basis: 'history', lines, note: detail || '' },
    slot?.confidence ?? null, 'paychecks from this payer',
  );
}

/** A payroll deposit priced from the Commissions tab's pay schedule: base, plus what each deal brings after tax. */
export function paycheckScheduledBreakdown({ payer, date, scheduled, detail }) {
  const s = scheduled;
  const deals = (s.rows || []).filter(r => r.amount);
  const rate = s.commissionPreTax ? s.commissionTakeHome / s.commissionPreTax : 0;
  const lines = [{ date: null, description: 'Base salary', category: 'Payroll', account: '', amount: round2(s.base) }];
  for (const r of deals) {
    lines.push({ date: null, description: `Commission: ${[r.account, r.project].filter(Boolean).join(' · ') || 'deal'} (after tax)`, category: 'Payroll', account: '', amount: round2(r.amount * rate) });
  }
  // Rounding each deal can leave a cent; the commission line it belongs to takes it.
  const off = round2(s.total - linesTotal({ lines }));
  if (off) {
    if (deals.length && Math.abs(off) < 1) lines[lines.length - 1].amount = round2(lines[lines.length - 1].amount + off);
    else lines.push({ date: null, description: 'Commission (after tax)', category: 'Payroll', account: '', amount: off });
  }
  return withConfidence({ kind: 'paycheck', title: payer, date, figure: round2(s.total), status: 'Expected', basis: 'items', lines, note: detail || '' }, s.confidence ?? null, 'paychecks on this schedule');
}

/**
 * A month's net rent. Paid: what went out and came in, plus the usual
 * received figure while that hasn't arrived. Due: the last three months'
 * payments and receipts it's projected from.
 * @param rent  detectRent's result; ev: one of projectRent's events
 */
export function rentBreakdown({ rent, ev, monthName }) {
  const title = `Rent for ${monthName}`;
  if (ev.actual) {
    const mo = rent.months.get(ev.key) || { paidRows: [], receivedRows: [] };
    const lines = [
      ...mo.paidRows.map(r => (r.txn ? txnLine(r.txn, r.amount) : { date: r.date, description: 'Rent paid', category: 'Rent', account: '', amount: round2(r.amount) })),
      ...mo.receivedRows.map(r => (r.txn ? txnLine(r.txn, -r.amount) : { date: r.date, description: 'Rent received', category: 'Rent', account: '', amount: round2(-r.amount) })),
    ];
    if (ev.receivedExpected) {
      lines.push({ date: null, description: 'Rent received — not in yet (usual amount)', category: 'Rent', account: '', amount: round2(-ev.received) });
    }
    return withConfidence({
      kind: 'rent', title, date: ev.date, figure: round2(ev.net), status: 'Paid', basis: 'items', lines: byDate(lines),
      note: ev.receivedExpected ? 'Rent received hasn’t come in yet, so its usual amount stands in.' : 'Rent paid less rent received.',
    }, ev.receivedExpected ? score(rentTrials(rent.months)) : ACTUAL, 'months of rent');
  }
  const recent = [...rent.months.entries()].filter(([, v]) => v.paid > 0).sort((a, b) => (a[0] < b[0] ? -1 : 1)).slice(-3);
  const lines = recent.flatMap(([, mo]) => [
    ...mo.paidRows.map(r => (r.txn ? txnLine(r.txn, r.amount) : { date: r.date, description: 'Rent paid', category: 'Rent', account: '', amount: round2(r.amount) })),
    ...mo.receivedRows.map(r => (r.txn ? txnLine(r.txn, -r.amount) : { date: r.date, description: 'Rent received', category: 'Rent', account: '', amount: round2(-r.amount) })),
  ]);
  return withConfidence({
    kind: 'rent', title, date: ev.date, figure: round2(ev.net), status: 'Due', basis: 'history', lines: byDate(lines),
    note: `The usual rent paid (${money(ev.paid)}) less the usual rent received (${money(ev.received)}): the middle of the last ${recent.length} months, which are listed here.`,
  }, score(rentTrials(rent.months)), 'months of rent');
}

/** The workbook: a summary sheet, then the lines with a running total. */
export function breakdownSheets(b) {
  const items = b.basis === 'items';
  const rows = [['Date', 'Description', 'Category', 'Account', 'Amount', ...(items ? ['Running total'] : [])]];
  let running = 0;
  for (const l of b.lines) {
    running = round2(running + l.amount);
    rows.push([dayKey(l.date), l.description, l.category, l.account, l.amount, ...(items ? [running] : [])]);
  }
  if (items) rows.push(['', '', '', 'Total', running, '']);
  else if (b.lines.length) rows.push(['', '', '', 'Middle (median)', round2(median(b.lines.map(l => l.amount))), '']);

  const summary = [
    ['Item', b.title],
    ['Date', dayKey(b.date)],
    ['Status', b.status],
    ['Amount', b.figure],
    ['Lines', b.lines.length],
  ];
  if (items) {
    summary.push(['Lines total', running]);
    summary.push(['Ties out', Math.abs(running - b.figure) <= 0.01 ? 'Yes' : 'No']);
  }
  if (b.confidenceText) {
    summary.push(['Confidence', b.confidence ? `${b.confidence.pct}%` : 'Not enough history']);
    summary.push(['Confidence basis', b.confidenceText]);
  }
  if (b.note) summary.push(['Note', b.note]);
  return [
    { name: 'Summary', rows: summary },
    { name: items ? 'Line items' : 'Based on', rows },
  ];
}

export function breakdownFilename(b) {
  const slug = String(b.title || b.kind).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || b.kind;
  return `${slug}-${dayKey(b.date) || 'calendar'}.xlsx`;
}
