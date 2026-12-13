import { describe, it, expect } from 'vitest';
import { withMarginEntry, marginHistory, mergeMargin } from './loanMargin.js';
import { mergeLoan } from './loanInterest.js';

describe('withMarginEntry', () => {
  it('adds a reading, oldest first', () => {
    const list = withMarginEntry(withMarginEntry([], { date: '2026-12-10', amount: '4200.5' }), { date: '2026-11-01', amount: 6000, note: ' after sale ' });
    expect(list).toEqual([
      { date: '2026-11-01', amount: 6000, note: 'after sale' },
      { date: '2026-12-10', amount: 4200.5, note: '' },
    ]);
  });
  it('a second reading on a date replaces the first; null removes it', () => {
    let list = withMarginEntry([], { date: '2026-12-10', amount: 4200 });
    list = withMarginEntry(list, { date: '2026-12-10', amount: 3900 });
    expect(list).toEqual([{ date: '2026-12-10', amount: 3900, note: '' }]);
    expect(withMarginEntry(list, { date: '2026-12-10', amount: null })).toEqual([]);
  });
  it('zero margin left is a reading, not a removal', () => {
    expect(withMarginEntry([], { date: '2026-12-10', amount: 0 })).toEqual([{ date: '2026-12-10', amount: 0, note: '' }]);
  });
});

describe('marginHistory', () => {
  it('is newest first with the change since the reading before', () => {
    const rows = marginHistory([{ date: '2026-12-10', amount: 3900 }, { date: '2026-11-01', amount: 6000 }, { date: '2026-11-20', amount: 5000 }]);
    expect(rows.map(r => [r.date, r.change])).toEqual([['2026-12-10', -1100], ['2026-11-20', -1000], ['2026-11-01', null]]);
  });
});

describe('syncing', () => {
  it('keeps readings from both devices, the newer side winning a date', () => {
    expect(mergeMargin([{ date: '2026-12-01', amount: 1 }, { date: '2026-12-02', amount: 2 }], [{ date: '2026-12-02', amount: 22 }]))
      .toEqual([{ date: '2026-12-01', amount: 1 }, { date: '2026-12-02', amount: 22 }]);
  });
  it('mergeLoan carries margin through when the local copy is newer', () => {
    const remote = { updatedAt: '2026-12-01T00:00:00Z', payments: [], margin: [{ date: '2026-11-30', amount: 5000 }] };
    const local = { updatedAt: '2026-12-02T00:00:00Z', payments: [], margin: [{ date: '2026-12-02', amount: 4800 }] };
    expect(mergeLoan(local, remote).margin).toEqual([{ date: '2026-11-30', amount: 5000 }, { date: '2026-12-02', amount: 4800 }]);
  });
});
