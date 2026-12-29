/* The money still expected in, on one set of numbers for every page.

   Two kinds of deposit can be seen coming:
     • payroll — priced by the Commissions tab's pay schedule: base salary,
       plus the commission actually due in that month-end paycheck;
     • other regular deposits — a fund paying out every month, say — at their
       usual amount, as detectPaychecks reads it from their history.

   Overshot (and the emails that mirror it) starts from the schedule and adds
   the regular deposits; the Cards calendar starts from the detected deposits
   and prices the payroll ones from the schedule. Both land on the same sum.

   Pure: no React, no DOM. */

import { detectPaychecks, projectPaychecks } from './upcomingCash.js';
import { flowCategory, isMoneyMove, isRentReceived } from './cashflowExport.js';
import { isPayroll } from './commissions.js';
import { payByMonth, commissionRows } from './commissionSchedule.js';
import { score } from './forecastConfidence.js';

const pad = n => String(n).padStart(2, '0');
const keyOf = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
const kindOf = d => (d.getDate() <= 20 ? 'mid' : 'end');
const paidByPayroll = p => p.rows.some(r => isPayroll(r.txn));

/**
 * Regular deposits that aren't payroll, still to come from the start of this
 * month through `months` months. One whose day has gone by without showing up
 * is kept, like a late paycheck; one that has landed this month is not.
 * Rent received is left out (it's projected on its own), and so are moves
 * between accounts, which aren't income.
 * @returns [{ key, date, payer, category, amount }], soonest first
 */
export function regularDeposits({ transactions, incomeCategories, today = new Date(), months = 12 }) {
  const payers = detectPaychecks({ transactions, incomeCategories, today })
    .filter(p => !paidByPayroll(p) && !p.rows.some(r => isRentReceived(r.txn) || isMoneyMove(r.txn)));
  const from = new Date(today.getFullYear(), today.getMonth(), 1);
  const until = new Date(today.getFullYear(), today.getMonth() + months, 0);
  return payers.flatMap(p => projectPaychecks([p], from, until).map(d => ({
    key: keyOf(d.date), date: d.date, payer: d.payer, amount: d.amount,
    category: flowCategory(p.rows[p.rows.length - 1].txn),
  }))).sort((a, b) => a.date - b.date);
}

/**
 * projectPaychecks() with the payroll ones priced from the pay schedule.
 * Left as they are without a commissions table (base alone would be too low),
 * past the schedule's end, or with more than one employer to tell apart.
 *
 * @param projected    projectPaychecks()
 * @param paychecks    detectPaychecks(), what `projected` was made from
 * @param pay          expectedIncomeSchedule() or null
 * @param commissions  the Commissions table
 * @returns the same rows; priced ones carry `scheduled`: the paySchedule row
 *   plus { takeHome, confidence } (how the schedule did on past paydays)
 */
export function priceFromSchedule({ projected, paychecks, pay, commissions, today = new Date() }) {
  const payroll = (paychecks || []).filter(paidByPayroll);
  if (!pay || !commissions?.length || payroll.length !== 1) return projected;
  const past = payByMonth({ rows: commissionRows(commissions, today), paychecks: pay.paychecks, base: pay.base, takeHome: pay.takeHome, range: 'all', today })
    .flatMap(p => p.slots).filter(s => s.actual && s.expected);
  const confidence = Object.fromEntries(['mid', 'end'].map(kind => [kind, score(past.filter(s => s.kind === kind)
    .map(s => ({ projected: s.expected.base + s.expected.commission, actual: s.actual.deposit })))]));
  return projected.map(p => {
    if (p.payer !== payroll[0].payer) return p;
    const kind = kindOf(p.date);
    const row = pay.schedule.find(s => s.kind === kind && keyOf(s.date) === keyOf(p.date));
    return row ? { ...p, amount: row.total, scheduled: { ...row, takeHome: pay.takeHome, confidence: confidence[kind] } } : p;
  });
}
