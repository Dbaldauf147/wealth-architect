import { describe, it, expect } from 'vitest';
import { computeIncome, INVESTMENT_SOURCE, isRentReceived, payerKey, payerName, cadenceOf, monthKeysEnding, splitPaychecks, commissionTakeHome, forecastPayroll } from './income.js';

const tx = (date, amount, category, description, extra = {}) => ({ date, amount, category, description, account: 'Checking', ...extra });
const d = (y, m, day) => new Date(y, m - 1, day);

// Paid every other Friday from Jan 2 2026 up to today (Jun 10); rent from a tenant on the 1st;
// a tax refund once; refunds in spending categories; money moving around.
function ledger() {
  const out = [];
  for (let t = d(2026, 1, 2); t <= d(2026, 6, 9); t = new Date(t.getTime() + 14 * 86400000)) {
    out.push(tx(`${t.getMonth() + 1}/${t.getDate()}/${t.getFullYear()}`, 2000, 'Paycheck', `ACME CORP PAYROLL PPD ID: ${t.getDate()}9921`));
  }
  for (let m = 1; m <= 6; m++) out.push(tx(`${m}/01/2026`, 1500, 'Income', 'Zelle from Tenant', { subcategory: 'Rent' }));
  out.push(tx('04/15/2026', 800, 'Tax Refund/Payment', 'IRS TREAS 310 TAX REF'));
  out.push(tx('03/20/2026', 120, 'Shopping', 'AMAZON REFUND'));            // credit, not income
  out.push(tx('03/05/2026', 5000, 'Transfer', 'From savings'));            // moving money
  out.push(tx('02/05/2026', 3000, 'Investments', 'Brokerage sale'));       // moving money, even in the bucket
  out.push(tx('12/19/2025', 2000, 'Paycheck', 'ACME CORP PAYROLL PPD ID: 19'));   // prior period
  out.push(tx('06/20/2025', 1900, 'Paycheck', 'ACME CORP PAYROLL PPD ID: 20'));   // a year earlier
  return out;
}

describe('computeIncome', () => {
  const keys = monthKeysEnding('2026-06', 6);
  const today = d(2026, 6, 10);
  const r = computeIncome({ transactions: ledger(), incomeCategories: ['Paycheck', 'Income', 'Tax Refund/Payment', 'Investments'], monthKeys: keys, today });
  const m = Object.fromEntries(r.months.map(x => [x.key, x]));

  it('counts only positive amounts in the income bucket, never money moving', () => {
    expect(m['2026-02'].bySource).toEqual({ Paycheck: 4000, 'Income › Rent': 1500 });
    expect(m['2026-03'].total).toBe(2000 * 2 + 1500);
    expect(r.sources.map(s => s.source)).not.toContain('Investments');
  });

  it('reports refunds and credits apart, reconciling to Cash Flow income', () => {
    expect(m['2026-03'].credits).toBe(120);
    expect(m['2026-03'].cashFlowIncome).toBe(m['2026-03'].total + 120);
    expect(r.credits.top[0]).toMatchObject({ description: 'AMAZON REFUND', category: 'Shopping' });
  });

  it('ranks sources and their payers', () => {
    expect(r.sources[0].source).toBe('Paycheck');
    expect(r.sources[0].payers).toHaveLength(1);
    const pay = r.sources[0].payers[0];
    expect(pay.cadence.label).toBe('every two weeks');
    expect(pay.typical).toBe(2000);
    expect(r.sources.find(s => s.source === 'Income › Rent').payers[0].cadence.label).toBe('monthly');
  });

  it('knows what is still to come this month', () => {
    // June so far: paychecks on Jun 5, rent on Jun 1. Next paycheck Jun 19.
    expect(r.current.received).toBe(2000 + 1500);
    expect(r.current.due.map(x => x.date)).toEqual([d(2026, 6, 19)]);
    expect(r.current.projected).toBe(2000 + 1500 + 2000);
  });

  it('compares like for like with the period before', () => {
    // Five complete months (Jan–May) vs Aug–Dec 2025, which only has Dec's paycheck.
    expect(r.summary.completeCount).toBe(5);
    expect(r.summary.prior).toBe(2000);
    expect(r.summary.latest.key).toBe('2026-05');
    expect(m['2026-06'].lastYear).toBe(1900);
  });

  it('marks payroll deposits and payers apart from other income', () => {
    const other = r.deposits.filter(x => !x.payroll);
    expect(other.map(x => x.source).sort()).toEqual([...Array(6).fill('Income › Rent'), 'Tax Refund/Payment']);
    expect(r.deposits.filter(x => x.payroll).every(x => x.source === 'Paycheck')).toBe(true);
    expect(r.payers.find(p => p.source === 'Paycheck').payroll).toBe(true);
    expect(r.payers.find(p => p.source === 'Income › Rent').payroll).toBe(false);
  });

  it('falls back to Cash Flow\'s income categories when the bucket is empty', () => {
    const fb = computeIncome({ transactions: ledger(), incomeCategories: [], monthKeys: keys, today });
    expect(fb.summary.usingDefaults).toBe(true);
    expect(fb.summary.total).toBe(r.summary.total);
  });
});

