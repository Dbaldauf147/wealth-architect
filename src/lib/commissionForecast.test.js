import { describe, it, expect } from 'vitest';
import { monthForecast, monthKeyFrom, paycheckActual, statementGap, renderCommissionForecastEmail } from './commissionForecast.js';

const d = s => { const [y, m, day] = s.split('-').map(Number); return new Date(y, m - 1, day); };
const today = d('2026-12-10');

// Recurring deal: last recorded Nov 2026, runs to Jun 2027 → projected at $1,014.
// One-time deal: recorded for Nov 2026 only → paid in Dec, nothing in Jan.
// Ended deal: stopped in 2025.
const commissions = [
  { account: 'Prologis', project: 'Prologis_MSA 1_SUSUP Recurring', start: '2026-01-01', end: '2027-06-30', months: { '2026-10': 1014, '2026-11': 1014 }, lastPaid: '2026-11' },
  { account: 'Berkeley Partners', project: 'Berkeley Partners_DB-060425_BECS NonRecurring', start: '2026-01-01', end: '2026-11-30', months: { '2026-11': 1759.5 }, lastPaid: '2026-11' },
  { account: 'Willco', project: 'Willco', start: '2025-01-01', end: '2025-06-30', months: { '2025-05': 360 }, lastPaid: '2025-05' },
];

describe('monthKeyFrom', () => {
  it('shifts across the year end', () => {
    expect(monthKeyFrom(today)).toBe('2026-12');
    expect(monthKeyFrom(today, 1)).toBe('2027-01');
  });
});

describe('monthForecast', () => {
  it('lists this month’s paycheck deal by deal, recorded, biggest first', () => {
    const f = monthForecast(commissions, '2026-12', today);
    expect(f.earnedMonth).toBe('2026-11');
    expect(f.deals.map(x => x.company)).toEqual(['Berkeley Partners', 'Prologis']);
    expect(f.deals.every(x => !x.projected)).toBe(true);
    expect(f.total).toBe(2773.5);
    expect(f.recorded).toBe(2773.5);
    expect(f.projected).toBe(0);
    expect(f.deals[1].scope).toBe('SUSUP · recurring');
  });

  it('projects next month from each live deal’s last recorded month', () => {
    const f = monthForecast(commissions, '2027-01', today);
    expect(f.earnedMonth).toBe('2026-12');
    expect(f.payDate).toBe('2027-01-29'); // Jan 31 2027 is a Sunday
    expect(f.deals).toHaveLength(1);
    expect(f.deals[0]).toMatchObject({ company: 'Prologis', amount: 1014, projected: true });
    expect(f.total).toBe(1014);
    expect(f.projected).toBe(1014);
  });

  it('is empty, not missing, when nothing is due', () => {
    const f = monthForecast(commissions, '2027-09', today);
    expect(f.deals).toEqual([]);
    expect(f.total).toBe(0);
    expect(f.earnedMonth).toBe('2027-08');
  });
});

describe('renderCommissionForecastEmail', () => {
  it('names every deal and the total', () => {
    const { subject, html, text } = renderCommissionForecastEmail(monthForecast(commissions, '2026-12', today), { siteUrl: 'https://x.test' });
    expect(subject).toBe('December 2026 expected commission: $2,773.50');
    expect(html).toContain('Berkeley Partners');
    expect(html).toContain('$1,759.50');
    expect(html).toContain('Total · 2 deals');
    expect(html).toContain('https://x.test/#commissions');
    expect(text).toContain('Total: $2,773.50');
  });

  it('says so when nothing is expected', () => {
    const { html } = renderCommissionForecastEmail(monthForecast(commissions, '2027-09', today));
    expect(html).toContain('expects no commission');
  });

  it('escapes deal names', () => {
    const f = monthForecast([{ account: '<b>A&B</b>', project: '', end: '2027-06-30', months: { '2026-11': 5 }, lastPaid: '2026-11' }], '2026-12', today);
    expect(renderCommissionForecastEmail(f).html).toContain('&lt;b&gt;A&amp;B&lt;/b&gt;');
  });
});

describe('monthForecast for a paycheck already paid', () => {
  it('reads what the tracker recorded for that month', () => {
    const f = monthForecast(commissions, '2026-11', today);
    expect(f.earnedMonth).toBe('2026-10');
    expect(f.deals.map(x => [x.company, x.amount, x.projected])).toEqual([['Prologis', 1014, false]]);
    expect(f.total).toBe(1014);
  });
});

