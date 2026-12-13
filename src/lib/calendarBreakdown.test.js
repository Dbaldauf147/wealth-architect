import { describe, it, expect } from 'vitest';
import {
  cardPaidBreakdown, cardNextBreakdown, cardTypicalBreakdown, cardFollowingBreakdown, paycheckPaidBreakdown,
  paycheckProjectedBreakdown, rentBreakdown, breakdownSheets, breakdownFilename, linesTotal,
} from './calendarBreakdown.js';
import { detectRent, projectRent } from './rentCalendar.js';

const d = (y, m, day) => new Date(y, m - 1, day);
const charge = (date, amount, description, category = 'Dining') => ({ _date: date, date: `${date.getMonth() + 1}/${date.getDate()}/${date.getFullYear()}`, amount: -amount, description, category, account: 'Chase Sapphire Reserve' });

describe('cardPaidBreakdown', () => {
  const charges = [charge(d(2026, 11, 3), 40, 'Joe’s Pizza'), charge(d(2026, 11, 1), 100, 'Delta'), { ...charge(d(2026, 11, 5), 10, 'Refund'), amount: 10 }];
  const history = [{ card: 'CSR', dateKey: '2026-12-12', actual: { amount: 130, charges } }];

  it('lists the matched charges oldest first, a refund as negative, tying out to the payment', () => {
    const b = cardPaidBreakdown({ card: 'CSR', label: 'Chase Sapphire Reserve', date: d(2026, 12, 12), amount: 130, history });
    expect(b.lines.map(l => [l.description, l.amount])).toEqual([['Delta', 100], ['Joe’s Pizza', 40], ['Refund', -10]]);
    expect(linesTotal(b)).toBe(130);
    expect(b.basis).toBe('items');
    expect(b.note).toBe('These charges add up to the payment.');
  });

  it('says so when no statement matched the payment', () => {
    const b = cardPaidBreakdown({ card: 'CSR', date: d(2026, 10, 12), amount: 99, history });
    expect(b.lines).toEqual([]);
    expect(b.note).toMatch(/No statement/);
  });
});

describe('card projections', () => {
  const entry = {
    card: 'Amazon Prime Card', nextPaymentDate: d(2026, 12, 26), estimatedNextAmount: 748,
    nextPaymentCharges: [charge(d(2026, 12, 2), 700, 'Amazon'), charge(d(2026, 11, 28), 48, 'Whole Foods')],
    statementFrom: d(2026, 11, 26), statementClose: d(2026, 12, 25), statementClosed: false,
    payments: [{ date: d(2026, 9, 26), amount: 700 }, { date: d(2026, 10, 26), amount: 746 }, { date: d(2026, 11, 26), amount: 800 }],
  };
  it('the next bill lists its statement’s charges so far', () => {
    const b = cardNextBreakdown({ entry });
    expect(b.lines.map(l => l.description)).toEqual(['Whole Foods', 'Amazon']);
    expect(linesTotal(b)).toBe(748);
    expect(b.note).toMatch(/so far/);
  });
  it('a later bill lists the three payments it’s the median of', () => {
    const b = cardTypicalBreakdown({ entry, date: d(2027, 1, 26), amount: 746 });
    expect(b.basis).toBe('history');
    expect(b.lines.map(l => l.amount)).toEqual([700, 746, 800]);
  });
});

describe('paychecks', () => {
  it('a deposit is its own line', () => {
    const b = paycheckPaidBreakdown({ payer: 'Summit Energy', date: d(2026, 11, 30), txns: [{ date: '11/30/2026', amount: 5036.73, description: 'Summit Energy payroll', category: 'Income', account: 'BOA' }] });
    expect(b.figure).toBe(5036.73);
    expect(b.lines[0]).toMatchObject({ description: 'Summit Energy payroll', amount: 5036.73 });
  });
  it('a projected one lists the deposits its amount comes from', () => {
    const slot = { basis: [{ date: d(2026, 10, 15), amount: 2664 }, { date: d(2026, 11, 14), amount: 2664 }] };
    const b = paycheckProjectedBreakdown({ payer: 'Summit Energy', date: d(2026, 12, 15), amount: 2664, slot, detail: 'mid-month' });
    expect(b.basis).toBe('history');
    expect(b.lines).toHaveLength(2);
    expect(b.note).toBe('mid-month');
  });
});

describe('rentBreakdown', () => {
  const tx = (date, amount, description, category = 'Rent') => ({ date, amount, description, category, account: 'BOA' });
  const txns = [
    tx('10/1/2026', -5350, 'Zelle to landlord'), tx('10/2/2026', 2200, 'Zelle from roommate', 'Income'),
    tx('11/1/2026', -5350, 'Zelle to landlord'), tx('11/1/2026', 2200, 'Zelle from roommate', 'Income'),
    tx('12/2/2026', -5350, 'Zelle to landlord'), tx('12/1/2026', 2199, 'Zelle from roommate', 'Income'),
  ].map(t => ({ ...t, subcategory: t.amount > 0 ? 'Rent' : '' }));
  const today = d(2026, 12, 13);
  const rent = detectRent({ transactions: txns, today });

  it('a paid month lists what went out and what came in, adding up to the net', () => {
    const [ev] = projectRent(rent, d(2026, 12, 1), d(2026, 12, 31), today);
    const b = rentBreakdown({ rent, ev, monthName: 'December 2026' });
    expect(b.basis).toBe('items');
    expect(b.lines.map(l => l.amount).sort((a, x) => a - x)).toEqual([-2199, 5350]);
    expect(linesTotal(b)).toBe(b.figure);
  });
  it('a month still to come lists the months it’s projected from', () => {
    const ev = projectRent(rent, d(2027, 1, 1), d(2027, 1, 31), today)[0];
    const b = rentBreakdown({ rent, ev, monthName: 'January 2027' });
    expect(b.basis).toBe('history');
    expect(b.lines).toHaveLength(6);
  });
});

