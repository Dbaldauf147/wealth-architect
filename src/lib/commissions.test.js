import { describe, it, expect } from 'vitest';
import {
  parseMoney, parseRate, yearForMonth, payMonthOf, parseCommissionRows, earnedByMonth, payouts, payoutFor, paychecksIn, expectedPayouts, dealDisplay, trackerReview,
} from './commissions.js';

const d = s => { const [y, m, day] = s.split('-').map(Number); return new Date(y, m - 1, day); };
const today = d('2026-10-21');

describe('parsing cells', () => {
  it('reads the money the sheet pastes', () => {
    expect(parseMoney('$2,266.00 ')).toBe(2266);
    expect(parseMoney('-')).toBe(null);
    expect(parseMoney('')).toBe(null);
    expect(parseMoney('(12.50)')).toBe(-12.5);
    expect(parseRate('13.60%')).toBeCloseTo(0.136);
  });
});

describe('yearForMonth', () => {
  it('puts a month inside the row’s window', () => {
    // July 2025 → June 2026: July–Dec are 2025, Jan–June 2026.
    expect(yearForMonth(6, d('2025-07-01'), d('2026-06-30'), today)).toBe(2025);
    expect(yearForMonth(2, d('2025-07-01'), d('2026-06-30'), today)).toBe(2026);
  });

  it('takes the later year when the window covers a month twice', () => {
    expect(yearForMonth(3, d('2023-03-01'), d('2024-06-30'), today)).toBe(2024);
  });

  it('puts a month the window only covers once in that year', () => {
    expect(yearForMonth(8, d('2023-03-01'), d('2024-06-30'), today)).toBe(2023);
  });

  it('puts a month outside the window in the year nearest it', () => {
    // Window Jan–Apr 2026, an August value: August 2026 is 4 months past it,
    // August 2025 is 5 before it.
    expect(yearForMonth(7, d('2026-01-01'), d('2026-04-30'), today)).toBe(2026);
  });

  it('with no dates, uses the latest month that is not in the future', () => {
    expect(yearForMonth(8, null, null, today)).toBe(2026);
    expect(yearForMonth(11, null, null, today)).toBe(2025);
  });
});

describe('payouts', () => {
  const rows = [
    { id: 'a', 'Account Name': 'Griffis', 'Project Name': 'Benchmarking', '%': '13.60%', 'Comm Start Date': '7/1/2025', 'Comm End Date': '6/30/2026', August: '$100.00', September: '-', March: '$50.00' },
    { id: 'b', 'Account Name': 'Acme', 'Project Name': 'Audit', 'Comm Start Date': '1/1/2026', 'Comm End Date': '12/31/2026', September: '$1,000.00 ' },
  ];
  const parsed = parseCommissionRows(rows, today);

  it('dates each month and totals the row', () => {
    expect(parsed[0].months).toEqual({ '2025-08': 100, '2026-03': 50 });
    expect(parsed[0].total).toBe(150);
    expect(parsed[0].lastPaid).toBe('2026-03');
    expect(parsed[0].active).toBe(false);
    expect(parsed[1].active).toBe(true);
  });

  it('is paid in the next month-end paycheck', () => {
    expect(payMonthOf('2026-09')).toBe('2026-10');
    expect(payMonthOf('2026-12')).toBe('2027-01');
    const list = payouts(parsed);
    expect(list.map(p => [p.earnedMonth, p.payDate, p.amount])).toEqual([
      ['2025-08', '2025-09-30', 100],
      ['2026-03', '2026-04-30', 50],
      ['2026-09', '2026-10-31', 1000],
    ]);
    expect(payoutFor(list, '2026-10').rows[0]).toMatchObject({ account: 'Acme', amount: 1000 });
    expect(earnedByMonth(parsed)['2026-09']).toBe(1000);
  });
});

describe('paychecksIn', () => {
  it('finds the mid-month and month-end payroll deposits', () => {
    const txns = [
      { date: '10/15/2026', description: 'Summit Energy Se Des:payroll, ID:1', amount: 2663.83 },
      { date: '10/30/2026', description: 'Summit Energy Se Des:payroll, ID:2', amount: 3922.07 },
      { date: '10/25/2026', description: 'Zelle payment from Joo', amount: 2200 },
      { date: '09/30/2026', description: 'Summit Energy Se Des:payroll, ID:3', amount: 4000 },
    ];
    const p = paychecksIn(txns, '2026-10');
    expect(p.midMonth.amount).toBe(2663.83);
    expect(p.monthEnd.amount).toBe(3922.07);
    expect(paychecksIn(txns, '2026-11')).toEqual({ midMonth: null, monthEnd: null });
  });
});

