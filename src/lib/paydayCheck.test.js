import { describe, it, expect } from 'vitest';
import { paydayWarnings, describePayday } from './paydayCheck.js';
import { businessDayOnOrBefore } from './upcomingCash.js';

const today = new Date(2026, 11, 29, 12);
const base = { amount: 3000, day: 15, stale: false };
const pc = (y, m, d, extra = {}, description = 'ACME DES:PAYROLL') => ({ date: new Date(y, m - 1, d, 12), amount: 3000, t: { date: `${m}/${d}/${y}`, description, ...extra } });
const good = [pc(2026, 10, 15), pc(2026, 10, 30), pc(2026, 11, 13), pc(2026, 11, 30), pc(2026, 12, 15)];
const check = (paychecks, extra = {}) => paydayWarnings({ paychecks, base, since: new Date(2026, 10, 1), today, ...extra });
const say = w => describePayday(w, n => `$${n}`);

describe('paydayWarnings', () => {
  it('is quiet when every paycheck landed on its payday, weekends included', () => {
    expect(check(good)).toEqual([]);
  });
  it('flags one that arrived late, against the payday it was for', () => {
    const w = check([...good.slice(0, 3), pc(2026, 12, 2), good[4]]);
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ kind: 'off', days: 2 });
    expect(say(w[0])).toBe('Acme paycheck of $3000 arrived Wed, Dec 2, 2 days late (expected Mon, Nov 30).'.replace('Acme', w[0].payer));
  });
  it('flags one that arrived early', () => {
    expect(check([...good.slice(0, 4), pc(2026, 12, 14)])[0]).toMatchObject({ kind: 'off', days: -1 });
  });
  it('flags a payday that went by with nothing, after a day’s grace', () => {
    const w = check(good.slice(0, 4));
    expect(w.map(x => x.kind)).toEqual(['missing']);
    expect(check(good.slice(0, 4), { today: new Date(2026, 11, 16, 9) })).toEqual([]);
    expect(check(good.slice(0, 4), { today: new Date(2026, 11, 17, 9) })).toHaveLength(1);
  });
  it('flags one whose date was changed on Transactions', () => {
    const w = check([...good.slice(0, 3), pc(2026, 11, 30, { date: '12/1/2026', originalDate: '11/30/2026' }), good[4]]);
    expect(w.map(x => x.kind)).toEqual(['moved']);
    expect(say(w[0])).toMatch(/arrived Mon, Nov 30, but its date on Transactions is Tue, Dec 1/);
  });
  it('ignores a second payroll source, older months, and a job that ended', () => {
    expect(check([pc(2026, 11, 20, {}, 'OTHERCO PAYROLL'), ...good])).toEqual([]);
    expect(check([pc(2026, 9, 21), ...good])).toEqual([]);
    expect(check(good.slice(0, 1), { base: { ...base, stale: true } })).toEqual([]);
    expect(check(good, { base: null })).toEqual([]);
  });
});

describe('businessDayOnOrBefore', () => {
  it('moves off weekends and bank holidays', () => {
    const at = (y, m, d) => { const x = businessDayOnOrBefore(new Date(y, m - 1, d)); return `${x.getMonth() + 1}/${x.getDate()}`; };
    expect(at(2026, 11, 15)).toBe('11/13'); // Sunday
    expect(at(2024, 1, 15)).toBe('1/12');   // Martin Luther King Jr. Day
    expect(at(2027, 2, 15)).toBe('2/12');   // Presidents’ Day
    expect(at(2027, 5, 31)).toBe('5/28');   // Memorial Day
    expect(at(2026, 12, 31)).toBe('12/31');
    expect(at(2027, 1, 1)).toBe('12/31');
    expect(at(2026, 12, 15)).toBe('12/15');
  });
});
