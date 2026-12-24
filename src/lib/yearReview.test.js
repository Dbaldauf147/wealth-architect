import { describe, it, expect } from 'vitest';
import { wealthYear, portfolioYear } from './yearReview.js';

const t = (date, amount, category, description = 'Shop', account = 'Chase Checking') => ({ date, amount, category, description, account });
const run = (transactions, extra = {}) => wealthYear({ transactions, year: 2026, today: '2026-03-20', ...extra });

describe('wealthYear', () => {
  const ledger = [
    t('1/15/2026', 5000, 'Paycheck', 'Acme Des:payroll'),
    t('1/20/2026', -100, 'Groceries', 'Trader Joes'),
    t('2/20/2026', -50, 'Groceries', 'Trader Joes'),
    t('2/21/2026', 30, 'Groceries', 'Trader Joes refund'),
    t('2/22/2026', -900, 'Travel', 'Delta'),
    t('2/23/2026', -400, 'Transfer', 'Move money'),
    t('2/24/2026', -700, 'Credit Card Payment', 'Autopay'),
    t('2/25/2026', -1000, 'Investments', 'Robinhood'),
  ];

  it('counts income and spending as Cash Flow does: no transfers, card payments or investing', () => {
    const r = run(ledger);
    expect(r).toMatchObject({ income: 5000, spending: 1020, saved: 3980, savingsRate: 80, invested: 1000, purchases: 3 });
    expect(r.topCategories).toEqual([{ name: 'Travel', amount: 900 }, { name: 'Groceries', amount: 120 }]);
    expect(r.biggest).toMatchObject({ name: 'Delta', amount: 900, date: '2026-02-22' });
    expect(r.topMerchants[0]).toMatchObject({ name: 'Trader Joes', count: 2, amount: 150 });
  });

  it('leaves rent out of the biggest expense, but not out of spending', () => {
    const r = run([...ledger, t('3/1/2026', -2500, 'Rent', 'Landlord')]);
    expect(r.spending).toBe(3520);
    expect(r.biggest.name).toBe('Delta');
  });

  it('stops at today, with a month for each so far', () => {
    const r = run([...ledger, t('3/25/2026', -999, 'Travel')]);
    expect(r.months.map(m => m.key)).toEqual(['2026-01', '2026-02', '2026-03']);
    expect(r.spending).toBe(1020);
  });

  it('compares with the same stretch of last year, not all of it', () => {
    const last = [t('1/5/2025', -200, 'Groceries'), t('3/19/2025', -10, 'Groceries'), t('3/21/2025', -5000, 'Travel'), t('11/1/2025', -5000, 'Travel')];
    expect(run([...ledger, ...last]).lastYear.spending).toBe(210);
  });

  it('has nothing to compare with when the ledger starts later', () => {
    expect(run([...ledger, t('3/1/2025', -200, 'Groceries')]).lastYear).toBe(null);
    expect(run([]).hasData).toBe(false);
  });
});

describe('portfolioYear', () => {
  it('separates growth from the money put in', () => {
    const rows = [{ d: '2025-12-31', v: 1000, c: 800 }, { d: '2026-06-01', v: 1700, c: 1300 }];
    expect(portfolioYear(rows, 2026)).toEqual({ from: '2025-12-31', to: '2026-06-01', start: 1000, end: 1700, deposits: 500, growth: 200 });
    expect(portfolioYear([rows[1]], 2026)).toBe(null);
    expect(portfolioYear(rows, 2024)).toBe(null);
  });
});
