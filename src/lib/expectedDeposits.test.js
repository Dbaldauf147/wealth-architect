import { describe, it, expect } from 'vitest';
import { regularDeposits, priceFromSchedule } from './expectedDeposits.js';
import { expectedIncomeSchedule, currentMonthProjection } from './overIncomeAlert.js';
import { expectedIncomeMonths, subtractRent } from './overshot.js';
import { monthOutlook } from './monthOutlook.js';
import { DEFAULT_TAKE_HOME } from './income.js';
import { monthSoFar } from './weeklySummary.js';
import { detectPaychecks, projectPaychecks } from './upcomingCash.js';
import { paycheckScheduledBreakdown, linesTotal } from './calendarBreakdown.js';

const tx = (date, amount, category, description) => ({ date, amount, category, description, account: 'Checking' });
const today = new Date(2026, 11, 29, 12);
const incomeCategories = ['Paycheck', 'Income'];
// Jun–Nov complete, December in progress on the 29th: the month-end paycheck
// and the fund's payout are both still to come. Past month-end paychecks
// carried 2,000 of commission; the one due carries 1,000 pre-tax.
function ledger() {
  const out = [];
  for (const m of [6, 7, 8, 9, 10, 11, 12]) {
    out.push(tx(`${m}/2/2026`, -1000, 'Rent', 'Landlord'));
    out.push(tx(`${m}/3/2026`, 400, 'Rent', 'Zelle from Roommate for rent'));
    out.push(tx(`${m}/15/2026`, 3000, 'Paycheck', 'ACME PAYROLL'));
    if (m === 12) continue;
    out.push(tx(`${m}/28/2026`, 325, 'Income', 'HIGH YIELD FUND PAYOUT'));
    out.push(tx(`${m}/30/2026`, 5000, 'Paycheck', 'ACME PAYROLL'));
  }
  return out;
}
const commissions = [{ account: 'Beta', project: 'Solar', end: '2026-11-30', lastPaid: '2026-11', months: { '2026-11': 1000 } }];
const args = { transactions: ledger(), incomeCategories, commissions, today };

describe('regularDeposits', () => {
  it('finds the monthly deposit still due, without payroll or rent received', () => {
    const d = regularDeposits({ ...args, months: 2 });
    expect(d.map(x => [x.key, x.amount, x.category])).toEqual([['2026-12', 325, 'Income'], ['2027-01', 325, 'Income']]);
  });
  it('drops this month’s once it has landed', () => {
    const landed = [...ledger(), tx('12/28/2026', 325, 'Income', 'HIGH YIELD FUND PAYOUT')];
    expect(regularDeposits({ ...args, transactions: landed, months: 2 }).map(x => x.key)).toEqual(['2027-01']);
  });
  it('ignores one-off income', () => {
    const more = [...ledger(), tx('12/5/2026', 900, 'Income', 'Sold a bike')];
    expect(regularDeposits({ ...args, transactions: more, months: 1 })).toHaveLength(1);
  });
});

describe('the pages agree on what is still to come', () => {
  const pay = expectedIncomeSchedule(args);
  const paychecks = detectPaychecks({ transactions: ledger(), incomeCategories, today });
  const priced = priceFromSchedule({
    projected: projectPaychecks(paychecks, new Date(2026, 11, 1), new Date(2027, 0, 31)), paychecks, pay, commissions, today,
  });
  const rows = expectedIncomeMonths({ schedule: pay.schedule, deposits: pay.deposits, months: 6 });
  const cards = key => priced.filter(p => `${p.date.getFullYear()}-${String(p.date.getMonth() + 1).padStart(2, '0')}` === key).reduce((s, p) => s + p.amount, 0);

  it('Cards, Overshot’s chart, its month panel, the alert and the email', () => {
    const due = rows[0].expected;
    expect(due).toBeCloseTo(3000 + 1000 * DEFAULT_TAKE_HOME + 325, 2);
    expect(rows[0].other).toBe(325);
    expect(cards('2026-12')).toBeCloseTo(due, 2);
    expect(cards('2027-01')).toBeCloseTo(rows[1].expected, 2);
    const o = monthOutlook(args);
    expect(o.stillDue).toBeCloseTo(due, 2);
    expect(o.income.projected).toBeCloseTo(3400 + due, 2);
    expect(o.income.rows.find(r => r.name === 'Income')).toMatchObject({ actual: 0, projected: 325 });
    const alert = currentMonthProjection(args);
    expect(alert.stillDue).toBeCloseTo(due, 2);
    expect(alert.paychecksDue.reduce((s, d) => s + d.total, 0)).toBeCloseTo(due, 2);
    const e = monthSoFar(args).expected;
    expect(e.stillDue).toBeCloseTo(due, 2);
    expect(e.base + e.commission + e.other).toBeCloseTo(due, 2);
  });
  it('the chip’s lines add up to its amount', () => {
    const p = priced.find(x => x.scheduled?.kind === 'end');
    const b = paycheckScheduledBreakdown({ payer: p.payer, date: p.date, scheduled: p.scheduled, detail: '' });
    expect(linesTotal(b)).toBe(p.amount);
    expect(b.figure).toBe(p.amount);
    expect(b.lines.map(l => l.description)).toEqual(['Base salary', 'Commission: Beta · Solar (after tax)']);
  });
  it('keeps the usual deposit when there is no commissions table to price from', () => {
    const projected = projectPaychecks(paychecks, new Date(2026, 11, 1), new Date(2026, 11, 31));
    expect(priceFromSchedule({ projected, paychecks, pay, commissions: [], today })).toBe(projected);
    expect(projected.find(p => p.payer.toLowerCase().includes('acme')).amount).toBe(5000);
  });
  it('takes next month’s rent out of other income last', () => {
    const e = [{ key: '2027-01', base: 100, commission: 50, other: 325, expected: 475 }];
    const months = [{ key: '2026-12', partial: true, income: 1000, spending: 500, rent: 200 }];
    expect(subtractRent({ months, buckets: {}, expected: e, projection: null }).expected[0]).toMatchObject({ base: 0, commission: 0, other: 275, expected: 275 });
  });
});
