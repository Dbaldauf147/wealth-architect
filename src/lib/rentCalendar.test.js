import { describe, it, expect } from 'vitest';
import { detectRent, projectRent, rentDetail } from './rentCalendar.js';

const d = (y, m, day) => new Date(y, m - 1, day);
const tx = (date, amount, category, description, extra = {}) =>
  ({ date: `${date.getMonth() + 1}/${date.getDate()}/${date.getFullYear()}`, amount, category, description, ...extra });
const PAY = 'Zelle Scheduled payment to, Ye Tian Landlord, for, "rent"';
const fmt = n => `$${n.toLocaleString('en-US')}`;

// Rent of $5,350 goes out on the 1st; a roommate pays $2,200, sometimes the day before.
function ledger() {
  const out = [];
  for (const m of [8, 9, 10, 11, 12]) out.push(tx(d(2026, m, 1), -5350, 'Rent', PAY));
  for (const [m, day] of [[8, 1], [9, 1], [9, 30], [11, 1], [12, 1]]) out.push(tx(d(2026, m, day), 2200, 'Rent', 'Zelle payment from Joo Yeon Seo'));
  out.push(tx(d(2026, 11, 20), 40, 'Travel', 'Rent-A-Car refund'));   // not rent
  out.push(tx(d(2026, 11, 3), -120, 'Utilities', 'Con Ed'));          // not rent
  return out;
}
const today = d(2026, 12, 13);

describe('detectRent', () => {
  const rent = detectRent({ transactions: ledger(), today });

  it('reads the usual rent paid and received, and the day it goes out', () => {
    expect(rent).toMatchObject({ paid: 5350, received: 2200, offset: 0 });
  });

  it('counts a roommate paying on the 30th toward the next month', () => {
    expect(rent.months.get('2026-10')).toMatchObject({ paid: 5350, received: 2200 });
  });

  it('is null with no rent paid, or once rent has stopped', () => {
    expect(detectRent({ transactions: ledger().filter(t => t.amount > 0), today })).toBeNull();
    expect(detectRent({ transactions: ledger(), today: d(2027, 4, 1) })).toBeNull();
  });
});

describe('projectRent', () => {
  const rent = detectRent({ transactions: ledger(), today });
  const ev = projectRent(rent, d(2026, 12, 1), d(2027, 1, 31), today);

  it('shows this month as paid and next month as projected, both net', () => {
    expect(ev.map(e => [e.date.getMonth() + 1, e.date.getDate(), e.actual, e.net])).toEqual([[12, 1, true, 3150], [1, 1, false, 3150]]);
  });

  it('says how the net is made', () => {
    expect(rentDetail(ev[1], fmt)).toBe('$5,350 rent due − $2,200 received (expected) = $3,150 net');
  });

  it('rent due on the 30th for the month after lands on the 30th', () => {
    const late = ledger().filter(t => t.amount > 0 || false);
    for (const m of [9, 10, 11]) late.push(tx(d(2026, m, 30), -5350, 'Rent', PAY));
    const r = detectRent({ transactions: late, today });
    expect(r.offset).toBe(-1);
    const out = projectRent(r, d(2026, 12, 1), d(2027, 1, 31), today);
    expect(out.map(e => [e.date.getMonth() + 1, e.date.getDate(), e.actual])).toEqual([[12, 31, false], [1, 31, false]]);
  });
});