describe('helpers', () => {
  it('names a payer without its reference numbers', () => {
    expect(payerKey('ACME CORP PAYROLL PPD ID: 12345')).toBe('acme corp payroll');
    expect(payerKey('ACME CORP PAYROLL PPD ID: 99881')).toBe('acme corp payroll');
    const ach = 'Summit Energy Se Des:payroll, ID:CERx5369, Indn:daniel Baldauf, CO ID:x1144 Ppd';
    expect(payerName(ach)).toBe('Summit Energy Se');
    expect(payerKey(ach)).toBe(payerKey('Summit Energy Se Des:payroll, ID:CERx6073, Indn:daniel Baldauf, CO ID:x1144 Ppd'));
    expect(payerName('Bank Int x-XX1526 Td Bank Usa Na')).toBe('Bank Int Td Bank Usa Na');
  });
  it('tells dividends from different holdings apart', () => {
    expect(payerKey('Cash dividend of $34.48 from Costco')).toBe('costco');
    expect(payerKey('Cash dividend of $1.02 from Costco')).toBe('costco');
    expect(payerKey('Cash dividend of $5.00 from Apple')).toBe('apple');
    expect(payerName('Cash dividend of $94.26 from Vug')).toBe('Vug');
  });
  it('trims memos and stray punctuation from a payer name', () => {
    expect(payerName('NY State, Des:nysttaxrfd ID:x6-25, Indn:baldauf,daniel B, CO ID:x3200 Ppd')).toBe('NY State');
    expect(payerName('Zelle payment from, Pat Lee, for, "dinner"; Conf# 123')).toBe('Zelle payment from, Pat Lee');
    expect(payerName('Zelle payment to, Ye Tian Landlord, Conf# mufrht')).toBe('Zelle payment to, Ye Tian Landlord');
  });
  it('reads cadence from the gaps', () => {
    const every = n => Array.from({ length: 6 }, (_, i) => d(2026, 1, 1 + i * n));
    expect(cadenceOf(every(7)).label).toBe('weekly');
    expect(cadenceOf(every(14)).label).toBe('every two weeks');
    expect(cadenceOf([d(2026, 1, 15), d(2026, 1, 31), d(2026, 2, 15), d(2026, 2, 28), d(2026, 3, 15)]).label).toBe('twice a month');
    expect(cadenceOf([d(2026, 1, 1), d(2026, 2, 1), d(2026, 3, 1), d(2026, 4, 1)]).label).toBe('monthly');
    expect(cadenceOf([d(2026, 1, 1), d(2026, 1, 3), d(2026, 3, 1), d(2026, 7, 9)]).label).toBe('irregular');
    expect(cadenceOf([d(2026, 1, 1), d(2026, 2, 1)])).toBeNull();
  });
  it('lists month keys back from an end', () => {
    expect(monthKeysEnding('2026-02', 3)).toEqual(['2025-12', '2026-01', '2026-02']);
  });
});