describe('breakdownSheets', () => {
  it('a summary and the lines with a running total that ties out', () => {
    const b = { kind: 'card', title: 'Chase Sapphire Reserve', date: d(2026, 12, 12), figure: 140, status: 'Paid', basis: 'items', note: '', lines: [
      { date: d(2026, 11, 1), description: 'Delta', category: 'Travel', account: 'CSR', amount: 100 },
      { date: d(2026, 11, 3), description: 'Pizza', category: 'Dining', account: 'CSR', amount: 40 },
    ] };
    const [summary, items] = breakdownSheets(b);
    expect(summary.rows).toContainEqual(['Ties out', 'Yes']);
    expect(items.name).toBe('Line items');
    expect(items.rows[0]).toEqual(['Date', 'Description', 'Category', 'Account', 'Amount', 'Running total']);
    expect(items.rows[2]).toEqual(['2026-11-03', 'Pizza', 'Dining', 'CSR', 40, 140]);
    expect(items.rows.at(-1)).toEqual(['', '', '', 'Total', 140, '']);
    expect(breakdownFilename(b)).toBe('chase-sapphire-reserve-2026-12-12.xlsx');
  });
  it('an estimate’s sheet is “Based on”, with the median instead of a total', () => {
    const b = { kind: 'paycheck', title: 'Summit', date: d(2026, 12, 15), figure: 2664, status: 'Expected', basis: 'history', note: '', lines: [
      { date: d(2026, 10, 15), description: 'x', category: '', account: '', amount: 2600 },
      { date: d(2026, 11, 14), description: 'x', category: '', account: '', amount: 2664 },
      { date: d(2026, 11, 28), description: 'x', category: '', account: '', amount: 2700 },
    ] };
    const [, sheet] = breakdownSheets(b);
    expect(sheet.name).toBe('Based on');
    expect(sheet.rows.at(-1)).toEqual(['', '', '', 'Middle (median)', 2664, '']);
  });
});

describe('cardFollowingBreakdown', () => {
  const following = {
    date: d(2027, 1, 26), statementFrom: d(2026, 12, 1), statementClose: d(2026, 12, 31), closed: false,
    charges: [charge(d(2026, 12, 9), 120, 'Target'), charge(d(2026, 12, 2), 400, 'Amazon')],
    soFar: 520, rest: 309.6, amount: 829.6, pace: 17.2, daysLeft: 18, paceFrom: 'the 90 days before this statement opened',
  };
  const b = cardFollowingBreakdown({ entry: { card: 'Amazon Prime Card', following }, label: 'Amazon Prime Card' });

  it('lists the charges so far, then the estimate for the days left, adding up to the figure', () => {
    expect(b.lines.map(l => [l.description, l.amount])).toEqual([
      ['Amazon', 400], ['Target', 120], ['Estimate: 18 days left at $17.20 a day', 309.6],
    ]);
    expect(linesTotal(b)).toBe(829.6);
    expect(b.figure).toBe(829.6);
    expect(b.basis).toBe('items');
    expect(b.note).toMatch(/^\$520\.00 charged so far .*Dec 1 – Dec 31.*~\$309\.60 for the 18 days left/);
  });

  it('exports the estimate as its own undated line, and ties out', () => {
    const [summary, sheet] = breakdownSheets(b);
    expect(sheet.rows.at(-2)).toEqual(['', 'Estimate: 18 days left at $17.20 a day', 'Estimate', '', 309.6, 829.6]);
    expect(summary.rows).toContainEqual(['Ties out', 'Yes']);
  });
});

describe('confidence on the breakdown', () => {
  it('something that happened is 100%, and the workbook says so', () => {
    const b = paycheckPaidBreakdown({ payer: 'Summit', date: d(2026, 11, 30), txns: [{ date: '11/30/2026', amount: 100, description: 'x' }] });
    expect(b.confidence).toEqual({ pct: 100, actual: true });
    const [summary] = breakdownSheets(b);
    expect(summary.rows).toContainEqual(['Confidence', '100%']);
  });
  it('a projection carries the figure it was given, or says there isn’t enough history', () => {
    const slot = { basis: [], confidence: { pct: 83, hits: 10, n: 12 } };
    const b = paycheckProjectedBreakdown({ payer: 'Summit', date: d(2026, 12, 15), amount: 2664, slot });
    expect(b.confidence.pct).toBe(83);
    expect(b.confidenceText).toBe('10 of the last 12 paychecks from this payer came within 10% (or $25) of what this method would have projected.');
    const none = paycheckProjectedBreakdown({ payer: 'Summit', date: d(2026, 12, 15), amount: 2664, slot: { basis: [], confidence: null } });
    expect(breakdownSheets(none)[0].rows).toContainEqual(['Confidence', 'Not enough history']);
  });
});