describe('paycheckActual', () => {
  const nov = monthForecast(commissions, '2026-11', today);   // payday Mon Nov 30, gone by
  const dec = monthForecast(commissions, '2026-12', today);   // payday Thu Dec 31, ahead
  const mid = { date: d('2026-11-14'), amount: 2663.83, base: 2663.83, commission: 0 };
  const end = { date: d('2026-11-30'), amount: 3300, base: 2663.83, commission: 636.17 };

  it('is actual once the month-end deposit is on record, with the gap to expected', () => {
    const a = paycheckActual(nov, [mid, end], 0.6, today);
    expect(a.status).toBe('actual');
    expect(a.expectedTakeHome).toBe(608.4);
    expect(a.actual).toMatchObject({ deposit: 3300, base: 2663.83, commission: 636.17 });
    expect(a.diff).toBe(27.77);
  });

  it('is missing when payday has passed with only the mid-month deposit', () => {
    expect(paycheckActual(nov, [mid], 0.6, today)).toMatchObject({ status: 'missing', actual: null });
  });

  it('is expected while payday is still ahead', () => {
    expect(paycheckActual(dec, [mid, end], 0.6, today).status).toBe('expected');
  });

  it('is unknown for a payday before the earliest paycheck on record', () => {
    const later = { date: d('2026-12-01'), amount: 2663.83, base: 2663.83, commission: 0 };
    expect(paycheckActual(nov, [later], 0.6, today).status).toBe('unknown');
  });

  it('is unknown with no paychecks to compare against', () => {
    expect(paycheckActual(nov, [], 0.6, today).status).toBe('unknown');
  });
});

describe('monthForecast deal status: expected vs actual', () => {
  it('a recorded deal is actual, expected from its previous recorded month', () => {
    const f = monthForecast(commissions, '2026-12', today);
    const prologis = f.deals.find(x => x.company === 'Prologis');
    expect(prologis).toMatchObject({ status: 'actual', expected: 1014, actual: 1014, diff: 0 });
  });

  it('a deal new this month has an actual but nothing to have expected', () => {
    const f = monthForecast(commissions, '2026-12', today);
    expect(f.deals.find(x => x.company === 'Berkeley Partners')).toMatchObject({ status: 'actual', expected: null, actual: 1759.5, diff: null });
  });

  it('a projected deal is expected while payday is ahead', () => {
    const f = monthForecast(commissions, '2027-01', today);
    expect(f.deals.find(x => x.company === 'Prologis')).toMatchObject({ status: 'expected', expected: 1014, actual: null, diff: null });
  });

  it('a projected deal is missing once payday passes without a tracker figure', () => {
    const f = monthForecast(commissions, '2027-01', d('2027-01-30'));   // payday Fri Jan 29
    expect(f.deals.find(x => x.company === 'Prologis').status).toBe('missing');
  });

  it('shows the gap when the recorded amount differs from the month before', () => {
    const changed = [{ ...commissions[0], months: { '2026-10': 1000, '2026-11': 1014 } }];
    const f = monthForecast(changed, '2026-12', today);
    expect(f.deals[0]).toMatchObject({ expected: 1000, actual: 1014, diff: 14 });
  });
});

describe('monthForecast with the tracker\'s review of the opp', () => {
  const review = { scope: 'Strategic sourcing, Client sends invoices', payment: { status: 'overpaid', actual: 3974, expected: 3407, diff: 567 }, okMonths: ['2026-12'] };
  const reviewed = [{ ...commissions[0], review }, ...commissions.slice(1)];

  it('names the deal by the opp\'s Scope instead of the scope code', () => {
    const f = monthForecast(reviewed, '2026-12', today);
    expect(f.deals.find(x => x.company === 'Prologis')).toMatchObject({ scope: 'Strategic sourcing, Client sends invoices · recurring', payment: review.payment });
    expect(f.deals.find(x => x.company === 'Berkeley Partners')).toMatchObject({ scope: 'BECS · one-time', payment: null });
  });

  it('checks off a month marked OK on the tracker, even once payday has passed with no figure', () => {
    // Dec 2026 earned → Jan 2027 paycheck, projected; payday gone by.
    const f = monthForecast(reviewed, '2027-01', d('2027-01-30'));
    expect(f.deals.find(x => x.company === 'Prologis')).toMatchObject({ status: 'ok', actual: null, expected: 1014 });
    // Nov 2026 isn't marked: Dec's paycheck stays actual.
    expect(monthForecast(reviewed, '2026-12', today).deals.find(x => x.company === 'Prologis').status).toBe('actual');
  });
});

describe('statementGap', () => {
  const act = (expectedTakeHome, commission) => ({ status: 'actual', expectedTakeHome, actual: { commission }, diff: Math.round((commission - expectedTakeHome) * 100) / 100 });

  it('flags a paycheck carrying far more than the tracker accounts for', () => {
    // November 2026: tracker $294.74 take-home, paycheck carried $2,372.90.
    expect(statementGap(act(294.74, 2372.9), 0.58)).toEqual({ takeHome: 2078.16, preTax: 3583.03 });
  });

  it('flags commission paid with nothing in the tracker', () => {
    expect(statementGap(act(0, 450), 0.6)).toEqual({ takeHome: 450, preTax: 750 });
  });

  it('ignores the normal swing in withholding', () => {
    expect(statementGap(act(608.4, 636.17), 0.6)).toBeNull();
    expect(statementGap(act(2000, 2400), 0.6)).toBeNull();   // +$400, under 25%
    expect(statementGap(act(0, 80), 0.6)).toBeNull();        // under $100
  });

  it('ignores a shortfall and anything not yet landed', () => {
    expect(statementGap(act(2000, 500), 0.6)).toBeNull();
    expect(statementGap({ status: 'expected', expectedTakeHome: 500, actual: null, diff: null }, 0.6)).toBeNull();
    expect(statementGap({ status: 'missing', expectedTakeHome: 500, actual: null, diff: null }, 0.6)).toBeNull();
  });
});