describe('base salary and commission', () => {
  const pay = (y, m, day, amount) => ({ t: {}, date: d(y, m, day), amount });
  // Mid-month paychecks are plain; month-end ones carry last month's commission.
  const split = splitPaychecks([
    pay(2026, 7, 15, 2700), pay(2026, 7, 31, 7570),
    pay(2026, 8, 14, 2700), pay(2026, 8, 31, 4076),
    pay(2026, 9, 15, 2664), pay(2026, 9, 30, 3922),
    pay(2026, 10, 15, 2664),
  ]);

  it('splits each paycheck at the typical plain one', () => {
    expect(split[1]).toMatchObject({ key: '2026-07', base: 2700, commission: 4870 });
    expect(split[5]).toMatchObject({ base: 2700, commission: 1222 });  // median of the last three mid-months
    expect(split[6]).toMatchObject({ base: 2664, commission: 0 });
  });

  it('shows the split on each month, apart from other income', () => {
    const txns = [
      tx('07/15/2026', 2700, 'Paycheck', 'SUMMIT ENERGY DES:PAYROLL'),
      tx('07/31/2026', 7570, 'Paycheck', 'SUMMIT ENERGY DES:PAYROLL'),
      tx('07/01/2026', 1500, 'Income', 'Zelle from Tenant', { subcategory: 'Rent' }),
    ];
    const r = computeIncome({ transactions: txns, incomeCategories: ['Paycheck', 'Income'], monthKeys: ['2026-07'], today: d(2026, 8, 5) });
    expect(r.months[0].parts).toEqual({ base: 5400, commission: 4870, other: 1500 });
    expect(r.months[0].otherBySource).toEqual({ 'Income › Rent': 1500 });
  });

  it('measures take-home against what the tracker says was paid', () => {
    const rate = commissionTakeHome(split, [{ payMonth: '2026-08', amount: 2000 }, { payMonth: '2026-09', amount: 2000 }], d(2026, 10, 29));
    expect(rate).toBeCloseTo((1376 + 1222) / 4000);
    expect(commissionTakeHome(split, [], d(2026, 10, 29))).toBe(null);
  });

  it('forecasts the paychecks still to come and the commission they carry', () => {
    const f = forecastPayroll({
      paychecks: split,
      payouts: [{ payMonth: '2026-10', earnedMonth: '2026-09', amount: 2000, projected: true, rows: [] }],
      takeHome: 0.5,
      today: d(2026, 10, 29),
      ahead: 2,
    });
    // October: the mid-month check is in, the month-end one isn't.
    expect(f.months[0]).toMatchObject({ key: '2026-10', paychecks: 1, base: 2664, commission: 1000, commissionPreTax: 2000 });
    expect(f.months[1]).toMatchObject({ key: '2026-11', paychecks: 2, base: 5328, commission: 0 });
    expect(f.months).toHaveLength(3);
    expect(f.upcoming[0].takeHome).toBe(1000);
  });

  it('drops a payout once its paycheck has arrived', () => {
    const f = forecastPayroll({ paychecks: split.slice(0, 6), payouts: [{ payMonth: '2026-09', amount: 2000, rows: [] }], today: d(2026, 9, 30) });
    expect(f.upcoming).toEqual([]);
    expect(f.months[0]).toMatchObject({ paychecks: 0, commission: 0 });
  });
});

describe('computeIncome — dividends and interest', () => {
  const keys = monthKeysEnding('2026-06', 6);
  const today = d(2026, 6, 10);
  const txns = [
    ...ledger(),
    tx('03/31/2026', 94.26, 'Income', 'Cash dividend of $94.26 from Vug', { account: 'Brokerage' }),
    tx('03/31/2026', 12.5, 'Income', 'Interest earned', { subcategory: 'Interest' }),
    tx('05/15/2026', 40, 'Dividends', 'VTI DIV'),
    tx('04/30/2026', 8, 'Income', 'Monthly payment', { subcategory: 'Dividends' }),
  ];
  const r = computeIncome({ transactions: txns, incomeCategories: ['Paycheck', 'Income', 'Tax Refund/Payment', 'Dividends'], monthKeys: keys, today });
  const m = Object.fromEntries(r.months.map(x => [x.key, x]));

  it('keeps them out of the monthly buckets and totals', () => {
    expect(m['2026-03'].total).toBe(2000 * 2 + 1500);
    expect(m['2026-03'].parts.other).toBe(1500);
    expect(m['2026-04'].bySource).not.toHaveProperty('Income › Dividends');
    expect(m['2026-05'].bySource).not.toHaveProperty('Dividends');
    expect(r.sources.map(s => s.source)).not.toContain('Dividends');
  });

  it('reports them separately and still reconciles to Cash Flow', () => {
    expect(r.investmentIncome.count).toBe(4);
    expect(r.investmentIncome.total).toBe(154.76);
    expect(m['2026-03'].investmentIncome).toBe(106.76);
    expect(m['2026-03'].cashFlowIncome).toBe(m['2026-03'].total + 120 + 106.76);
  });

  it('counts them as one source when asked, without counting them twice', () => {
    const inc = computeIncome({ transactions: txns, incomeCategories: ['Paycheck', 'Income', 'Tax Refund/Payment', 'Dividends'], monthKeys: keys, today, includeInvestment: true });
    const mi = Object.fromEntries(inc.months.map(x => [x.key, x]));
    expect(mi['2026-03'].parts.other).toBe(1606.76);
    expect(mi['2026-03'].otherBySource[INVESTMENT_SOURCE]).toBe(106.76);
    expect(inc.sources.find(s => s.source === INVESTMENT_SOURCE).total).toBe(154.76);
    expect(inc.deposits.filter(x => x.source === INVESTMENT_SOURCE)).toHaveLength(4);
    expect(inc.investmentIncome.count).toBe(0);
    for (const k of keys) expect(mi[k].cashFlowIncome).toBe(m[k].cashFlowIncome);
  });

  it('never treats a paycheck as interest', () => {
    const pay = tx('06/05/2026', 2000, 'Paycheck', 'SPECIAL INTEREST GROUP PAYROLL PPD ID: 5');
    const r2 = computeIncome({ transactions: [pay], incomeCategories: ['Paycheck'], monthKeys: keys, today });
    expect(r2.investmentIncome.count).toBe(0);
    expect(r2.months.at(-1).total).toBe(2000);
  });
});

