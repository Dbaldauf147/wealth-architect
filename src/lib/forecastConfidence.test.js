import { describe, it, expect } from 'vitest';
import { isHit, score, medianTrials, statementTrials, rentTrials, describeConfidence, ACTUAL, blendConfidence } from './forecastConfidence.js';
import { buildCardSchedule } from './cardSchedule.js';

const d = (y, m, day) => new Date(y, m - 1, day);

describe('isHit', () => {
  it('is within 10%, or $25 when that is wider', () => {
    expect(isHit(1080, 1000)).toBe(true);
    expect(isHit(1120, 1000)).toBe(false);
    expect(isHit(60, 40)).toBe(true);   // $20 off a $40 bill: inside the $25 floor
    expect(isHit(70, 40)).toBe(false);
  });
});

describe('score', () => {
  it('is the share of hits over the latest 12', () => {
    const trials = [...Array(5).fill({ projected: 0, actual: 1000 }), ...Array(9).fill({ projected: 1000, actual: 1000 }), { projected: 0, actual: 1000 }, { projected: 1000, actual: 1000 }];
    // 16 trials; the latest 12 are 1 miss, 9 hits, 1 miss, 1 hit.
    const c = score(trials);
    expect(c.n).toBe(12);
    expect(c.hits).toBe(10);
    expect(c.pct).toBe(83);
  });
  it('has no figure with fewer than 3 cases', () => {
    expect(score([{ projected: 1, actual: 1 }, { projected: 1, actual: 1 }])).toBeNull();
    expect(describeConfidence(null, 'paychecks')).toMatch(/Not enough history/);
  });
  it('reads as a sentence', () => {
    expect(describeConfidence({ pct: 75, hits: 6, n: 8 }, 'bills on this card')).toBe('6 of the last 8 bills on this card came within 10% (or $25) of what this method would have projected.');
    expect(describeConfidence(ACTUAL, 'x')).toMatch(/Already happened/);
  });
});

describe('medianTrials', () => {
  it('replays each amount against the middle of the three before it', () => {
    expect(medianTrials([100, 300, 200, 250, 900])).toEqual([
      { projected: 200, actual: 250 },
      { projected: 250, actual: 900 },
    ]);
  });
  it('a steady paycheck scores 100%', () => {
    expect(score(medianTrials(Array(8).fill(5036.73))).pct).toBe(100);
  });
});

describe('statementTrials', () => {
  // Statements of 30 days, $20 a day, each paid in full.
  const spend = [];
  for (let i = 0; i < 240; i++) spend.push({ _date: d(2026, 1, 1 + i), amount: -20 });
  const statements = [3, 4, 5, 6, 7].map(m => ({ open: d(2026, m, 0), close: d(2026, m + 1, 0), amount: 20 * Math.round((d(2026, m + 1, 0) - d(2026, m, 0)) / 86400000) }));

  it('once closed: how often the statement’s charges came to the payment', () => {
    const c = score(statementTrials({ statements, spend, elapsed: Infinity, usePace: false }));
    expect(c.pct).toBe(100);
  });
  it('part-way with no pace: the charges so far fall short', () => {
    const c = score(statementTrials({ statements, spend, elapsed: 10, usePace: false }));
    expect(c.pct).toBe(0);
  });
  it('part-way with the pace: steady spending projects right', () => {
    const c = score(statementTrials({ statements, spend, elapsed: 10, usePace: true }));
    expect(c.pct).toBe(100);
  });
});

describe('rentTrials', () => {
  it('each paid month against the medians of the three before', () => {
    const months = new Map([
      ['2026-08', { paid: 5350, received: 2200 }], ['2026-09', { paid: 5350, received: 2200 }],
      ['2026-10', { paid: 5350, received: 2200 }], ['2026-11', { paid: 5350, received: 0 }],
    ]);
    expect(rentTrials(months)).toEqual([{ projected: 3150, actual: 5350 }]);
  });
});

describe('buildCardSchedule confidence', () => {
  const CARD = 'CARD (1111)';
  const pay = (date, amount) => ({ date, amount, category: 'Credit Card Payment', account: CARD, description: 'Payment' });
  const buy = (date, amount) => ({ date, amount, category: 'Shopping', account: CARD, description: 'Shop' });
  const iso = x => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
  // $30 a day; statements close the 14th and are paid in full on the 12th after.
  const txns = [];
  for (let i = 0; i < 260; i++) txns.push(buy(iso(d(2026, 3, 15 + i)), -30));
  for (const m of [5, 6, 7, 8, 9, 10, 11]) {
    const open = d(2026, m - 1, 14);
    const close = d(2026, m, 14);
    txns.push(pay(iso(d(2026, m + 1, 12)), 30 * Math.round((close - open) / 86400000)));
  }
  const at = (asOf) => buildCardSchedule({ cards: [{ name: CARD }], transactions: txns.filter(t => t.date <= iso(asOf)), asOf, closeDays: { [CARD]: 14 } })[0];

  it('the next bill (its statement closed) and the one after (open, with the pace) both score 100% on steady spending', () => {
    const s = at(d(2026, 12, 1));
    expect(s.nextPaymentDate).toEqual(d(2026, 12, 12));
    expect(s.statementClosed).toBe(true);
    expect(s.nextConfidence.pct).toBe(100);
    expect(s.following.confidence.pct).toBe(100);
    expect(s.typicalConfidence.pct).toBe(100);
  });

  it('a next bill whose statement is still open is judged at the same point in past statements', () => {
    // Dec 13: Dec 12 is paid, so the next is Jan 12, whose statement closes
    // Dec 14 — 29 of 30 days in, so the charges so far land within 10%.
    const s = at(d(2026, 12, 13));
    expect(s.nextPaymentDate).toEqual(d(2027, 1, 12));
    expect(s.statementClosed).toBe(false);
    expect(s.nextConfidence.pct).toBe(100);
  });
});

describe('blendConfidence', () => {
  it('weights each bill by its amount, a paid one counting as certain', () => {
    expect(blendConfidence([{ amount: 3000, confidence: { pct: 100 } }, { amount: 1000, confidence: { pct: 60 } }])).toEqual({ pct: 90, scoredAmount: 4000, unscored: 0 });
  });
  it('leaves unscored bills out and says how many', () => {
    expect(blendConfidence([{ amount: 500, confidence: { pct: 80 } }, { amount: 900, confidence: null }])).toMatchObject({ pct: 80, unscored: 1 });
  });
  it('is null when nothing can be scored', () => {
    expect(blendConfidence([{ amount: 900, confidence: null }])).toBeNull();
    expect(blendConfidence([])).toBeNull();
  });
});