describe('expectedPayouts', () => {
  const row = (account, end, months) => ({ account, project: '', end, months, lastPaid: Object.keys(months).sort().pop() });
  const now = d('2026-10-29');

  it('carries a live contract forward at its last amount, to its Comm End', () => {
    const list = expectedPayouts([
      row('BlackRock', '2027-01-31', { '2026-06': 4180, '2026-07': 1040 }),
      row('Willco', '2026-10-31', { '2026-07': 319.5 }),
    ], now);
    // Aug was paid in September, already past; Sep's arrives in October.
    expect(list.map(p => p.payMonth)).toEqual(['2026-10', '2026-11', '2026-12', '2027-01', '2027-02']);
    expect(list[0]).toMatchObject({ earnedMonth: '2026-09', amount: 1359.5, projected: true });
    expect(list[1].amount).toBe(1359.5);   // October: both
    expect(list[2].amount).toBe(1040);     // November: Willco has ended
  });

  it('keeps months the tracker already records but hasn’t paid', () => {
    const [p] = expectedPayouts([row('Prologis', '2026-09-30', { '2026-09': 595 })], now);
    expect(p).toMatchObject({ payMonth: '2026-10', amount: 595, projected: false });
  });

  it('drops a contract that stopped being entered long ago, whatever its window', () => {
    expect(expectedPayouts([row('Old', '2027-12-31', { '2026-03': 500 })], now)).toEqual([]);
  });
});

describe('dealDisplay', () => {
  const d = (account, project) => dealDisplay({ account, project });
  it('keeps the company and the scope code, drops the contract reference', () => {
    expect(d('Berkeley Partners', 'Berkeley Partners_DB-060425 Amend1_BECS NonRecurring')).toMatchObject({ company: 'Berkeley Partners', scope: 'BECS · one-time', label: 'Berkeley Partners · BECS · one-time' });
    expect(d('BlackRock', 'Blackrock, Inc._MSA KTM-32426_SUSUP_Recurring').label).toBe('BlackRock · SUSUP · recurring');
    expect(d('DivCore Capital (a Blue Owl co.)', 'Divco West Acquisitions, LLC_CA 8/6/26_SUECO_Non-Recurring').scope).toBe('SUECO · one-time');
  });
  it('drops a project that only repeats the company', () => {
    expect(d('Strategic Hotels & Resorts', 'Strategic Hotels')).toMatchObject({ scope: '', label: 'Strategic Hotels & Resorts' });
  });
  it('keeps a plain project title as the scope', () => {
    expect(d('Griffis', 'Benchmarking').label).toBe('Griffis · Benchmarking');
  });
  it('uses the tracker\'s Scope in place of the code, keeping recurring / one-time', () => {
    const t = (project, trackerScope) => dealDisplay({ account: 'BlackRock', project, trackerScope });
    expect(t('Blackrock, Inc._MSA KTM-32426_SUSUP_Recurring', 'Strategic sourcing, Client sends invoices').label).toBe('BlackRock · Strategic sourcing, Client sends invoices · recurring');
    expect(t('Strategic Hotels', 'Benchmarking').scope).toBe('Benchmarking');
    expect(t('Blackrock, Inc._MSA KTM-32426_SUSUP_Recurring', '  ').scope).toBe('SUSUP · recurring');
  });
  it('keeps the full title for tooltips and copes with blanks', () => {
    expect(d('BlackRock', 'Blackrock, Inc._MSA KTM-32426_SUSUP_Recurring').full).toBe('BlackRock · Blackrock, Inc._MSA KTM-32426_SUSUP_Recurring');
    expect(d('', '').label).toBe('—');
  });
});

describe('trackerReview', () => {
  const summary = { 'sb - willco llc': { bfo: 'SB - Willco LLC', scope: 'Strategic sourcing', payment: { status: 'overpaid', actual: 3974, expected: 3407, diff: 567 }, okMonths: ['2026-10', 'bad'] } };
  it('finds the opp by its BFO name, however it is spaced or cased, without passing the name on', () => {
    const r = trackerReview(summary, '  SB -  Willco LLC ');
    expect(r).toEqual({ scope: 'Strategic sourcing', payment: { status: 'overpaid', actual: 3974, expected: 3407, diff: 567 }, okMonths: ['2026-10'] });
  });
  it('is null with no summary, no BFO name, or an opp it does not know', () => {
    expect(trackerReview(null, 'SB - Willco LLC')).toBeNull();
    expect(trackerReview(summary, '')).toBeNull();
    expect(trackerReview(summary, 'Other')).toBeNull();
  });
  it('rides along on each parsed row', () => {
    const [c] = parseCommissionRows([{ 'BFO Name': 'SB - Willco LLC', 'Account Name': 'Willco', 'Comm Start Date': '11/1/2025', 'Comm End Date': '10/31/2026', September: '$315.00' }], new Date(2026, 11, 12), summary);
    expect(c.review.scope).toBe('Strategic sourcing');
    expect(c.months).toEqual({ '2026-09': 315 });
    expect(parseCommissionRows([{ 'Account Name': 'X' }])[0].review).toBeNull();
  });
});