describe('computeIncome — rent received', () => {
  const keys = monthKeysEnding('2026-11', 3);
  const today = d(2026, 11, 23);
  const joo = 'Zelle payment from, Joo Yeon Seo, for, "rent"; Conf# abc123';
  const txns = [
    tx('10/15/2026', 2664, 'Paycheck', 'SUMMIT ENERGY DES:PAYROLL'),
    tx('11/13/2026', 2664, 'Paycheck', 'SUMMIT ENERGY DES:PAYROLL'),
    tx('09/01/2026', 2400, 'Rent', joo),
    tx('10/01/2026', 2400, 'Rent', joo),
    tx('11/02/2026', 2200, 'Rent', joo),
    tx('11/02/2026', 200, 'Rent', joo),
    tx('11/02/2026', -5510.15, 'Rent', 'Zelle payment to, Ye Tian Landlord, for, "rent"'),
    tx('11/05/2026', 60, 'Travel', 'Enterprise Rent-A-Car refund'),
    tx('11/06/2026', 900, '', 'Zelle payment from, Sam, for, "rent"'),
    tx('11/07/2026', 500, 'Transfer', 'Zelle payment from, Me, for, "rent"'),
  ];
  const r = computeIncome({ transactions: txns, incomeCategories: ['Paycheck', 'Income'], monthKeys: keys, today });
  const m = Object.fromEntries(r.months.map(x => [x.key, x]));

  it('counts rent coming in as income even though Rent is not in the bucket', () => {
    expect(m['2026-11'].bySource).toEqual({ Paycheck: 2664, 'Rent received': 3300 });
    expect(m['2026-11'].parts.other).toBe(3300);
    expect(m['2026-10'].total).toBe(2664 + 2400);
    expect(r.sources.find(s => s.source === 'Rent received').payers[0].name).toBe('Zelle payment from, Joo Yeon Seo');
  });

  it('leaves rent paid, refunds that merely mention rent, and transfers alone', () => {
    expect(r.credits.top.map(c => c.description)).toEqual(['Enterprise Rent-A-Car refund']);
    expect(isRentReceived(txns[6])).toBe(false);
    expect(isRentReceived(txns[9])).toBe(false);
    expect(m['2026-11'].cashFlowIncome).toBe(2664 + 3300 + 60);
  });
});

describe('a paycheck picked for another month', () => {
  // Posted Nov 30 with the commission in it, counted in December.
  const pay = (date, amount, extra) => tx(date, amount, 'Paycheck', 'ACME DES:PAYROLL', extra);
  const txns = [
    pay('10/15/2026', 2664), pay('10/30/2026', 4664), pay('11/13/2026', 2664),
    pay('12/1/2026', 5064, { originalDate: '11/30/2026' }), pay('12/15/2026', 2664),
  ];
  const today = d(2026, 12, 29);
  const r = computeIncome({ transactions: txns, incomeCategories: ['Paycheck'], monthKeys: monthKeysEnding('2026-12', 3), today });

  it('reports in the picked month but keeps its payday', () => {
    expect(r.months.map(m => m.total)).toEqual([7328, 2664, 7728]);
    expect(r.months[2].parts).toMatchObject({ base: 5328, commission: 2400 });
    const p = r.paychecks.find(x => x.amount === 5064);
    expect(p.key).toBe('2026-12');
    expect(p.date.getMonth()).toBe(10);
  });
  it('still sets the take-home rate against November’s commission', () => {
    expect(commissionTakeHome(r.paychecks, [{ payMonth: '2026-11', amount: 4000 }, { payMonth: '2026-12', amount: 9000 }], today)).toBeCloseTo(0.6);
  });
  it('leaves December’s month-end paycheck still to come', () => {
    const f = forecastPayroll({ paychecks: r.paychecks, payouts: [{ payMonth: '2026-12', amount: 1000, rows: [] }], takeHome: 0.6, today, ahead: 1 });
    expect(f.months[0]).toMatchObject({ paychecks: 1, base: 2664, commission: 600 });
  });
});
