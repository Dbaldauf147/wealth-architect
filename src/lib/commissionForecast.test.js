import { describe, it, expect } from 'vitest';
import { monthForecast, monthKeyFrom, renderCommissionForecastEmail } from './commissionForecast.js';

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
